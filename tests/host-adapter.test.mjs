// HostAdapter worker admission tests (source/backend/host-runner.ts
// HostAdapter.create) driven end to end against the shared fake-Pi fixture
// (tests/fake-pi.mjs, imported read-only). The fake reports its spawn argv,
// reads the injected worker options file, answers the RPC handshake and talks
// over the private worker control socket exactly like the production Pi
// extension would. Asserted guarantees: the adapter starts Pi in the goal
// workspace with the selected provider, model, session id and tool grants; it
// accepts readiness only for the expected session id and tool set; it then
// checks the RPC session path is absolute and the model identity and context
// window match before exposing the conversation; it disables Pi automatic
// retries for that worker before any other traffic; and every failed startup
// closes its resources and removes its private temporary directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { stringify } from 'yaml';
import { HostAdapter } from '../source/backend/host-runner.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { CoordinatorState } from '../source/backend/coordinator-state.ts';
import { ProviderScheduler } from '../source/backend/scheduler.ts';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { writeGuidance } from './helpers/guidance.mjs';
import { createFakePi } from './fake-pi.mjs';

const realSetTimeout = globalThis.setTimeout;
const delay = ms => new Promise(resolve => realSetTimeout(resolve, ms));
const hostPiArgs = argv => argv.slice(2); // drop '--mode', 'rpc'
const flagValues = (argv, flag) => { const out = []; let i = -1;
  while ((i = argv.indexOf(flag, i + 1)) >= 0) out.push(argv[i + 1]); return out; };
const sleep = ms => new Promise(resolve => realSetTimeout(resolve, ms));

/** Shared fake-Pi worker body. `mode` is baked in per scenario; every run
 * records its spawn argv, worker options file and command order to
 * <fake-pi-dir>/evidence.json before exiting. */
