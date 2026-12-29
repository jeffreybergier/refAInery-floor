// Regression tests for the harness-notice visibility fix: FLOOR steering
// instructions (GOAL Desk wrap-up / per-agent operator steering) and
// time-budget notices reach managed workers as transient context injections, and are mirrored into the
// Pi session history as plain custom entries (refainery-steering /
// refainery-budget) so the NOC transcript can render them at tier 2. The
// mirror must never become a second model-delivery path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiSessionIndex } from '../source/backend/pi-session-index.ts';
import { listenForWorker } from '../source/backend/pi-worker-protocol.ts';
import hostPi from '../source/extensions/host-pi.ts';
import { entry, header, jsonl } from './helpers/pi-sessions.mjs';
import { fixtureGuidance } from './helpers/guidance.mjs';

const STEERING = { operationId: 'op-1', kind: 'wrap-up', message: 'Wrap up now. Report what finished.' };
const BUDGET = { sequence: 'running:3', text: 'FLOOR goal time budget: 30 min of shared execution time remaining.' };

// ── Transcript projection ────────────────────────────────────────────────

async function noticeFixture(t, extra = []) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-notices-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'notice.jsonl');
  await writeFile(file, jsonl(header('notice'),
    entry('custom', 'steer-1', null, { customType: 'refainery-steering', data: STEERING }),
    entry('custom', 'budget-1', 'steer-1', { customType: 'refainery-budget', data: BUDGET }),
    ...extra));
  const index = new PiSessionIndex(root);
  t.after(() => index.close());
  const [session] = await index.list();
  return index.detail(session.key, null, 0, { tier: 2, order: 'asc', errors: false, usage: false });
}

test('harness steering and budget notices render as tier 2 steering cards', async t => {
  const page = await noticeFixture(t);
  assert.deepEqual(page.entries.map(item => item.kind), ['steering', 'steering']);
  const [steering, budget] = page.entries;
  assert.equal(steering.title, 'GOAL Desk wrap-up');
  assert.equal(steering.context, 'Harness');
  assert.deepEqual(steering.body, [{ format: 'plain', text: STEERING.message }]);
  assert.equal(budget.title, 'Time budget notice');
  assert.deepEqual(budget.body, [{ format: 'plain', text: BUDGET.text }]);
});

test('steering notices stay absent from tier 1 and appear at every higher tier', async t => {
  const filters = { order: 'asc', errors: false, usage: false };
  for (const [tier, expected] of [[1, 0], [2, 2], [3, 2], [4, 2]]) {
    const root = await mkdtemp(join(tmpdir(), 'refainery-notices-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'notice.jsonl'), jsonl(header('notice'),
      entry('custom', 'steer-1', null, { customType: 'refainery-steering', data: STEERING }),
      entry('custom', 'budget-1', 'steer-1', { customType: 'refainery-budget', data: BUDGET })));
    const index = new PiSessionIndex(root);
    t.after(() => index.close());
    const [session] = await index.list();
    const page = await index.detail(session.key, null, 0, { ...filters, tier });
    assert.equal(page.entries.length, expected, `tier ${tier}`);
  }
});

test('a steer-kind instruction renders with the steering title and unknown custom types are untouched', async t => {
  const page = await noticeFixture(t, [
    entry('custom', 'steer-2', 'budget-1', { customType: 'refainery-steering', data: { operationId: 'op-2', kind: 'steer', message: 'Prioritize verification.' } }),
    entry('custom', 'other', 'steer-2', { customType: 'some-other-extension', data: { keep: 'verbatim' } }),
  ]);
  // @relation(RF-SWT-FLOOR-172, scope=line, role=Test)
  assert.deepEqual(page.entries.map(item => item.title), ['GOAL Desk wrap-up', 'Time budget notice', 'Operator steering']);
  // Unknown custom entries keep their previous projection (raw activity at tier >= 3, hidden at tier 2).
  const root = await mkdtemp(join(tmpdir(), 'refainery-notices-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'notice.jsonl'), jsonl(header('notice'),
    entry('custom', 'other', null, { customType: 'some-other-extension', data: { keep: 'verbatim' } })));
  const index = new PiSessionIndex(root);
  t.after(() => index.close());
  const [session] = await index.list();
  assert.deepEqual((await index.detail(session.key, null, 0, { tier: 2, order: 'asc', errors: false, usage: false })).entries, []);
});

