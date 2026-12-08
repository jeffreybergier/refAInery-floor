// Store-level tests for per-agent steering (RF-SW-FLOOR-179). Every assertion
// here reads the DURABLE coordinator store the workflow checkpoints to —
// coordinator.sqlite runs.checkpoint steering targets and the command_receipts
// ledger — never a UI or desk projection. This closes the evidence gap
// RF-SWT-FLOOR-153 left open: a steer must be addressed to exactly one agent,
// a retry must never apply it twice, distinct identifiers must never coalesce,
// and "delivered" must mean the instruction reached the model input.
// @relation(RF-SW-FLOOR-179, RF-SWT-FLOOR-153, scope=range_start, role=Test)
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CoordinatorState } from '../source/backend/coordinator-state.ts';
import { AgentWorkflow, steeringLimit } from '../source/backend/agent-workflow.ts';
import { RequestDispatcher, SubmissionError } from '../source/backend/web-dispatch.ts';

const input = { prompt: 'Steering fixture', rootAgent: 'orchestrator', source: 'web' };

/** A durable coordinator with one claimed request, a root and one child agent,
 * plus a dispatcher wired to the workflow the way launch() wires real runs. */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'floor-steer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = await CoordinatorState.open(root);
  t.after(() => db.close());
  const queued = db.submit(input);
  const id = queued.request.id;
  assert.equal(db.claim(id), true);
  const workflow = new AgentWorkflow(db, db.get(id).request, {});
  // A second unfinished instance so "not the tree" is observable, not vacuous.
  workflow.state.agents.push({ id: 'agent-002', agent: 'worker', parentId: 'agent-001', title: 'Child',
    assignment: 'Child assignment', status: 'ready', sessionId: null, result: null });
  const dispatcher = new RequestDispatcher();
  dispatcher.runtime = { db };
  dispatcher.active.set(id, { controller: new AbortController(), control: { workflow, skipUnstarted: () => {} } });
  // Read the store back the way an outside observer would: the file, not memory.
  const read = sql => {
    const reader = new DatabaseSync(join(root, 'coordinator.sqlite'), { readOnly: true });
    try { return reader.prepare(sql).all(); } finally { reader.close(); }
  };
  const stored = () => JSON.parse(read('SELECT checkpoint FROM runs')[0].checkpoint);
  const receipts = () => read('SELECT operation_id AS id, method, receipt FROM command_receipts')
    .map(row => ({ id: row.id, method: row.method, receipt: JSON.parse(row.receipt) }));
  const steer = (message, operationId, agent = 'agent-001') =>
    dispatcher.steerCommand(id, 'steer', message, operationId, agent);
  return { id, db, workflow, dispatcher, stored, receipts, steer };
}

const status = (code, message) => error =>
  error instanceof SubmissionError && error.status === code && (!message || error.message === message);

test('a steer addresses exactly one unfinished agent and never the tree', async t => {
  const f = await fixture(t);
  const receipt = f.steer('Focus on verification.', 'op-one', 'agent-002');
  assert.deepEqual(receipt, { requestId: f.id, operationId: 'op-one', kind: 'steer',
    steeringAccepted: true, agentInstanceId: 'agent-002' });
  const run = f.stored();
  assert.deepEqual(run.steering.map(op => [op.operationId, op.kind, op.targets]),
    [['op-one', 'steer', { 'agent-002': 'pending' }]], 'the durable entry carries a single target');
  assert.deepEqual(f.workflow.instructions('agent-001'), [], 'the root is offered nothing');
  assert.deepEqual(f.workflow.instructions('agent-002'),
    [{ operationId: 'op-one', kind: 'steer', message: 'Focus on verification.' }]);
});

test('unknown agent addressing is a 400 and an agent that settled first is a 409, applied to nothing', async t => {
  const f = await fixture(t);
  assert.throws(() => f.steer('Any instruction.', 'op-ghost', 'agent-777'), status(400, 'Unknown agent instance.'));
  // The settle path (failBranch/settle) ends delivery; a settled agent is not steerable.
  f.workflow.failBranch('agent-002');
  assert.throws(() => f.steer('Any instruction.', 'op-late', 'agent-002'), status(409, 'Agent is no longer steerable.'));
  assert.equal(f.stored().steering, undefined, 'no steering entry was committed');
  assert.deepEqual(f.receipts().filter(row => row.method === 'steer'), [], 'no receipt was stored either');
});

test('a retry with the same operation identifier replays the receipt and applies nothing a second time', async t => {
  const f = await fixture(t);
  const first = f.steer('Turn left.', 'op-retry');
  const again = f.steer('Turn left.', 'op-retry');
  assert.deepEqual(again, first, 'the stored receipt is replayed verbatim');
  const run = f.stored();
  assert.equal(run.steering.length, 1, 'a replay never appends a second steering entry');
  assert.deepEqual(run.steering[0].targets, { 'agent-001': 'pending' });
  assert.equal(f.receipts().filter(row => row.id === 'op-retry').length, 1, 'the ledger holds one receipt for the identifier');
  // A workflow resumed from the checkpoint offers the instruction exactly once.
  const resumed = new AgentWorkflow(f.db, f.db.get(f.id).request, {}, undefined, f.db.workflow(f.workflow.state.runId));
  assert.equal(resumed.instructions('agent-001').length, 1);
});