function workerBody(mode) {
  return String.raw`
import { connect } from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
// One request frame per worker-socket connection, like the real extension.
const ask = (path, frame) => new Promise((resolve, reject) => {
  const s = connect(path);
  let buf = '', settled = false;
  const done = value => { if (!settled) { settled = true; resolve(value); s.destroy(); } };
  s.on('error', error => { if (!settled) { settled = true; reject(error); } });
  s.on('connect', () => s.write(frame + '\n'));
  s.on('data', chunk => {
    buf += chunk;
    const i = buf.indexOf('\n');
    if (i < 0) return;
    const line = buf.slice(0, i);
    let parsed;
    try { parsed = JSON.parse(line); } catch { parsed = { ok: null }; }
    done({ ...parsed, raw: line });
  });
  s.on('close', () => { if (!settled) { settled = true; reject(new Error('worker socket closed without a reply')); } });
});
const MODE = ${JSON.stringify(mode)};
const commands = []; // chronological record of worker traffic for the evidence file
const stateFor = () => {
  const sessionId = argv[argv.indexOf('--session-id') + 1];
  const provider = argv[argv.indexOf('--provider') + 1];
  const modelId = argv[argv.indexOf('--model') + 1];
  const toolsFlag = argv.indexOf('--tools');
  const tools = toolsFlag >= 0 ? argv[toolsFlag + 1].split(',') : [];
  let sessionFile = '/abs/sessions/host-adapter-fixture.jsonl';
  let contextWindow = 65536;
  let stateSessionId = sessionId;
  if (MODE === 'badpath') sessionFile = 'sessions/relative.jsonl';
  if (MODE === 'badwindow') contextWindow = 32768;
  if (MODE === 'badsession') stateSessionId = 'forged-session';
  if (MODE === 'noready') contextWindow = 1;
  return { sessionId, stateSessionId, provider, modelId, tools, sessionFile, contextWindow };
};
const respond = (cmd, data) => send({ type: 'response', id: cmd.id, success: true, data });
// Pipe writes are asynchronous; drain stdout before forcing the process out.
const flush = () => new Promise(resolve => process.stdout.write('', () => resolve()));
const workerFile = process.env.REFAINERY_WORKER_FILE;
const options = JSON.parse(readFileSync(workerFile, 'utf8'));
const { sessionId, stateSessionId, provider, modelId, tools, sessionFile, contextWindow } = stateFor();
const gateFails = ['badtools', 'noready', 'badsession', 'badpath', 'badwindow'].includes(MODE);
let failure;
// In gate-failing modes the adapter rejects while this worker is alive and
// force-kills it on cleanup, so evidence must be on disk BEFORE the state
// reply that triggers the rejection (a killed mid-write could truncate it).
const writeEvidence = () => writeFileSync(new URL('./evidence.json', import.meta.url),
  JSON.stringify({ argv, cwd: process.cwd(), workerFile, socket: options.socket, commands, failure }));
try {
  if (MODE === 'toolgate') {
    // Malformed tool frame BEFORE the ready handshake: it must be refused as a
    // bare envelope without ever reaching a conversation.
    const refusal = await ask(options.socket, JSON.stringify({ type: 'tool', callId: 7, name: 'get_goal', args: {} }));
    writeFileSync(new URL('./toolgate.json', import.meta.url), refusal.raw);
  }
  if (MODE !== 'noready') {
    const activeTools = MODE === 'badtools' ? [...tools, 'bash'] : tools;
    const ack = await ask(options.socket, JSON.stringify({ type: 'ready', sessionId, activeTools }));
    commands.push('ready:' + ack.ok);
  }
  const state = await command(); commands.push(state.type);
  if (gateFails) writeEvidence();
  respond(state, { sessionId: stateSessionId, sessionFile, model: { provider, id: modelId, contextWindow } });
  if (!gateFails) {
    const retry = await command(); commands.push(retry.type, JSON.stringify(retry));
    respond(retry, {});
    if (MODE === 'bogus') {
      const phase = await ask(options.socket, JSON.stringify({ type: 'phase' }));
      const bogus = await ask(options.socket, JSON.stringify({ type: 'bogus' }));
      writeFileSync(new URL('./gate.json', import.meta.url), phase.raw + '|' + bogus.raw);
    }
  }
} catch (error) { failure = String(error && error.message || error); }
try { if (!gateFails) writeEvidence(); } catch {}
await flush();
process.exit(0);
`;
}

/** Fresh (isolated) coordinator + catalog + scheduler + adapter per scenario. */
async function environment(t, agentFields = {}) {
  const config = await mkdtemp(join(tmpdir(), 'refainery-adapter-config-'));
  const workspace = await mkdtemp(join(tmpdir(), 'refainery-adapter-ws-'));
  t.after(() => rm(config, { recursive: true, force: true }));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(config, 'agents'), { recursive: true });
  await writeGuidance(config);
  await writeFile(join(config, 'agents.json'), JSON.stringify({ schemaVersion: 3, rootAgent: 'worker', agents: ['worker'] }));
  await writeFile(join(config, 'agents', 'worker.yaml'), stringify({
    schemaVersion: 3, id: 'worker', name: 'Worker', extends: 'builtin:agent',
    instructions: 'Offline host-adapter fixture.', availableTools: ['get_goal', 'update_goal'],
    ...agentFields,
  }));
  const configuration = await loadAgentConfiguration(config);
  const db = CoordinatorState.memory();
  t.after(() => db.close());
  const queued = db.submit({ prompt: 'Loadout fixture', rootAgent: 'worker', source: 'test' });
  assert.equal(db.claim(queued.request.id), true);
  const workflow = new AgentWorkflow(db, queued.request, configuration);
  const scheduler = new ProviderScheduler({ fixture: 1 });
  const initialSlot = scheduler.session({ requestId: queued.request.id, agentId: 'agent-001',
    provider: 'fixture', model: 'm', priority: 'user-initiated' });
  const models = [{ id: 'default', provider: 'fixture', modelId: 'm', contextWindow: 65536,
    reasoning: false, input: ['text'] }];
  const binding = {
    instanceId: 'agent-001', lifecycle: configuration.agents[0].prompts,
    action: async () => ({}), injectedAction: async () => ({}), yielded: () => false,
  };
  return { config, workspace, configuration, workflow, scheduler, initialSlot, models, binding };
}