// ── Worker extension: persistence mirror and single delivery ─────────────

function fakeExtension() {
  const hooks = new Map(), entries = [], sent = [], acks = [];
  return {
    hooks, entries, sent, acks,
    registerTool() {},
    appendEntry(customType, data) { entries.push({ customType, data }); },
    sendMessage(message, options) { sent.push({ message, options }); },
    getActiveTools: () => [], getAllTools: () => [], getCommands: () => [],
    setActiveTools() {},
    on(name, hook) { hooks.set(name, hook); },
  };
}

async function startWorker(t, { steering, budgetNotice, branch = () => [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = { instructions: steering ?? [], budgetNotice: budgetNotice ?? null };
  const acks = [];
  const server = await listenForWorker(join(root, 'worker.sock'), async request => {
    if (request.type === 'phase') return null;
    if (request.type === 'steering') return state;
    if (request.type === 'steeringContext') { acks.push(request.operations); return undefined; }
    throw new Error('unexpected request');
  });
  t.after(() => server.close());
  const file = join(root, 'worker.json');
  await writeFile(file, JSON.stringify({
    socket: join(root, 'worker.sock'),
    agent: { name: 'Test worker', availableTools: [], allowedAgents: [], instructions: '' },
    guidance: fixtureGuidance,
    provenance: { v: 1, sessionId: 'session-1', runId: 'run-1', agentId: 'agent-001' },
  }));
  process.env.REFAINERY_WORKER_FILE = file;
  t.after(() => { delete process.env.REFAINERY_WORKER_FILE; });
  const pi = fakeExtension();
  await hostPi(pi);
  const ctx = {
    aborted: false,
    abort() { this.aborted = true; },
    signal: undefined,
    sessionManager: { getSessionId: () => 'session-1', getBranch: branch },
  };
  await pi.hooks.get('before_agent_start')({}, ctx);
  return { pi, ctx, state, acks };
}

const contextTick = (pi, ctx) => pi.hooks.get('context')({ messages: [{ role: 'user', content: [{ type: 'text', text: 'prompt' }] }] }, ctx);
const injectedText = result => result.messages.at(-1).content.map(block => block.text).join('\n\n');

test('the context hook mirrors steering and budget notices into history exactly once per sequence', async t => {
  const { pi, ctx, state, acks } = await startWorker(t, { steering: [STEERING], budgetNotice: BUDGET });
  // First tick: injects to the model once and persists one mirror entry per notice.
  let result = await contextTick(pi, ctx);
  assert.match(injectedText(result), /GOAL Desk wrap-up instruction:\nWrap up now\./);
  assert.match(injectedText(result), /FLOOR goal time budget: 30 min/);
  assert.equal(injectedText(result).split('FLOOR goal time budget').length - 1, 1);
  assert.deepEqual(pi.entries, [
    { customType: 'refainery-steering', data: STEERING },
    { customType: 'refainery-budget', data: BUDGET },
  ]);
  // The ack protocol still confirms the operation the model is about to see.
  await pi.hooks.get('before_provider_request')({}, ctx);
  assert.deepEqual(acks, [['op-1']]);
  // Later ticks with the same state keep injecting but never re-persist.
  result = await contextTick(pi, ctx);
  assert.match(injectedText(result), /Wrap up now/);
  assert.equal(pi.entries.length, 2);
  // A new budget sequence persists exactly one more entry; the steering mirror stays single.
  state.budgetNotice = { sequence: 'warning:4', text: 'FLOOR goal time budget: 10 min remaining. Soft Wrap up.' };
  await contextTick(pi, ctx);
  assert.equal(pi.entries.length, 3);
  assert.equal(pi.entries.filter(item => item.customType === 'refainery-budget').length, 2);
  assert.equal(pi.entries.filter(item => item.customType === 'refainery-steering').length, 1);
  // No steer/follow-up delivery was used: the transient injection is the only model path.
  assert.deepEqual(pi.sent, []);
});

test('a branch countdown does not repeat an early goal reminder, but a resumed phase refreshes it', async t => {
  const budgetNotice = { sequence: 'running:90m', text: '90 minutes left', oncePerTick: true };
  const { pi, ctx, state } = await startWorker(t, { budgetNotice });
  assert.equal(injectedText(await contextTick(pi, ctx)), '90 minutes left');
  state.budgetNotice = { ...budgetNotice, text: '89 minutes left' };
  state.branchNotice = { sequence: 'branch:wrap-up:2', text: 'Branch wrap-up' };
  assert.equal(injectedText(await contextTick(pi, ctx)), 'Branch wrap-up');
  await pi.hooks.get('before_agent_start')({}, ctx);
  assert.equal(injectedText(await contextTick(pi, ctx)), '89 minutes left\n\nBranch wrap-up');
  assert.equal(pi.entries.length, 2);
});

test('a resumed worker does not duplicate mirrors already present on the branch', async t => {
  const branch = () => [
    entry('custom', 'old-steer', null, { customType: 'refainery-steering', data: STEERING }),
    entry('custom', 'old-budget', 'old-steer', { customType: 'refainery-budget', data: BUDGET }),
  ];
  const { pi, ctx } = await startWorker(t, { steering: [STEERING], budgetNotice: BUDGET, branch });
  const result = await contextTick(pi, ctx);
  assert.match(injectedText(result), /Wrap up now/);
  assert.match(injectedText(result), /FLOOR goal time budget: 30 min/);
  assert.deepEqual(pi.entries, []);
  await contextTick(pi, ctx);
  assert.deepEqual(pi.entries, []);
});

// @relation(RF-SWT-FLOOR-172, scope=range_start, role=Test)
test('a resumed worker does not re-mirror a per-agent steer instruction already in its history', async t => {
  const steer = { operationId: 'op-9', kind: 'steer', message: 'Prefer the durable store over the UI.' };
  // The worker restarted after the instruction was already mirrored and delivered.
  const branch = () => [
    entry('custom', 'steer-9', null, { customType: 'refainery-steering', data: steer }),
    entry('custom', 'budget-9', 'steer-9', { customType: 'refainery-budget', data: BUDGET }),
  ];
  const { pi, ctx, acks } = await startWorker(t, { steering: [steer], budgetNotice: BUDGET, branch });
  // Delivery into the model context continues; the mirror is written no second time.
  const result = await contextTick(pi, ctx);
  assert.match(injectedText(result), /Operator steering instruction:\nPrefer the durable store over the UI\./);
  assert.deepEqual(pi.entries, []);
  // Confirmation is the model-boundary ack, not the mirror: the operation is confirmed once.
  await pi.hooks.get('before_provider_request')({}, ctx);
  assert.deepEqual(acks, [['op-9']]);
  await contextTick(pi, ctx);
  assert.deepEqual(pi.entries, [], 'later ticks never re-persist an instruction the history already holds');
});
// @relation(RF-SWT-FLOOR-172, scope=range_end)

test('a new instruction on a resumed worker persists once while old mirrors are skipped', async t => {
  const persisted = [
    entry('custom', 'old-steer', null, { customType: 'refainery-steering', data: STEERING }),
    entry('custom', 'old-budget', 'old-steer', { customType: 'refainery-budget', data: BUDGET }),
  ];
  const { pi, ctx, state } = await startWorker(t, { steering: [STEERING], budgetNotice: BUDGET, branch: () => persisted });
  await contextTick(pi, ctx);
  assert.deepEqual(pi.entries, []);
  state.instructions = [{ operationId: 'op-2', kind: 'steer', message: 'Verify before reporting.' }];
  await contextTick(pi, ctx);
  assert.deepEqual(pi.entries, [{ customType: 'refainery-steering', data: state.instructions[0] }]);
});

test('a failed mirror never breaks model delivery or the worker', async t => {
  const { pi, ctx } = await startWorker(t, { steering: [STEERING], budgetNotice: BUDGET });
  pi.appendEntry = () => { throw new Error('disk full'); };
  const result = await contextTick(pi, ctx);
  assert.equal(ctx.aborted, false);
  assert.match(injectedText(result), /Wrap up now/);
  assert.match(injectedText(result), /FLOOR goal time budget: 30 min/);
  // The worker keeps running afterwards: a later tick still injects.
  const later = await contextTick(pi, ctx);
  assert.match(injectedText(later), /Wrap up now/);
});

test('empty steering state persists nothing and injects nothing', async t => {
  const { pi, ctx } = await startWorker(t, {});
  const result = await contextTick(pi, ctx);
  assert.equal(result, undefined);
  assert.deepEqual(pi.entries, []);
});