test('reusing the identifier with different content or a different target is a conflict that applies nothing', async t => {
  const f = await fixture(t);
  f.steer('First instruction.', 'op-x');
  assert.throws(() => f.steer('Second instruction.', 'op-x'),
    e => e instanceof SubmissionError && e.status === 409, 'different content under one identifier conflicts');
  assert.throws(() => f.steer('First instruction.', 'op-x', 'agent-002'),
    e => e instanceof SubmissionError && e.status === 409, 'a different target under one identifier conflicts too');
  const run = f.stored();
  assert.equal(run.steering.length, 1, 'the rejected reuses committed nothing');
  assert.equal(run.steering[0].message, 'First instruction.');
  assert.deepEqual(run.steering[0].targets, { 'agent-001': 'pending' });
  // The original identity still resolves to the original receipt after a rejected reuse.
  assert.deepEqual(f.steer('First instruction.', 'op-x'), { requestId: f.id, operationId: 'op-x', kind: 'steer',
    steeringAccepted: true, agentInstanceId: 'agent-001' });
});

test('two distinct operation identifiers each deliver exactly once; nothing coalesces them', async t => {
  const f = await fixture(t);
  const first = f.steer('Verify the store rows.', 'op-a');
  const second = f.steer('Then commit the change.', 'op-b');
  assert.notDeepEqual(first, second);
  const run = f.stored();
  assert.deepEqual(run.steering.map(op => [op.operationId, op.message, op.targets]),
    [['op-a', 'Verify the store rows.', { 'agent-001': 'pending' }],
      ['op-b', 'Then commit the change.', { 'agent-001': 'pending' }]],
    'both instructions stay separately addressed to the same agent');
  assert.equal(f.workflow.instructions('agent-001').length, 2, 'the agent is offered both, not a collapsed one');
  // The model-boundary acknowledgement confirms one operation without touching the other.
  f.workflow.confirmSteering('agent-001', ['op-a']);
  assert.deepEqual(f.stored().steering.map(op => op.targets['agent-001']), ['delivered', 'pending']);
});

test('delivery is recorded delivered only at the model boundary, and an early settle records not-delivered', async t => {
  const f = await fixture(t);
  f.steer('Use the new finding.', 'op-live');
  assert.deepEqual(f.stored().steering[0].targets, { 'agent-001': 'pending' });
  // A worker acknowledgement that is not the model-boundary path confirms nothing.
  f.workflow.confirmSteering('agent-001', []);
  assert.equal(f.stored().steering[0].targets['agent-001'], 'pending');
  // The steeringContext acknowledgement (the instruction reached the model input) confirms it.
  f.workflow.confirmSteering('agent-001', ['op-live']);
  assert.equal(f.stored().steering[0].targets['agent-001'], 'delivered');
  // An agent that settles before a pending steer can reach it is recorded not-delivered.
  f.steer('Too late now.', 'op-settle');
  assert.equal(f.stored().steering[1].targets['agent-001'], 'pending');
  f.workflow.failBranch('agent-001');
  assert.deepEqual(f.stored().steering.map(op => op.targets['agent-001']), ['delivered', 'not-delivered']);
});

test('wrap-up keeps whole-tree targets and closes the door to further per-agent steers', async t => {
  const f = await fixture(t);
  f.steer('Keep going.', 'op-early', 'agent-002');
  const receipt = f.dispatcher.steerCommand(f.id, 'wrap-up', undefined, 'op-wrap');
  assert.deepEqual(receipt, { requestId: f.id, operationId: 'op-wrap', kind: 'wrap-up', steeringAccepted: true },
    'the wrap-up receipt keeps its whole-tree shape, with no agent instance');
  const run = f.stored();
  assert.deepEqual(run.steering[1].targets, { 'agent-001': 'pending', 'agent-002': 'not-delivered' },
    'wrap-up still targets the tree and skips the unstarted child');
  assert.equal(f.workflow.instance('agent-002').status, 'skipped');
  assert.throws(() => f.steer('Sneak one more in.', 'op-after'),
    status(409, 'Steering is no longer available for this request.'));
});

test('the steering limit of sixteen still holds per request', async t => {
  const f = await fixture(t);
  for (let index = 0; index < steeringLimit; index++) f.steer(`Note ${index}.`, `op-${index}`, 'agent-002');
  assert.equal(f.stored().steering.length, steeringLimit);
  assert.throws(() => f.steer('One too many.', 'op-overflow'),
    status(409, 'Steering is no longer available for this request.'));
});

test('a steer to an unknown request or an unsteerable request state is rejected', async t => {
  const f = await fixture(t);
  assert.throws(() => f.dispatcher.steerCommand('request-missing', 'steer', 'Anyone there?', 'op-missing', 'agent-001'),
    status(404, 'Unknown request.'));
  f.workflow.interrupt(); // The request stops being running.
  assert.throws(() => f.steer('Anyone left?', 'op-interrupted'), status(409, 'Request is not steerable.'));
});
// @relation(RF-SW-FLOOR-179, RF-SWT-FLOOR-153, scope=range_end, role=Test)