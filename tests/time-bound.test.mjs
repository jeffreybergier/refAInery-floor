// @relation(RF-SWT-FLOOR-122, RF-SWT-FLOOR-123, scope=range_start, role=Test)
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CoordinatorState, IntakeConflict } from '../source/backend/coordinator-state.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { RequestDispatcher } from '../source/backend/web-dispatch.ts';
import { budgetElapsedMs, timeBoundMs } from '../source/backend/time-bound.ts';

const input = { prompt: 'Bounded goal', rootAgent: 'orchestrator', source: 'web' };
const hours = h => h * 60 * 60_000;

function running(db, overrides = {}) {
  const queued = db.submit({ ...input, ...overrides });
  assert.equal(db.claim(queued.request.id), true);
  return new AgentWorkflow(db, db.get(queued.request.id).request, {});
}

test('an omitted time bound is stored as eight hours and joins retry identity', () => {
  const db = CoordinatorState.memory();
  assert.equal(db.submit(input).request.timeBound, '8h');
  for (const timeBound of ['2h', '4h', 'unbound']) {
    assert.equal(db.submit({ ...input, timeBound, source: `s-${timeBound}` }).request.timeBound, timeBound);
  }
  for (const timeBound of ['1h', '6h', '12h', '10m', '', '8h ', null, 8]) {
    assert.throws(() => db.submit({ ...input, timeBound }), /Invalid request/, String(timeBound));
  }
  const keyed = db.submit({ ...input, sourceRequestId: 'key-1', timeBound: '2h' });
  assert.equal(db.submit({ ...input, sourceRequestId: 'key-1', timeBound: '2h' }).request.id, keyed.request.id);
  for (const timeBound of ['4h', '8h', 'unbound', undefined]) {
    assert.throws(() => db.submit({ ...input, sourceRequestId: 'key-1', ...(timeBound === undefined ? {} : { timeBound }) }),
      IntakeConflict, `changed bound ${timeBound ?? 'omitted'}`);
  }
});

