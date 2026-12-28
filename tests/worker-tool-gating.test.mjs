// Worker-side tool-call gating in the managed Pi extension
// (source/extensions/host-pi.ts), driven directly against the extension's
// registered hooks with a fake Pi surface and the real worker socket
// protocol — no Pi CLI, model, credentials or running service involved. The
// suite pins the mixed-batch rule: when the current assistant message's tool
// batch contains update_goal together with any other call, every call in that
// batch is blocked; a lone update_goal passes through; a mixed batch without
// update_goal passes through; and a batch check reads only the last assistant
// message of the branch. The single-call bash default timeout the same hook
// applies is asserted as observed behavior of the same handler.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listenForWorker } from '../source/backend/pi-worker-protocol.ts';
import hostPi from '../source/extensions/host-pi.ts';
import { fixtureGuidance } from './helpers/guidance.mjs';

const BLOCKED_BATCH = { block: true, reason: 'Call update_goal separately from all other tools.' };

// A minimal stand-in for the Pi extension surface hostPi registers against.
function fakeExtension() {
  const hooks = new Map();
  return {
    hooks,
    registerTool() {}, appendEntry() {}, sendMessage() { assert.fail("unexpected loop reminder"); },
    getActiveTools: () => [], getAllTools: () => [], getCommands: () => [],
    setActiveTools() {},
    on(name, hook) { hooks.set(name, hook); },
  };
}

/** Load the worker extension over a real worker socket whose only answer is
 * the lifecycle phase, then run before_agent_start so the worker is active. */
async function gatingWorker(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-gating-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = await listenForWorker(join(root, 'worker.sock'), async request => {
    if (request.type === 'phase') return null;
    throw new Error('unexpected worker request: ' + request.type);
  });
  t.after(() => server.close());
  const file = join(root, 'worker.json');
  await writeFile(file, JSON.stringify({
    socket: join(root, 'worker.sock'),
    agent: { name: 'Gating worker', availableTools: [], allowedAgents: [], instructions: '' },
    guidance: fixtureGuidance,
    provenance: { v: 1, sessionId: 'session-1', runId: 'run-1', agentId: 'agent-001' },
  }));
  process.env.REFAINERY_WORKER_FILE = file;
  t.after(() => { delete process.env.REFAINERY_WORKER_FILE; });
  const pi = fakeExtension();
  await hostPi(pi);
  const state = { branch: [] };
  const ctx = {
    signal: undefined, abort() { this.aborted = true; }, aborted: false,
    sessionManager: { getSessionId: () => 'session-1', getBranch: () => state.branch },
  };
  await pi.hooks.get('before_agent_start')({}, ctx); // Marks the worker active.
  const call = (names, toolName = names[0], input = {}) =>
    pi.hooks.get('tool_call')({ toolName, input }, ctx);
  return { state, call, pi, ctx };
}

const assistantRound = (...names) =>
  ({ type: 'message', message: { role: 'assistant', content: names.map(name => ({ type: 'toolCall', name })) } });

// @relation(RF-SWT-FLOOR-176, scope=range_start, role=Test)
test('a tool batch mixing update_goal with another call is blocked, a lone update_goal passes', async t => {
  const { state, call } = await gatingWorker(t);

  // update_goal paired with a shell call: the whole batch is blocked.
  state.branch = [assistantRound('bash', 'update_goal')];
  assert.deepEqual(call(['bash', 'update_goal'], 'bash', {}), BLOCKED_BATCH);

  // Order does not matter: update_goal followed by a read is blocked too.
  state.branch = [assistantRound('update_goal', 'read')];
  assert.deepEqual(call(['update_goal', 'read'], 'update_goal', { status: 'complete', report: 'Verdict' }), BLOCKED_BATCH);

  // A lone update_goal is the required shape and is not blocked.
  state.branch = [assistantRound('update_goal')];
  assert.equal(call(['update_goal'], 'update_goal', { status: 'complete', report: 'Verdict' }), undefined);

  // A mixed batch without update_goal is not blocked; the same hook applies
  // the observed 30 s default to a single bash call's timeout.
  state.branch = [assistantRound('bash', 'read')];
  const input = {};
  assert.equal(call(['bash', 'read'], 'bash', input), undefined);
  state.branch = [assistantRound('bash')];
  const single = {};
  assert.equal(call(['bash'], 'bash', single), undefined);
  assert.equal(single.timeout, 30, 'a lone bash call receives the default 30 s timeout');
});

test('the batch check reads only the last assistant message of the branch', async t => {
  const { state, call } = await gatingWorker(t);

  // An earlier mixed round is history: only the trailing lone submission is
  // inspected, so it passes.
  state.branch = [assistantRound('bash', 'update_goal'), { type: 'message', message: { role: 'toolResult', content: [] } },
    assistantRound('update_goal')];
  assert.equal(call(['update_goal'], 'update_goal', { status: 'complete', report: 'Verdict' }), undefined);

  // The newest assistant message decides, even when an older one was a lone
  // submission: a fresh mixed batch is blocked.
  state.branch = [assistantRound('update_goal'), assistantRound('bash', 'update_goal')];
  assert.deepEqual(call(['bash', 'update_goal'], 'bash', {}), BLOCKED_BATCH);

  // With no assistant message on the branch there is no batch to inspect.
  state.branch = [];
  assert.equal(call(['bash'], 'bash', {}), undefined);
});
// @relation(RF-SWT-FLOOR-176, scope=range_end)
// @relation(RF-SWT-FLOOR-061, scope=line, role=Test)
test('consecutive tool rounds never inject a loop prompt', async t => {
  const { pi, ctx } = await gatingWorker(t);
  for (let i = 0; i < 41; i++) {
    await pi.hooks.get('turn_end')({ toolResults: [], message: assistantRound('read').message }, ctx);
  }
  assert.equal((await pi.hooks.get('before_agent_start')({}, ctx)).message, undefined);
});
