// HostConversation dispatch-gate and cleanup tests (source/backend/host-runner.ts).
// Asserts a freshly constructed conversation refuses phase and tool dispatch,
// that aborted conversations and conversations whose coordinator requires
// recovery refuse as well, and that closing releases the provider seat, closes
// the worker control server and removes the private temporary directory. The
// ready-handshake half of the gate (tool frames that arrive before `ready`
// must be answered with a bare unsuccessful envelope and never dispatched to
// a conversation) is exercised against a scripted worker below; the adapter's
// structural tool-arg validation is driven through this same handler chain by
// the real Pi worker flow in tests/host-pi.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { HostAdapter, HostConversation } from '../source/backend/host-runner.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { CoordinatorState } from '../source/backend/coordinator-state.ts';
import { ProviderScheduler } from '../source/backend/scheduler.ts';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { writeGuidance } from './helpers/guidance.mjs';
import { createFakePi } from './fake-pi.mjs';

const realSetTimeout = globalThis.setTimeout;
const delay = ms => new Promise(resolve => realSetTimeout(resolve, ms));

const stubs = () => ({
  flow: { requiresRecovery: false, configuration: { guidance: { childResultPrefix: 'Child result: ' } } },
  binding: {
    instanceId: 'agent-001',
    lifecycle: { firstReply: { text: '', tools: [] }, finalAnswer: { text: '', tools: [] }, spawnFinished: { text: '', tools: [] } },
    action: async () => 'ok', injectedAction: async () => 'ok', yielded: () => false,
  },
});

// @relation(RF-SWT-FLOOR-056, scope=line, role=Test)
test('phase and tool dispatch stays closed until the conversation is active, unaborted and healthy', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-conversation-gate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { flow, binding } = stubs();
  const scheduler = new ProviderScheduler({ fixture: 1 });
  const slot = scheduler.session({ requestId: 'r', agentId: 'agent-001', provider: 'fixture', model: 'm', priority: 'user-initiated' });
  t.after(() => slot.close());
  const rpc = { prompt: async () => ({ aborted: false }), abort: async () => {}, close: async () => {} };
  const server = { drain: async () => {}, close: async () => {} };
  const conversation = new HostConversation(flow, dir, join(dir, 'session.jsonl'), 'session-1', binding, rpc, server, dir, slot);
  // Fresh conversation: the gate is closed before any phase starts.
  assert.throws(() => conversation.assertActive(), /Pi worker is not active/);
  await assert.rejects(conversation.startPhase(), /Pi worker is not active/);
  // Active, unaborted, healthy: dispatch is allowed.
  conversation.active = true;
  conversation.assertActive();
  // An aborted conversation may never dispatch again.
  await conversation.abort();
  assert.throws(() => conversation.assertActive(), /Pi worker is not active/);
  // A healthy controller again, but a degraded coordinator also refuses.
  const conversation2 = new HostConversation(flow, dir, join(dir, 'session.jsonl'), 'session-2', binding, rpc, server, dir, slot);
  conversation2.active = true;
  flow.requiresRecovery = true;
  assert.throws(() => conversation2.assertActive(), /Pi worker is not active/);
  flow.requiresRecovery = false;
  conversation2.controller.abort();
  assert.throws(() => conversation2.assertActive(), /Pi worker is not active/);
  // Inactivity alone closes the gate again (a prompt that has settled).
  const conversation3 = new HostConversation(flow, dir, join(dir, 'session.jsonl'), 'session-3', binding, rpc, server, dir, slot);
  conversation3.active = false;
  assert.throws(() => conversation3.assertActive(), /Pi worker is not active/);
});

