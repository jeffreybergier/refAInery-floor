// Child outcome matrix for workflow settlement (source/backend/agent-workflow.ts),
// completing the coverage of tests/admission-and-settlement.test.mjs, which pins
// the root outcome mapping and one completed child. This suite runs the same
// obligation for every allowed child outcome — complete, failed and blocked —
// against a real coordinator database in temporary state: a child reporting
// any outcome retires as a completed instance carrying that outcome and its
// report verbatim, reactivates its waiting parent through the delivery queue,
// and never finalizes the request itself. No provider, Pi process, credential
// or running service is involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { CoordinatorState } from '../source/backend/coordinator-state.ts';
import { writeGuidance } from './helpers/guidance.mjs';

const json = (path, value) => writeFile(path, JSON.stringify(value));
const yaml = (path, value) => writeFile(path, stringify(value));

// Same frozen catalog shape as tests/admission-and-settlement.test.mjs.
async function workflowFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-outcome-matrix-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config'), storage = join(root, 'storage');
  await mkdir(join(config, 'agents'), { recursive: true }); await mkdir(storage);
  await writeGuidance(config);
  await json(join(config, 'agents.json'), { schemaVersion: 3, rootAgent: 'coordinator', agents: ['coordinator', 'implementer', 'tester'] });
  for (const [id, allowedAgents] of [['coordinator', ['implementer', 'tester']], ['implementer', ['tester', 'implementer']], ['tester', []]]) {
    await yaml(join(config, `agents/${id}.yaml`), { schemaVersion: 3, id, name: id, extends: 'builtin:agent',
      instructions: `Specialized ${id} instructions.`, allowedAgents,
      availableTools: ['get_goal', 'update_goal', 'read', 'write', 'edit', 'bash',
        ...(allowedAgents.length ? ['spawn_agent'] : [])],
    });
  }
  const configuration = await loadAgentConfiguration(config);
  const state = join(root, 'state');
  const db = await CoordinatorState.open(state);
  t.after(() => db.close());
  const start = (prompt, rootAgent = 'coordinator') => {
    const { request } = db.submit({ prompt, rootAgent, source: 'test' });
    db.claim(request.id);
    return { request, flow: new AgentWorkflow(db, request, configuration) };
  };
  return { db, start };
}

/** Spawn one implementer child of a root and settle the round so the parent
 * waits. Returns the flow, request and child instance id. */
async function spawnChild(t, fixture) {
  const { request, flow } = fixture.start('Delegating root');
  flow.startSession('agent-001', 'session-root');
  const spawned = await flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent',
    { kind: 'implementer', title: 'Child task', goal: 'Do the child work' });
  flow.settle('agent-001', [{ role: 'toolResult', toolCallId: 'spawn', toolName: 'spawn_agent', details: spawned }]);
  return { request, flow, child: 'agent-002' };
}

// @relation(RF-SWT-FLOOR-178, scope=range_start, role=Test)
test('every child outcome retires the child with its verbatim report, reactivates the parent, and never finalizes the request', async t => {
  const fixture = await workflowFixture(t);
  const outcomes = [
    ['complete', ' Exact  雪 report \n keep '],
    ['failed', 'Child could not finish 雪 '],
    ['blocked', 'Child needs the user\n\t indented detail '],
  ];
  for (const [outcome, report] of outcomes) {
    const { request, flow, child } = await spawnChild(t, fixture);
    flow.startSession(child, `session-${outcome}`);
    const finished = await flow.action(child, `session-${outcome}`, 'child-fin', 'update_goal', { status: outcome, report });
    assert.equal(finished.report, report, `the accepted ${outcome} result keeps the report verbatim`);

    // The child settles from its own durable tool result and retires carrying
    // the outcome, not a normalized one.
    assert.deepEqual(flow.settle(child, [{ role: 'toolResult', toolCallId: 'child-fin', toolName: 'update_goal', details: finished }]), []);
    assert.equal(flow.instance(child).status, 'completed', `a ${outcome} child retires as a settled instance`);
    assert.deepEqual(flow.instance(child).result, { status: outcome, report },
      `the child instance carries the ${outcome} outcome with its verbatim report`);

    // The waiting parent is reactivated with the child's report unchanged.
    const delivered = flow.deliverReady('agent-001');
    assert.deepEqual(delivered, [flow.childResult(child)], `a ${outcome} child still wakes its parent`);
    assert.equal(delivered[0].status, outcome, `the parent receives the ${outcome} outcome`);
    assert.equal(delivered[0].report, report, 'the parent receives the report verbatim');
    assert.equal(flow.instance('agent-001').status, 'running', 'the parent is reactivated to run');
    assert.equal(flow.deliverReady('agent-001'), null, 'a delivered report is never delivered twice');

    // A child outcome never finalizes the request, whatever it reports.
    assert.equal(flow.state.status, 'running', `a ${outcome} child never finalizes the request`);
    assert.equal(fixture.db.get(request.id).status, 'running',
      `the coordinator request row stays running after a ${outcome} child`);
  }
});

test('reports that settle while the parent is away coalesce into one wake-up in spawn order, verbatim', async t => {
  const fixture = await workflowFixture(t);
  const { request, flow } = fixture.start('Delegating root');
  flow.startSession('agent-001', 'session-root');
  const first = await flow.action('agent-001', 'session-root', 'spawn-1', 'spawn_agent',
    { kind: 'implementer', title: 'First child', goal: 'First assignment' });
  const second = await flow.action('agent-001', 'session-root', 'spawn-2', 'spawn_agent',
    { kind: 'implementer', title: 'Second child', goal: 'Second assignment' });
  flow.settle('agent-001', [
    { role: 'toolResult', toolCallId: 'spawn-1', toolName: 'spawn_agent', details: first },
    { role: 'toolResult', toolCallId: 'spawn-2', toolName: 'spawn_agent', details: second },
  ]);
  // Both children settle before the parent is woken: the delivery queue holds
  // the reports instead of waking the parent per child.
  flow.startSession('agent-003', 'session-second');
  const completed = await flow.action('agent-003', 'session-second', 'fin-2', 'update_goal', { status: 'complete', report: '  Second child 雪 done ' });
  flow.settle('agent-003', [{ role: 'toolResult', toolCallId: 'fin-2', toolName: 'update_goal', details: completed }]);
  flow.startSession('agent-002', 'session-first');
  const failed = await flow.action('agent-002', 'session-first', 'fin-1', 'update_goal', { status: 'failed', report: 'First child failed ' });
  flow.settle('agent-002', [{ role: 'toolResult', toolCallId: 'fin-1', toolName: 'update_goal', details: failed }]);

  // One coalesced wake-up carries both outcomes, in spawn order, verbatim —
  // not in settlement order.
  const delivered = flow.deliverReady('agent-001');
  assert.deepEqual(delivered.map(result => [result.agentInstanceId, result.status, result.report]), [
    ['agent-002', 'failed', 'First child failed '],
    ['agent-003', 'complete', '  Second child 雪 done '],
  ], 'mixed child outcomes coalesce into one wake-up in spawn order');
  assert.equal(flow.deliverReady('agent-001'), null);
  assert.equal(flow.state.status, 'running');
  assert.equal(fixture.db.get(request.id).status, 'running');
});
// @relation(RF-SWT-FLOOR-178, scope=range_end)