test('upgrading a v3 coordinator adds the time-bound column with the eight-hour default', async t => {
  const root = await mkdtemp(join(tmpdir(), 'floor-timebound-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const current = await CoordinatorState.open(root);
  const id = current.submit({ ...input, timeBound: '2h' }).request.id;
  const file = current.stateFile;
  current.close();
  const old = new DatabaseSync(file);
  old.exec('ALTER TABLE requests DROP COLUMN time_bound; PRAGMA user_version = 3;');
  old.close();

  const upgraded = await CoordinatorState.open(root);
  try {
    assert.equal(upgraded.get(id).request.timeBound, '8h');
    assert.equal(upgraded.submit({ ...input, sourceRequestId: 'after-upgrade' }).request.timeBound, '8h');
  } finally { upgraded.close(); }
});

test('the run budget starts at the first prompted phase, pauses without a seat, and expires on schedule', () => {
  const db = CoordinatorState.memory();
  const workflow = running(db, { timeBound: '2h' });
  assert.deepEqual(workflow.state.budget, { limitMs: hours(2), accumulatedMs: 0, activeSince: null });
  // Queue and seat waits never advance the clock.
  assert.equal(workflow.budgetExpired(Date.now() + hours(24)), false);

  workflow.budgetPhaseBegin();
  assert.ok(db.workflow(workflow.state.runId).budget.activeSince, 'the active interval is durable');
  // Simulate ninety minutes of prompted work, then the phase ends and waits for a child's seat.
  workflow.state.budget.activeSince = new Date(Date.now() - 90 * 60_000).toISOString();
  workflow.budgetPhaseEnd();
  assert.equal(db.workflow(workflow.state.runId).budget.activeSince, null);
  assert.ok(workflow.state.budget.accumulatedMs >= 89 * 60_000);
  assert.equal(budgetElapsedMs(db.workflow(workflow.state.runId).budget), workflow.state.budget.accumulatedMs);
  assert.equal(workflow.budgetExpired(), false);
  // The long wait continues past the two-hour wall clock, but only the seated ninety minutes count.
  assert.equal(workflow.budgetExpired(Date.now() + hours(23)), false);
  workflow.budgetPhaseBegin();
  assert.equal(workflow.budgetExpired(Date.now() + 31 * 60_000), true);
});

test('an unbound goal carries no budget and is never timed', () => {
  const db = CoordinatorState.memory();
  const workflow = running(db, { timeBound: 'unbound' });
  assert.equal(workflow.state.budget, undefined);
  workflow.budgetPhaseBegin();
  assert.equal(workflow.budgetExpired(Date.now() + hours(240)), false);
  workflow.budgetPhaseEnd();
});

test('an expired bound wraps the run up exactly once and records its trigger', () => {
  const db = CoordinatorState.memory();
  const dispatcher = new RequestDispatcher();
  const workflow = running(db, { timeBound: '2h' });
  let skipped = 0;
  dispatcher.active.set(workflow.state.requestId, { control: { workflow, skipUnstarted: () => { skipped++; } } });
  workflow.budgetPhaseBegin();
  workflow.state.budget.activeSince = new Date(Date.now() - hours(3)).toISOString();
  dispatcher.checkTimeBounds();
  assert.equal(workflow.wrappingUp, true);
  assert.equal(skipped, 1);
  let run = db.workflow(workflow.state.runId);
  assert.equal(run.steering.length, 1);
  assert.equal(run.steering[0].kind, 'wrap-up');
  assert.equal(run.steering[0].trigger, 'time-bound');
  // Repeated checks never trigger a second wrap-up.
  dispatcher.checkTimeBounds();
  dispatcher.checkTimeBounds(Date.now() + hours(10));
  run = db.workflow(workflow.state.runId);
  assert.equal(run.steering.length, 1);
  assert.equal(run.status, 'running', 'expiry alone never settles the request');
});

test('expiry leaves a GOAL Desk wrap-up untouched and never times unbound or seat-blocked work', () => {
  const db = CoordinatorState.memory();
  const dispatcher = new RequestDispatcher();
  const workflow = running(db, { timeBound: '4h' });
  workflow.steer('wrap-up', undefined, { id: 'desk-op', fingerprint: 'user' });
  let touched = 0;
  dispatcher.active.set(workflow.state.requestId, { control: { workflow, skipUnstarted: () => { touched++; } } });
  workflow.budgetPhaseBegin();
  workflow.state.budget.activeSince = new Date(Date.now() - hours(5)).toISOString();
  dispatcher.checkTimeBounds();
  const run = db.workflow(workflow.state.runId);
  assert.equal(run.steering.length, 1);
  assert.equal(run.steering[0].trigger, undefined, 'the accepted user wrap-up keeps its own identity');
  assert.equal(touched, 0);

  // Seat-blocked: budget is below the limit, so nothing fires even far past the wall clock.
  const waiting = running(db, { source: 'cli', timeBound: '2h' });
  dispatcher.active.set(waiting.state.requestId, { control: { workflow: waiting, skipUnstarted: () => { touched++; } } });
  waiting.budgetPhaseBegin();
  waiting.state.budget.activeSince = new Date(Date.now() - 60 * 60_000).toISOString();
  waiting.budgetPhaseEnd();
  dispatcher.checkTimeBounds(Date.now() + hours(24));
  assert.equal(waiting.wrappingUp, false);
  assert.equal(touched, 0);

  const unbound = running(db, { source: 'cli', timeBound: 'unbound' });
  dispatcher.active.set(unbound.state.requestId, { control: { workflow: unbound, skipUnstarted: () => { touched++; } } });
  unbound.budgetPhaseBegin();
  dispatcher.checkTimeBounds(Date.now() + hours(240));
  assert.equal(unbound.wrappingUp, false);
  assert.equal(touched, 0);
});

test('bound helpers map the accepted values and a missing pre-feature budget is untimed', () => {
  assert.equal(timeBoundMs('2h'), hours(2));
  assert.equal(timeBoundMs('4h'), hours(4));
  assert.equal(timeBoundMs('8h'), hours(8));
  assert.equal(timeBoundMs('unbound'), null);
  const db = CoordinatorState.memory();
  const workflow = running(db, { timeBound: '8h' });
  delete workflow.state.budget; // A checkpoint saved before the time-bound feature.
  workflow.budgetPhaseBegin();
  assert.equal(workflow.budgetExpired(Date.now() + hours(240)), false);
  workflow.budgetPhaseEnd();
});
// @relation(RF-SWT-FLOOR-122, RF-SWT-FLOOR-123, scope=range_end, role=Test)