// @relation(RF-SWT-FLOOR-056, scope=line, role=Test)
test('a degraded coordinator refuses dispatch through the real workflow state', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-conversation-degraded-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = CoordinatorState.memory();
  t.after(() => db.close());
  const queued = db.submit({ prompt: 'Degraded gate', rootAgent: 'worker', source: 'test' });
  assert.equal(db.claim(queued.request.id), true);
  const workflow = new AgentWorkflow(db, queued.request, { guidance: { childResultPrefix: 'Child result: ' } });
  const { binding } = stubs();
  const scheduler = new ProviderScheduler({ fixture: 1 });
  const slot = scheduler.session({ requestId: 'request-degraded', agentId: 'agent-001', provider: 'fixture', model: 'm', priority: 'user-initiated' });
  t.after(() => slot.close());
  const rpc = { prompt: async () => ({ aborted: false }), abort: async () => {}, close: async () => {} };
  const server = { drain: async () => {}, close: async () => {} };
  const conversation = new HostConversation(workflow, dir, join(dir, 'session.jsonl'), 'session-1', binding, rpc, server, dir, slot);
  conversation.active = true;
  db.degraded = true; // what a failed coordinator transaction sets
  assert.throws(() => conversation.assertActive(), /Pi worker is not active/);
  assert.equal(workflow.requiresRecovery, true);
});

// @relation(RF-SWT-FLOOR-056, scope=line, role=Test)
test('closing releases the provider seat, closes the worker control server and removes the temporary directory', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'refainery-conversation-close-'));
  const tmp = await mkdtemp(join(tmpdir(), 'refainery-pi-close-'));
  await writeFile(join(tmp, 'worker.json'), '{}');
  t.after(() => rm(workspace, { recursive: true, force: true }));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const scheduler = new ProviderScheduler({ fixture: 1 });
  const slot = scheduler.session({ requestId: 'r', agentId: 'agent-001', provider: 'fixture', model: 'm', priority: 'user-initiated' });
  await slot.acquire();
  const contended = scheduler.session({ requestId: 'r', agentId: 'agent-002', provider: 'fixture', model: 'm', priority: 'user-initiated' });
  const waiting = contended.acquire(); // capacity 1: parks behind the conversation's seat
  const calls = [];
  const rpc = { close: async () => { calls.push('rpc-close'); } };
  const server = { drain: async () => {}, close: async () => { calls.push('server-close'); } };
  const { flow, binding } = stubs();
  const conversation = new HostConversation(flow, workspace, join(workspace, 'session.jsonl'), 'session-1', binding, rpc, server, tmp, slot);
  await conversation.close();
  assert.deepEqual(calls, ['rpc-close', 'server-close']); // the control server is closed
  assert.equal(slot.closed, true);
  await waiting; // the released seat admits the contended session
  assert.equal(contended.held, true);
  await assert.rejects(stat(tmp), { code: 'ENOENT' }); // private temp dir removed
  contended.close();
});

/** Minimal HostAdapter environment whose scripted worker violates the ready
 * protocol; mirrors the harness in tests/host-adapter.test.mjs. */