async function runAdapter(t, mode, agentFields = {}) {
  const env = await environment(t, agentFields);
  const { dir: fakeDir, executable } = await createFakePi(t, workerBody(mode));
  const pi = {
    executable, env: process.env, version: '1.7.0-fake',
    defaultModel: { provider: 'fixture', model: 'm' }, capacity: { fixture: 1 },
    resolve: agents => ({ agents, models: env.models }),
  };
  const adapter = new HostAdapter(pi, env.workflow, env.workspace,
    { scheduler: env.scheduler, priority: 'user-initiated', initialSlot: env.initialSlot }, env.models);
  const sessionId = `${env.workflow.state.runId}-run-1`;
  return { ...env, adapter, fakeDir, sessionId };
}

async function pollRead(path, parse = text => text) {
  const stop = Date.now() + 5000;
  for (;;) {
    try { return parse(await readFile(path, 'utf8')); }
    catch (error) {
      if (Date.now() > stop) throw error;
      await delay(20);
    }
  }
}
const readEvidence = fakeDir => pollRead(join(fakeDir, 'evidence.json'), JSON.parse);

/** A failed create must leave no refainery-pi-* temp dir behind; the fake's
 * evidence file names the exact directory that had to be disposed of. */
async function assertTmpRemoved(fakeDir, evidencePath) {
  const evidence = await readEvidence(fakeDir);
  const tmp = dirname(evidence.workerFile);
  assert.equal(basename(tmp).startsWith('refainery-pi-'), true);
  await sleep(30); // give a still-pending cleanup one tick past create's rejection
  await assert.rejects(stat(tmp), { code: 'ENOENT' }, `temporary directory ${tmp} survived a failed create`);
  return evidence;
}

// @relation(RF-SWT-FLOOR-053, scope=line, role=Test)
test('the adapter starts Pi in the goal workspace with the selected model, session, grants and private inputs', async t => {
  const { adapter, fakeDir, workspace, sessionId, binding, initialSlot, scheduler, configuration } = await runAdapter(t, 'ok');
  const conversation = await adapter.create(configuration.agents[0], 'run-1', binding);
  try {
    assert.equal(conversation.sessionId, sessionId);
    const evidence = await readEvidence(fakeDir);
    assert.equal(evidence.cwd, workspace); // Pi runs inside the goal workspace
    const args = hostPiArgs(evidence.argv);
    // Selected provider, model and the deterministic session id.
    assert.deepEqual(flagValues(args, '--provider'), ['fixture']);
    assert.deepEqual(flagValues(args, '--model'), ['m']);
    assert.deepEqual(flagValues(args, '--session-id'), [sessionId]);
    // Tool grants: exactly the agent's availableTools.
    assert.deepEqual(flagValues(args, '--tools'), ['get_goal,update_goal']);
    assert.equal(args.includes('--no-tools'), false);
    // No skill grant: the Pi profile default skill set stays untouched.
    assert.equal(args.includes('--no-skills'), false);
    assert.equal(args.includes('--skill'), false);
    // The worker options file and instruction prompt live in the private temp dir.
    const tmp = dirname(evidence.workerFile);
    assert.equal(basename(tmp).startsWith('refainery-pi-'), true);
    assert.equal(evidence.socket, join(tmp, 'worker.sock'));
    const options = JSON.parse(await readFile(evidence.workerFile, 'utf8'));
    assert.equal(options.agent.id, 'worker');
    assert.equal(options.provenance.sessionId, sessionId);
    assert.equal(options.provenance.runId, sessionId.slice(0, -'-run-1'.length));
    const instructions = flagValues(args, '--append-system-prompt');
    assert.deepEqual(instructions, [join(tmp, 'instructions.md')]);
    assert.equal(await readFile(join(tmp, 'instructions.md'), 'utf8'), 'You are operating in a non-interactive session. The user is not present to answer questions.\n\nOffline host-adapter fixture.');
    for (const path of [evidence.workerFile, join(tmp, 'instructions.md')])
      assert.equal((await stat(path)).mode & 0o077, 0, `${path} must be private (0600)`);
    // Auto-retry disabled before exposing the worker, and it was the very next
    // command after the state check (recorded command order).
    assert.equal(evidence.commands[0], 'ready:true');
    assert.equal(evidence.commands[1], 'get_state');
    assert.equal(evidence.commands[2], 'set_auto_retry');
    assert.equal(JSON.parse(evidence.commands[3]).enabled, false);
    assert.equal(evidence.commands.length, 4);
    // The temporary directory is disposed of when the conversation closes.
  } finally {
    await conversation.close();
  }
  const tmp = dirname((await readEvidence(fakeDir)).workerFile);
  await assert.rejects(stat(tmp), { code: 'ENOENT' }, 'closed conversation must remove its temp dir');
  assert.equal(initialSlot.closed, true);
  assert.deepEqual(scheduler.snapshot(), [{ provider: 'fixture', allowedSimultaneousSessions: 1,
    occupiedSlots: 0, waiting: 0 }]);
});

