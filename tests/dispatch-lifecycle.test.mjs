// Tests for the RequestDispatcher lifecycle seams: startup discovery gating
// (RF-SW-FLOOR-138) and the launch/seat/claim/retire contract of accepted
// work (RF-SW-FLOOR-140). A scripted fake Pi executable stands in for the
// host runtime and a deliberately unusable fake HostPi object settles the
// execution path; no provider, credential, live session, or service is touched.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { stringify } from 'yaml';
import { webConfig } from './helpers/web-config.mjs';

const root = await mkdtemp(join(tmpdir(), 'refainery-dispatch-'));
const config = join(root, 'config');
const skillsDir = join(root, 'skills');
const stateDir = join(root, 'state');
await webConfig(config);
await mkdir(join(skillsDir, 'demo'), { recursive: true });
await writeFile(join(skillsDir, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Demo skill\n---\nBody\n');
// environment.ts resolves these when the backend modules load, so they are
// set before the dynamic imports below.
process.env.REFAINERY_CONFIG_DIR = config;
process.env.REFAINERY_STATE_DIR = stateDir;
process.env.REFAINERY_PI_SKILLS_DIR = skillsDir;

const { RequestDispatcher } = await import('../source/backend/web-dispatch.ts');
const { CoordinatorState } = await import('../source/backend/coordinator-state.ts');
const { ProviderScheduler } = await import('../source/backend/scheduler.ts');
const { loadAgentConfiguration } = await import('../source/backend/agent-config.ts');

after(async () => { await rm(root, { recursive: true, force: true }); });

/** A host Pi that answers --version and the two discovery RPCs, nothing else. */
async function fakePi(t, version = '9.9.9') {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-dispatch-pi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'pi.mjs');
  const models = [{ provider: 'fixture', id: 'm', contextWindow: 65536, maxTokens: 2048, reasoning: false, input: ['text'] }];
  const script = `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const argv = process.argv.slice(2);
if (argv.includes('--version') && !argv.includes('rpc')) { console.log(${JSON.stringify(version)}); process.exit(0); }
if (argv[0] !== '--mode' || argv[1] !== 'rpc') { console.error('fake pi: expected --mode rpc, got ' + JSON.stringify(argv)); process.exit(1); }
const models = ${JSON.stringify(models)};
const selected = models[0];
process.stdin.on('end', () => process.exit(0));
createInterface({ input: process.stdin }).on('line', line => {
  const record = JSON.parse(line);
  const data = record.type === 'get_available_models' ? { models } : record.type === 'get_state' ? { model: selected } : undefined;
  process.stdout.write(JSON.stringify({ type: 'response', id: record.id, success: true, data }) + '\\n');
});
`;
  await writeFile(executable, script, { mode: 0o755 });
  return executable;
}

function fixturePi(models = []) {
  return { discover: async () => ({
    executable: 'false', env: {}, version: '0-fake',
    get defaultWorkingDirectory() { throw new Error('host unusable'); },
    defaultModel: { provider: 'fixture', model: 'm' }, capacity: { fixture: 1 },
    probeThinkingLevels: async () => {}, resolve: list => ({ agents: list, models }),
  }) };
}

const until = async predicate => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('the condition never settled');
};