async function toolgateFixture(t) {
  const config = await mkdtemp(join(tmpdir(), 'refainery-conversation-config-'));
  const workspace = await mkdtemp(join(tmpdir(), 'refainery-conversation-ws-'));
  t.after(() => rm(config, { recursive: true, force: true }));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(config, 'agents'), { recursive: true });
  await writeGuidance(config);
  await writeFile(join(config, 'agents.json'), JSON.stringify({ schemaVersion: 3, rootAgent: 'worker', agents: ['worker'] }));
  await writeFile(join(config, 'agents', 'worker.yaml'), stringify({
    schemaVersion: 3, id: 'worker', name: 'Worker', extends: 'builtin:agent',
    instructions: 'Conversation gate fixture.', availableTools: ['get_goal', 'update_goal'],
  }));
  const configuration = await loadAgentConfiguration(config);
  const db = CoordinatorState.memory();
  t.after(() => db.close());
  const queued = db.submit({ prompt: 'Ready gate', rootAgent: 'worker', source: 'test' });
  assert.equal(db.claim(queued.request.id), true);
  const workflow = new AgentWorkflow(db, queued.request, configuration);
  const scheduler = new ProviderScheduler({ fixture: 1 });
  const initialSlot = scheduler.session({ requestId: queued.request.id, agentId: 'agent-001',
    provider: 'fixture', model: 'm', priority: 'user-initiated' });
  const models = [{ id: 'default', provider: 'fixture', modelId: 'm', contextWindow: 65536,
    reasoning: false, input: ['text'] }];
  const dispatched = [];
  const binding = {
    instanceId: 'agent-001', lifecycle: configuration.agents[0].prompts,
    action: async (sessionId, callId, name) => { dispatched.push([callId, name]); return {}; },
    injectedAction: async () => ({}), yielded: () => false,
  };
  const { dir: fakeDir, executable } = await createFakePi(t, String.raw`
import { connect } from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
const ask = (path, frame) => new Promise((resolve, reject) => {
  const s = connect(path);
  let buf = '', settled = false;
  s.on('error', error => { if (!settled) { settled = true; reject(error); } });
  s.on('connect', () => s.write(frame + '\n'));
  s.on('data', chunk => {
    buf += chunk;
    const i = buf.indexOf('\n');
    if (i < 0 || settled) return;
    settled = true;
    const line = buf.slice(0, i);
    resolve({ line });
    s.destroy();
  });
  s.on('close', () => { if (!settled) { settled = true; reject(new Error('closed without reply')); } });
});
const flush = () => new Promise(resolve => process.stdout.write('', () => resolve()));
try {
  const options = JSON.parse(readFileSync(process.env.REFAINERY_WORKER_FILE, 'utf8'));
  // A structurally invalid tool request BEFORE the ready handshake: the
  // adapter must answer it with a bare failure envelope, never dispatch it.
  const refusal = await ask(options.socket, JSON.stringify({ type: 'tool', callId: 7, name: 'get_goal', args: {} }));
  writeFileSync(new URL('./toolgate.json', import.meta.url), refusal.line);
  // Then complete a fully valid handshake so the conversation is created.
  const sessionId = argv[argv.indexOf('--session-id') + 1];
  const provider = argv[argv.indexOf('--provider') + 1];
  const modelId = argv[argv.indexOf('--model') + 1];
  const toolsFlag = argv.indexOf('--tools');
  const tools = toolsFlag >= 0 ? argv[toolsFlag + 1].split(',') : [];
  await ask(options.socket, JSON.stringify({ type: 'ready', sessionId, activeTools: tools }));
  const state = await command();
  send({ type: 'response', id: state.id, success: true,
    data: { sessionId, sessionFile: '/abs/sessions/conversation-gate.jsonl', model: { provider, id: modelId, contextWindow: 65536 } } });
  const retry = await command();
  send({ type: 'response', id: retry.id, success: true, data: {} });
} catch {}
await flush();
process.exit(0);
`);
  const pi = {
    executable, env: process.env, version: '1.7.0-fake',
    defaultModel: { provider: 'fixture', model: 'm' }, capacity: { fixture: 1 },
    resolve: agents => ({ agents, models }),
  };
  const adapter = new HostAdapter(pi, workflow, workspace,
    { scheduler, priority: 'user-initiated', initialSlot }, models);
  return { adapter, fakeDir, binding, configuration, dispatched };
}

// @relation(RF-SWT-FLOOR-056, scope=line, role=Test)
test('a tool request that arrives before the ready handshake is refused as an envelope, never dispatched', async t => {
  const { adapter, fakeDir, binding, configuration, dispatched } = await toolgateFixture(t);
  const conversation = await adapter.create(configuration.agents[0], 'run-1', binding);
  try {
    const stop = Date.now() + 5000;
    let line;
    for (;;) {
      try { line = await readFile(join(fakeDir, 'toolgate.json'), 'utf8'); break; }
      catch (error) {
        if (Date.now() > stop) throw error;
        await delay(20);
      }
    }
    assert.equal(line, '{"ok":false}'); // bare unsuccessful envelope
    assert.deepEqual(dispatched, []); // nothing reached the bound action
  } finally {
    await conversation.close();
  }
});