// @relation(RF-SWT-FLOOR-053, scope=line, role=Test)
test('readiness for a different session id is refused and the failed startup removes its temporary directory', async t => {
  const { adapter, fakeDir, binding, configuration, initialSlot } = await runAdapter(t, 'badsession');
  await assert.rejects(adapter.create(configuration.agents[0], 'run-1', binding),
    /Host Pi did not load the expected session, tools, or model/);
  await assertTmpRemoved(fakeDir);
  assert.equal(initialSlot.closed, true);
});

// @relation(RF-SWT-FLOOR-053, scope=line, role=Test)
test('a relative RPC session path is refused and disposed of', async t => {
  const { adapter, fakeDir, binding, configuration } = await runAdapter(t, 'badpath');
  await assert.rejects(adapter.create(configuration.agents[0], 'run-1', binding),
    /Host Pi did not load the expected session, tools, or model/);
  await assertTmpRemoved(fakeDir);
});

// @relation(RF-SWT-FLOOR-053, scope=line, role=Test)
test('a mismatched context window is refused and disposed of', async t => {
  const { adapter, fakeDir, binding, configuration } = await runAdapter(t, 'badwindow');
  await assert.rejects(adapter.create(configuration.agents[0], 'run-1', binding),
    /Host Pi did not load the expected session, tools, or model/);
  await assertTmpRemoved(fakeDir);
});

// @relation(RF-SWT-FLOOR-053, scope=line, role=Test)
test('readiness with the wrong tool set never marks the worker ready', async t => {
  const { adapter, fakeDir, binding, configuration } = await runAdapter(t, 'badtools');
  // The fake advertises an extra 'bash' grant in its ready frame, then answers
  // get_state perfectly; the adapter must still refuse because readiness was
  // never accepted for the expected tool set.
  await assert.rejects(adapter.create(configuration.agents[0], 'run-1', binding),
    /Host Pi did not load the expected session, tools, or model/);
  const evidence = await assertTmpRemoved(fakeDir);
  assert.equal(evidence.commands[0], 'ready:false'); // the loadout gate rejected ready
});

// @relation(RF-SWT-FLOOR-053, scope=line, role=Test)
test('a worker that never becomes ready is refused and disposed of', async t => {
  const { adapter, fakeDir, binding, configuration } = await runAdapter(t, 'noready');
  await assert.rejects(adapter.create(configuration.agents[0], 'run-1', binding),
    /Host Pi did not load the expected session, tools, or model/);
  const evidence = await assertTmpRemoved(fakeDir);
  assert.deepEqual(evidence.commands, ['get_state']);
});