// @relation(RF-SWT-FLOOR-152, scope=range_start, role=Test)
test('startup discovers the host and refuses to open intake when a granted profile skill is unknown', async t => {
  const executable = await fakePi(t);
  const previous = process.env.REFAINERY_PI_BIN;
  process.env.REFAINERY_PI_BIN = executable;
  t.after(() => {
    if (previous === undefined) delete process.env.REFAINERY_PI_BIN;
    else process.env.REFAINERY_PI_BIN = previous;
  });

  const orchestrator = join(config, 'agents', 'orchestrator.yaml');
  const original = await readFile(orchestrator, 'utf8');
  try {
    // Grant a skill the profile does not contain.
    await writeFile(orchestrator, stringify({ schemaVersion: 3, id: 'orchestrator', name: 'Orchestrator',
      extends: 'builtin:agent', availableTools: ['get_goal', 'update_goal'], skills: ['ghost-skill'],
      prompts: { firstReply: { tools: ['get_goal'] } } }));
    const blocked = new RequestDispatcher();
    t.after(() => blocked.stop().catch(() => {}));
    await assert.rejects(blocked.start(), /Unknown skill "ghost-skill" is not available in the Pi profile/);
    assert.equal(blocked.enabled(), false, 'a refused startup never becomes ready');
    await assert.rejects(blocked.submit('too late'), /not ready to accept submissions/,
      'intake stays closed after the refusal');
    assert.equal((await readdir(stateDir).catch(() => [])).length, 0,
      'the refusal happens before the coordinator store is opened');

    // With the granted skills closed to the profile's real set, startup succeeds
    // and the catalog, settings, and status surfaces report exactly that host.
    await writeFile(orchestrator, original);
    const started = new RequestDispatcher();
    t.after(() => started.stop());
    await started.start();
    assert.equal(started.enabled(), true);
    assert.equal(started.pi().version, '9.9.9', 'the discovered host version is reported');
    assert.equal(started.pi().defaultModel, undefined, 'startup does not resolve live models');
    await started.loadThinkingCatalog();
    assert.deepEqual(started.pi().defaultModel, { provider: 'fixture', model: 'm' });
    const catalog = started.catalog();
    assert.ok(catalog.agents.some(agent => agent.id === 'orchestrator'), 'the catalog exposes the configured roots');
    assert.ok(started.agents().agents.some(agent => agent.id === 'orchestrator'),
      'the active configuration is what the surfaces report');
  } finally {
    await writeFile(orchestrator, original);
  }
});
// @relation(RF-SWT-FLOOR-152, scope=range_end)

// @relation(RF-SWT-FLOOR-183, scope=range_start, role=Test)
test('recovery preserves admission order when the first model probe finishes last', async t => {
  const dispatcher = new RequestDispatcher();
  const db = CoordinatorState.memory();
  const agents = await loadAgentConfiguration(config);
  agents.agents.find(a => a.id === 'alternate').model = { provider: 'fixture', model: 'm' };
  const ready = [];
  const scheduler = new ProviderScheduler({ fixture: 1 }, event => {
    if (event.phase === 'ready') ready.push(event.requestId);
  });
  const first = Promise.withResolvers();
  const pi = fixturePi();
  const discover = pi.discover;
  pi.discover = async definitions => {
    if (definitions[0].id === 'orchestrator') await first.promise;
    return discover();
  };
  dispatcher.runtime = { pi, db, scheduler, agents };
  t.after(() => dispatcher.stop());
  const ids = ['orchestrator', 'alternate'].map(rootAgent =>
    db.submit({ prompt: 'queued', rootAgent, source: 'web' }).request.id);
  dispatcher.resumeQueue();
  await new Promise(resolve => setImmediate(resolve));
  first.resolve();
  await until(() => !dispatcher.busy());
  assert.deepEqual(ready, ids);
});
// @relation(RF-SWT-FLOOR-183, scope=range_end)

