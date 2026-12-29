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
import { budgetElapsedMs, budgetGraceMs, timeBoundMs } from '../source/backend/time-bound.ts';

const input = { prompt: 'Bounded goal', rootAgent: 'orchestrator', source: 'web' };
const mins = m => m * 60_000;
const hours = h => mins(h * 60);
const start = Date.parse('2026-01-01T00:00:00.000Z');

function running(db, overrides = {}, cwd) {
  const queued = db.submit({ ...input, ...overrides });
  assert.equal(db.claim(queued.request.id), true);
  return new AgentWorkflow(db, db.get(queued.request.id).request, {}, cwd);
}

function manage(dispatcher, workflow) {
  const controller = new AbortController();
  let skips = 0;
  dispatcher.active.set(workflow.state.requestId, { controller, control: { workflow, skipUnstarted: () => { skips++; } } });
  return { signal: controller.signal, get skips() { return skips; } };
}

function restore(db, workflow) {
  return new AgentWorkflow(db, db.get(workflow.state.requestId).request, {}, undefined, db.workflow(workflow.state.runId));
}

test('an omitted time bound is stored as eight hours and joins retry identity', () => {
  const db = CoordinatorState.memory();
  assert.equal(db.submit(input).request.timeBound, 'unbound');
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

test('upgrading a v3 coordinator adds the time-bound column with the unbound default', async t => {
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
    assert.equal(upgraded.get(id).request.timeBound, 'unbound');
    assert.equal(upgraded.submit({ ...input, sourceRequestId: 'after-upgrade' }).request.timeBound, 'unbound');
  } finally { upgraded.close(); }
});

test('the run budget starts at the first prompted phase, pauses without a seat, and expires on schedule', () => {
  const db = CoordinatorState.memory();
  const workflow = running(db, { timeBound: '2h' });
  assert.deepEqual(workflow.state.budget, { limitMs: hours(2), accumulatedMs: 0, activeSince: null });
  assert.equal(budgetElapsedMs(workflow.state.budget, start + hours(24)), 0);
  workflow.budgetPhaseBegin(start);
  assert.equal(db.workflow(workflow.state.runId).budget.activeSince, new Date(start).toISOString());
  workflow.budgetPhaseBegin(start + mins(10));
  workflow.budgetPhaseEnd(start + mins(80));
  assert.equal(budgetElapsedMs(workflow.state.budget, start + mins(85)), mins(85));
  workflow.budgetPhaseEnd(start + mins(90));
  assert.equal(db.workflow(workflow.state.runId).budget.activeSince, null);
  assert.equal(budgetElapsedMs(db.workflow(workflow.state.runId).budget, start + hours(24)), mins(90));
  workflow.budgetPhaseBegin(start + hours(24));
  assert.equal(budgetElapsedMs(workflow.state.budget, start + hours(24) + mins(30)), hours(2));
});

test('notice windows tighten at exactly 60 and 30 minutes remaining for every bound', () => {
  for (const timeBound of ['2h', '4h', '8h']) {
    const workflow = running(CoordinatorState.memory(), { timeBound });
    workflow.budgetPhaseBegin(start);
    const limit = timeBoundMs(timeBound);
    const ticks = [];
    let previous;
    for (let elapsed = 0; elapsed < limit; elapsed += mins(1)) {
      const notice = workflow.budgetNotice(start + elapsed);
      if (notice.sequence === previous) continue;
      if (elapsed) assert.equal(workflow.budgetNotice(start + elapsed - 1).sequence, previous);
      ticks.push((limit - elapsed) / mins(1));
      previous = notice.sequence;
    }
    const expected = [];
    for (let left = limit / mins(1); left > 60; left -= 30) expected.push(left);
    assert.deepEqual(ticks, [...expected, 60, 45, 30, 20, 10], timeBound);
  }
});

test('budget ticks coalesce and the 30-minute warning is advisory', () => {
  const db = CoordinatorState.memory(), dispatcher = new RequestDispatcher();
  const workflow = running(db, { timeBound: '2h' });
  const task = manage(dispatcher, workflow);
  workflow.budgetPhaseBegin(start);
  assert.match(workflow.budgetNotice(start).text, /120 min/);
  const late = workflow.budgetNotice(start + mins(85));
  assert.equal(late.sequence, workflow.budgetNotice(start + mins(75)).sequence);
  assert.match(late.text, /35 min/);
  dispatcher.checkTimeBounds(start + mins(90));
  assert.match(workflow.budgetNotice(start + mins(90)).text, /30 min.*Soft Wrap up/);
  assert.match(workflow.budgetNotice(start + mins(100)).text, /20 min.*Soft Wrap up/);
  assert.equal(workflow.wrappingUp, false);
  assert.equal(task.skips, 0);
  assert.equal(workflow.state.steering, undefined);
});

test('expiry wraps up once and cancels an unfinished request at the actual wall-clock cutoff', () => {
  const db = CoordinatorState.memory(), dispatcher = new RequestDispatcher();
  dispatcher.runtime = { db };
  const workflow = running(db, { timeBound: '2h' });
  const task = manage(dispatcher, workflow);
  const expiry = start + hours(2), cutoff = expiry + budgetGraceMs;
  workflow.budgetPhaseBegin(start);
  dispatcher.checkTimeBounds(expiry + 4000);
  workflow.budgetPhaseEnd(expiry + 4000);
  const saved = () => db.workflow(workflow.state.runId);
  assert.equal(saved().budget.expiredAt, expiry);
  assert.equal(saved().budget.cancelAt, cutoff);
  assert.equal(saved().steering[0].trigger, 'time-bound');
  assert.equal(task.skips, 1);
  dispatcher.checkTimeBounds(cutoff - 1);
  assert.equal(task.signal.aborted, false);
  assert.equal(saved().status, 'running');
  assert.match(workflow.budgetNotice(cutoff - mins(1)).text, /cancellation in 1 min/);
  let statusAtAbort;
  task.signal.addEventListener('abort', () => { statusAtAbort = db.get(workflow.state.requestId).status; });
  dispatcher.checkTimeBounds(cutoff);
  assert.equal(statusAtAbort, 'cancelled', 'cancellation commits before abort');
  assert.equal(saved().budget.cancelledAt, cutoff);
  assert.equal(dispatcher.steeringStatus(db.get(workflow.state.requestId)).cancellationReason, 'time-bound');
  dispatcher.checkTimeBounds(cutoff + hours(1));
  assert.equal(task.skips, 1);
  assert.equal(saved().steering.length, 1);
});

test('manual hard Wrap up keeps its identity and only a bound expiry arms its cutoff', () => {
  const db = CoordinatorState.memory(), dispatcher = new RequestDispatcher();
  const workflow = running(db, { timeBound: '4h' });
  const task = manage(dispatcher, workflow);
  workflow.steer('wrap-up', undefined, { id: 'desk-op', fingerprint: 'user' });
  workflow.budgetPhaseBegin(start);
  workflow.budgetPhaseEnd(start + hours(3));
  dispatcher.checkTimeBounds(start + hours(24));
  assert.equal(workflow.state.budget.cancelAt, undefined);
  workflow.budgetPhaseBegin(start + hours(24));
  dispatcher.checkTimeBounds(start + hours(25));
  assert.equal(workflow.state.budget.cancelAt, start + hours(25) + budgetGraceMs);
  assert.deepEqual(workflow.state.steering.map(op => [op.operationId, op.trigger]), [['desk-op', undefined]]);
  assert.equal(task.skips, 0);
});

test('recovery preserves observed seated time and the grace deadline, without a seat', () => {
  const db = CoordinatorState.memory(), dispatcher = new RequestDispatcher();
  const workflow = running(db, { timeBound: '2h' }, '/tmp');
  manage(dispatcher, workflow);
  workflow.budgetPhaseBegin(start);
  dispatcher.checkTimeBounds(start + mins(110));
  db.recoverOnStartup();
  const resumed = restore(db, workflow);
  manage(dispatcher, resumed);
  dispatcher.checkTimeBounds(start + hours(24));
  assert.match(resumed.budgetNotice(start + hours(24)).text, /10 min.*Soft Wrap up/);
  resumed.budgetPhaseBegin(start + hours(24));
  const expiry = start + hours(24) + mins(10), cutoff = expiry + budgetGraceMs;
  dispatcher.checkTimeBounds(expiry);
  db.recoverOnStartup();
  const duringGrace = restore(db, resumed);
  const task = manage(dispatcher, duringGrace);
  dispatcher.checkTimeBounds(cutoff - 1);
  assert.equal(task.signal.aborted, false);
  assert.equal(duringGrace.state.budget.cancelAt, cutoff);
  assert.equal(task.skips, 0);
  db.recoverOnStartup();
  const afterGrace = restore(db, duringGrace);
  const overdue = manage(dispatcher, afterGrace);
  dispatcher.checkTimeBounds(cutoff + mins(5));
  assert.equal(overdue.signal.aborted, true);
  assert.equal(db.get(workflow.state.requestId).status, 'cancelled');
  assert.equal(afterGrace.state.steering.length, 1);
});

test('a final seat closing at shutdown preserves the expiry crossing before Wrap up is reconciled', () => {
  const db = CoordinatorState.memory(), dispatcher = new RequestDispatcher();
  const workflow = running(db, { timeBound: '2h' }, '/tmp');
  const expiry = start + hours(2);
  workflow.budgetPhaseBegin(start);
  workflow.budgetPhaseEnd(expiry + 123);
  db.recoverOnStartup();
  const resumed = restore(db, workflow);
  const task = manage(dispatcher, resumed);
  dispatcher.checkTimeBounds(expiry + budgetGraceMs);
  assert.equal(resumed.state.budget.expiredAt, expiry);
  assert.equal(task.signal.aborted, true);
});

test('bound helpers map the accepted values and a missing pre-feature budget is untimed', () => {
  assert.equal(timeBoundMs('2h'), hours(2));
  assert.equal(timeBoundMs('4h'), hours(4));
  assert.equal(timeBoundMs('8h'), hours(8));
  assert.equal(timeBoundMs('unbound'), null);
  const db = CoordinatorState.memory();
  const dispatcher = new RequestDispatcher();
  const legacy = running(db, { timeBound: '8h' });
  delete legacy.state.budget; // A checkpoint saved before the time-bound feature.
  const unbound = running(db, { timeBound: 'unbound' });
  for (const workflow of [legacy, unbound]) {
    const task = manage(dispatcher, workflow);
    workflow.budgetPhaseBegin(start);
    dispatcher.checkTimeBounds(start + hours(240));
    assert.equal(workflow.budgetNotice(), null);
    assert.equal(workflow.wrappingUp, false);
    assert.equal(task.signal.aborted, false);
  }
});
// @relation(RF-SWT-FLOOR-122, RF-SWT-FLOOR-123, scope=range_end, role=Test)