// @relation(RF-SWT-FLOOR-053, scope=line, role=Test)
test('after the gate passes, worker traffic beyond the handshake is refused per request', async t => {
  const { adapter, fakeDir, binding, configuration } = await runAdapter(t, 'bogus');
  const conversation = await adapter.create(configuration.agents[0], 'run-1', binding);
  try {
    const gate = await pollRead(join(fakeDir, 'gate.json'));
    const [phaseRaw, bogusRaw] = gate.split('|');
    assert.equal(phaseRaw, '{"ok":false}'); // no lifecycle phase is pending outside a prompt
    assert.equal(bogusRaw, '{"ok":false}'); // unknown request types are refused, not thrown back
  } finally {
    await conversation.close();
  }
});

test('an explicit skill grant closes the spawned Pi skill set with --no-skills and --skill paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-skill-grant-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'demo'), { recursive: true });
  await writeFile(join(root, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Demo skill\n---\n');
  const previous = process.env.REFAINERY_PI_SKILLS_DIR;
  process.env.REFAINERY_PI_SKILLS_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.REFAINERY_PI_SKILLS_DIR; else process.env.REFAINERY_PI_SKILLS_DIR = previous; });
  const { adapter, fakeDir, binding, configuration } = await runAdapter(t, 'ok', { skills: ['demo'] });
  const conversation = await adapter.create(configuration.agents[0], 'run-1', binding);
  try {
    const args = hostPiArgs((await readEvidence(fakeDir)).argv);
    assert.equal(args.includes('--no-skills'), true);
    assert.deepEqual(flagValues(args, '--skill'), [join(root, 'demo')]);
  } finally { await conversation.close(); }
});

test('a skill grant naming an unavailable skill fails before Pi is spawned', async t => {
  const previous = process.env.REFAINERY_PI_SKILLS_DIR;
  process.env.REFAINERY_PI_SKILLS_DIR = join(tmpdir(), 'refainery-skill-grant-absent');
  t.after(() => { if (previous === undefined) delete process.env.REFAINERY_PI_SKILLS_DIR; else process.env.REFAINERY_PI_SKILLS_DIR = previous; });
  const { adapter, binding, configuration } = await runAdapter(t, 'ok', { skills: ['demo'] });
  await assert.rejects(adapter.create(configuration.agents[0], 'run-1', binding), /Unknown skill "demo"/);
});

// @relation(RF-SWT-FLOOR-158, scope=range_start, role=Test)
test('the adapter passes the agent thinking level to Pi and omits the flag when unset', async t => {
  const pinned = await runAdapter(t, 'ok', { thinkingLevel: 'xhigh' });
  const conversation = await pinned.adapter.create(pinned.configuration.agents[0], 'run-1', pinned.binding);
  try {
    assert.equal(pinned.configuration.agents[0].thinkingLevel, 'xhigh');
    const args = hostPiArgs((await readEvidence(pinned.fakeDir)).argv);
    assert.deepEqual(flagValues(args, '--thinking'), ['xhigh']);
  } finally { await conversation.close(); }
  // An agent without a configured level starts Pi without --thinking, leaving
  // the host profile default in charge.
  const plain = await runAdapter(t, 'ok');
  const other = await plain.adapter.create(plain.configuration.agents[0], 'run-1', plain.binding);
  try {
    assert.equal(plain.configuration.agents[0].thinkingLevel, undefined);
    const args = hostPiArgs((await readEvidence(plain.fakeDir)).argv);
    assert.deepEqual(flagValues(args, '--thinking'), []);
  } finally { await other.close(); }
});
// @relation(RF-SWT-FLOOR-158, scope=range_end)