// @relation(RF-SWT-FLOOR-151, scope=range_start, role=Test)
test('an accepted record launches one task that waits for its provider seat, claims the record, and retires when the run settles', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'refainery-dispatch-run-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  // This fixture exercises failures after admission, not the startup probe.
  const dispatcher = new RequestDispatcher(async () => {});
  const scheduler = new ProviderScheduler({ fixture: 1 });
  const db = CoordinatorState.memory();
  const agents = await loadAgentConfiguration(config);
  // A host Pi that fails on first use: the run settles without any provider,
  // which is enough to observe seat, claim, and retirement.
  dispatcher.runtime = { pi: fixturePi(), db, scheduler, agents };
  t.after(() => dispatcher.stop());

  // Occupy the only provider seat, then accept one background goal.
  const blocker = scheduler.session({ requestId: 'blocker', agentId: 'agent-001', provider: 'fixture', priority: 'user-initiated', model: 'm' });
  await blocker.acquire();
  const once = await dispatcher.submit('Wait for the seat', undefined, { sourceRequestId: 'same-key' });
  const acceptance = once;
  assert.equal(acceptance.status, 'queued');
  assert.equal(dispatcher.active.size, 1, 'the accepted record launches exactly one task');

  // A repeated identical submission reuses the request and launches nothing new.
  const again = await dispatcher.submit('Wait for the seat', undefined, { sourceRequestId: 'same-key' });
  assert.equal(again.requestId, once.requestId);
  assert.equal(dispatcher.active.size, 1, 'the durable retry never launches a second task');

  // While the seat is held the record waits unclaimed, and the seat counts it.
  assert.equal(db.get(acceptance.requestId).status, 'queued', 'the record is not claimed before its seat');
  assert.deepEqual(scheduler.snapshot().map(provider => provider.waiting), [1], 'the waiting seat is accounted for');

  blocker.release();
  await until(() => dispatcher.active.size === 0);
  const settled = db.get(acceptance.requestId);
  assert.equal(settled.status, 'failed', 'the unusable host settles the run as a startup failure');
  assert.match(settled.error ?? '', /host unusable|Execution stopped before opening a Pi session/);
  assert.deepEqual(scheduler.snapshot().map(provider => provider.occupiedSlots), [0], 'the seat is released when the task retires');
});
// @relation(RF-SWT-FLOOR-151, scope=range_end)
// @relation(RF-SWT-FLOOR-157, scope=range_start, role=Test)
test('intake thinking overrides are validated against the reachable tree and model levels, persisted, and part of retry identity', async t => {
  const dispatcher = new RequestDispatcher(async () => {});
  const db = CoordinatorState.memory();
  const agents = await loadAgentConfiguration(config);
  // The non-default root and its descendants appear after the default root.
  agents.agents.find(agent => agent.id === 'alternate').allowedAgents = ['reader'];
  agents.agents.find(agent => agent.id === 'reader').allowedAgents = ['finisher'];
  const scheduler = new ProviderScheduler({ fixture: 1 });
  dispatcher.runtime = {
    db, scheduler, agents,
    pi: fixturePi([{ id: 'default', provider: 'fixture', modelId: 'm', contextWindow: 65536,
      reasoning: true, input: ['text'], thinkingLevels: ['off', 'medium'], defaultThinkingLevel: 'medium' }]),
  };
  t.after(() => dispatcher.stop());
  // The catalog exposes each kind's model and offered thinking levels for intake UIs.
  assert.deepEqual((await dispatcher.loadThinkingCatalog()).find(agent => agent.id === 'orchestrator'), {
    id: 'orchestrator', name: 'Orchestrator', model: { provider: 'fixture', model: 'm' },
    thinkingLevel: null, thinkingLevels: ['off', 'medium'], defaultThinkingLevel: 'medium', allowedAgents: [] });
  // A level the bound model does not offer is rejected before durable intake.
  await assert.rejects(dispatcher.submit('Nope', 'orchestrator', { thinkingLevels: { orchestrator: 'xhigh' } }),
    error => error.status === 400 && /not available on fixture\/m/.test(error.message));
  // A kind outside the root's reachable tree is rejected even with a valid level.
  await assert.rejects(dispatcher.submit('Nope', 'orchestrator', { thinkingLevels: { alternate: 'medium' } }),
    error => error.status === 400);
  // So is a level outside the Pi set.
  await assert.rejects(dispatcher.submit('Nope', 'orchestrator', { thinkingLevels: { orchestrator: 'loud' } }),
    error => error.status === 400);
  // Occupy the only seat so the accepted run waits instead of settling, keeping
  // intake open while the stored overrides are observed.
  const blocker = scheduler.session({ requestId: 'blocker', agentId: 'agent-001',
    provider: 'fixture', priority: 'user-initiated', model: 'm' });
  await blocker.acquire();
  const thinkingLevels = { alternate: 'medium', reader: 'off', finisher: 'medium' };
  const accepted = await dispatcher.submit('With overrides', 'alternate',
    { sourceRequestId: 'overrides', thinkingLevels });
  assert.deepEqual(db.get(accepted.requestId).request.thinkingLevels, thinkingLevels);
  // Retry identity includes the overrides: identical content replays, changed content conflicts.
  const replay = await dispatcher.submit('With overrides', 'alternate',
    { sourceRequestId: 'overrides', thinkingLevels });
  assert.equal(replay.requestId, accepted.requestId);
  await assert.rejects(dispatcher.submit('With overrides', 'alternate',
    { sourceRequestId: 'overrides', thinkingLevels: { ...thinkingLevels, finisher: 'off' } }),
    error => error.status === 409);
  blocker.release();
  await until(() => dispatcher.active.size === 0);
});
// @relation(RF-SWT-FLOOR-157, scope=range_end)
