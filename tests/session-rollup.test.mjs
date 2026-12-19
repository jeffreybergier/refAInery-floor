import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PiSessionIndex } from '../source/backend/pi-session-index.ts';
import { managedRunViews, rollupRevision, workflowTree } from '../source/backend/session-rollup.ts';
import { jsonl, piSessionsFixture } from './helpers/pi-sessions.mjs';
import { delegationFixture, fixtureResponse } from './helpers/session-rollup.mjs';

const agent = (id, sessionId, parentId, extra = {}) => ({ id, sessionId, parentId, agent: 'worker',
  title: `Task ${id}`, status: 'running', ...extra });
const markerOf = (agentId, sessionId, runId = 'run-a', requestId = 'request-a') => ({ v: 1, sessionId, runId, agentId, requestId });
const transcript = (key, agentId, sessionId, revision = `${key}-rev`) => ({ key, revision, managed: markerOf(agentId, sessionId) });
const checkpoint = (over = {}) => ({
  runId: 'run-a', requestId: 'request-a', objective: 'Investigate', status: 'running',
  agents: [agent('agent-001', 'root-s', null, { agent: 'root', status: 'waiting' }),
    agent('agent-002', 'child-s', 'agent-001'), agent('agent-003', 'leaf-s', 'agent-002'),
    agent('agent-004', null, 'agent-001', { status: 'ready' })],
  receipts: {
    'root-s:spawn-2': { action: 'spawn_agent', result: { agentID: 'agent-002' } },
    'child-s:spawn-3': { action: 'spawn_agent', result: { agentID: 'agent-003' } },
    'root-s:spawn-4': { action: 'spawn_agent', result: { agentID: 'agent-004' } },
  }, ...over,
});

const filters = { tier: 2, order: 'asc', errors: false, usage: false };

test('managed rollup counts saved subtrees once and anchors inline sessions to the selected branch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'floor-rollup-'));
  const files = await piSessionsFixture(dir);
  const f = await delegationFixture(files.directory);
  const index = new PiSessionIndex(files.sessions, files.cache, id => id === f.workflow.runId ? f.workflow : undefined);
  t.after(async () => { await index.close(); await rm(dir, { recursive: true, force: true }); });
  const keys = Object.fromEntries((await index.list()).map(session => [session.sessionId, session.key]));
  const root = keys['rollup-root'], child = keys['rollup-child'], leaf = keys['rollup-grandchild'];
  const before = await readFile(f.childPath, 'utf8');
  const detail = await index.detail(root, null, 0, filters);
  assert.deepEqual(detail.delegations.map(({ id, transcript }) => [id, transcript.key]), [['agent-002', child]]);
  assert.deepEqual(detail.entries.filter(card => card.delegationId).map(card => [card.kind, card.delegationId]), [['spawn', 'agent-002']]);
  assert.doesNotMatch(JSON.stringify(detail), /Only on the other branch|Child reply 0/);
  const alternate = await index.detail(root, detail.tips.find(tip => tip.line !== detail.latest).line, 0, filters);
  assert.equal(alternate.delegations[0].id, 'agent-004');
  assert.equal(alternate.delegations[0].transcript, null);
  assert.equal(alternate.statisticsRevision, detail.statisticsRevision);

  const stats = await index.statistics(root);
  assert.equal(stats.revision, detail.statisticsRevision);
  assert.equal(stats.usage.metrics.totalTokens.value, 30);
  const tree = stats.rollup;
  assert.deepEqual(tree.usage.metrics.totalTokens, { value: 87, recorded: 55 });
  assert.equal(tree.usage.records, 58); // three tool-call responses did not record usage
  assert.ok(Math.abs(tree.usage.metrics.cost.value - 0.087) < 1e-12);
  assert.equal(tree.spanMs, 12_000); // overlapping sessions do not add elapsed time
  assert.equal(tree.toolCalls, 3);
  assert.equal(tree.activity.buckets.reduce((sum, bucket) => sum + bucket.responses, 0), tree.assistantResponses);
  assert.equal(tree.activity.buckets.reduce((sum, bucket) => sum + bucket.toolCalls, 0), tree.toolCalls);
  assert.equal(stats.activity.buckets[0].subagentSpawns, 2); // includes the alternate branch, not only the visible branch
  assert.equal(tree.activity.buckets[0].subagentSpawns, 3);
  assert.equal(tree.activity.buckets[9].subagentReturns, 1);
  const startMs = Date.parse('2026-11-29T16:03:00Z');
  assert.deepEqual(stats.activity.delegations, [
    { title: 'Only on the other branch', startMs, endMs: null },
    { title: 'Inspect the index', startMs, endMs: startMs + 9000 },
  ]);
  assert.deepEqual(tree.activity.delegations.slice(2), [{ title: 'Check a fixture', startMs, endMs: null }]);
  assert.deepEqual(tree.agents.map(agent => [agent.depth, agent.key]), [[0, root], [1, null], [1, child], [2, leaf]]);
  assert.equal(tree.missing, 0);
  assert.equal((await index.statistics(child)).rollup.usage.metrics.totalTokens.value, 57);
  assert.equal((await index.statistics(leaf)).rollup, undefined);
  assert.equal((await index.statistics(keys.desktop)).rollup, undefined);
  assert.equal((await index.statistics(keys.managed)).rollup, undefined);
  assert.equal(await readFile(f.childPath, 'utf8'), before);

  await appendFile(f.childPath, jsonl(fixtureResponse('late', 'reply-51', 'Child persisted more work', 8, 14)));
  const delta = await index.detail(root, null, 0, filters, detail.cursor);
  assert.equal(delta.reset, false);
  assert.deepEqual(delta.entries, []);
  assert.notEqual(delta.statisticsRevision, stats.revision);
  assert.notEqual(delta.delegations[0].transcript.revision, detail.delegations[0].transcript.revision);
  assert.equal((await index.statistics(root)).rollup.usage.metrics.totalTokens.value, 95);
  await rm(f.grandchildPath);
  const missing = (await index.statistics(root)).rollup;
  assert.equal(missing.usage.metrics.totalTokens.value, 90);
  assert.equal(missing.missing, 1);
  assert.equal(missing.agents.find(agent => agent.id === 'agent-003').key, null);
});

// @relation(RF-SWT-FLOOR-069, scope=range_start, role=Test)
test('run views nest spawned sessions under the orchestrator and survive a missing checkpoint', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'floor-run-views-'));
  const files = await piSessionsFixture(dir);
  const f = await delegationFixture(files.directory);
  const index = new PiSessionIndex(files.sessions, files.cache, id => id === f.workflow.runId ? f.workflow : undefined);
  t.after(async () => { await index.close(); await rm(dir, { recursive: true, force: true }); });
  const sessions = await index.list();
  const key = sessionId => sessions.find(session => session.sessionId === sessionId).key;
  const views = managedRunViews(sessions, id => id === f.workflow.runId ? f.workflow : undefined);
  const rootKey = key('rollup-root');
  assert.deepEqual(views.get(rootKey), { parentKey: null, isRoot: true, depth: 0, status: 'waiting', kind: 'root',
    run: { objective: 'Investigate the session index and report findings', agent: 'root', spawned: 3, done: 0, failed: 0, blocked: 0, interrupted: 0, active: 3 } });
  assert.deepEqual(views.get(key('rollup-child')), { parentKey: rootKey, isRoot: false, depth: 1, status: 'running',
    kind: 'worker', title: 'Inspect the index' });
  assert.deepEqual(views.get(key('rollup-grandchild')), { parentKey: key('rollup-child'), isRoot: false, depth: 2,
    status: 'running', kind: 'helper', title: 'Check a fixture' });
  assert.ok(!views.has(sessions.find(session => !session.managed).key));

  const offline = managedRunViews(sessions, () => undefined);
  assert.equal(offline.get(rootKey).isRoot, true);
  assert.equal(offline.get(rootKey).status, undefined);
  for (const orphan of ['rollup-child', 'rollup-grandchild']) {
    assert.equal(offline.get(key(orphan)).parentKey, rootKey);
    assert.equal(offline.get(key(orphan)).depth, 1);
  }
});
// @relation(RF-SWT-FLOOR-069, scope=range_end)

// @relation(RF-SWT-FLOOR-069, scope=line, role=Test)
test('run progress excludes interrupted and timed-out results from active work', () => {
  const root = transcript('root', 'agent-001', 'root-s');
  const run = checkpoint({ agents: [
    agent('agent-001', 'root-s', null),
    agent('agent-002', 'child-s', 'agent-001', { status: 'completed', result: { status: 'interrupted', report: 'Worker exited' } }),
    agent('agent-003', 'late-s', 'agent-001', { status: 'completed', result: { status: 'timed_out', report: 'Budget expired' } }),
    agent('agent-004', 'failed-s', 'agent-001', { status: 'completed', result: { status: 'failed', report: 'Could not finish' } }),
    agent('agent-005', 'active-s', 'agent-001'),
  ] });
  assert.deepEqual(managedRunViews([root], () => run).get(root.key).run, {
    objective: 'Investigate', agent: 'worker', spawned: 4, done: 0, failed: 1, blocked: 0, interrupted: 2, active: 1,
  });
});

// @relation(RF-SWT-FLOOR-075, scope=range_start, role=Test)
test('the delegation tree binds saved transcripts only when the native marker matches the checkpoint', () => {
  const rows = [transcript('key-root', 'agent-001', 'root-s'), transcript('key-child', 'agent-002', 'child-s'),
    transcript('key-leaf', 'agent-003', 'leaf-s')];
  const tree = workflowTree(checkpoint(), rows);
  const shape = ({ id, parentId, callId, depth, agent, title, status, transcript: saved, sessionId }) =>
    [id, parentId, callId, depth, agent, title, status, saved && [saved.key, saved.revision], sessionId];
  const root = tree(markerOf('agent-001', 'root-s'));
  assert.equal(root.rootStatus, 'waiting');
  assert.deepEqual(root.delegations.map(shape), [
    ['agent-002', 'agent-001', 'spawn-2', 1, 'worker', 'Task agent-002', 'running', ['key-child', 'key-child-rev'], 'child-s'],
    ['agent-003', 'agent-002', 'spawn-3', 2, 'worker', 'Task agent-003', 'running', ['key-leaf', 'key-leaf-rev'], 'leaf-s'],
    ['agent-004', 'agent-001', 'spawn-4', 1, 'worker', 'Task agent-004', 'ready', null, null],
  ]);
  // A spawned agent roots its own subtree, one level below in the same run.
  assert.deepEqual(tree(markerOf('agent-002', 'child-s')).delegations.map(shape),
    [['agent-003', 'agent-002', 'spawn-3', 1, 'worker', 'Task agent-003', 'running', ['key-leaf', 'key-leaf-rev'], 'leaf-s']]);
  // A leaf agent, an unknown agent or a marker naming another run or session has no tree.
  assert.equal(tree(markerOf('agent-003', 'leaf-s')), undefined);
  assert.equal(tree(null), undefined);
  assert.equal(tree(markerOf('agent-999', 'root-s')), undefined);
  assert.equal(tree({ ...markerOf('agent-001', 'root-s'), runId: 'run-b' }), undefined);
  assert.equal(tree({ ...markerOf('agent-001', 'root-s'), requestId: 'request-b' }), undefined);
  assert.equal(tree(markerOf('agent-001', 'other-s')), undefined);

  // A transcript whose marker names another run is not bound, so the agent shows no saved transcript.
  const foreign = [{ ...transcript('key-child', 'agent-002', 'child-s'), managed: markerOf('agent-002', 'child-s', 'run-b') },
    ...rows.slice(0, 1), ...rows.slice(2)];
  assert.equal(workflowTree(checkpoint(), foreign)(markerOf('agent-001', 'root-s')).delegations[0].transcript, null);
  // Two saved copies of the same agent are ambiguous rather than a second agent.
  const doubled = [...rows, transcript('key-child-copy', 'agent-002', 'child-s')];
  assert.equal(workflowTree(checkpoint(), doubled)(markerOf('agent-001', 'root-s')).delegations[0].transcript, null);
  // A spawn receipt is owned by the parent session recorded in its key.
  const hijacked = checkpoint({ receipts: { 'other-s:spawn-2': { action: 'spawn_agent', result: { agentID: 'agent-002' } },
    ...checkpoint().receipts } });
  assert.deepEqual(workflowTree(hijacked, rows)(markerOf('agent-001', 'root-s')).delegations.map(d => d.id),
    ['agent-002', 'agent-003', 'agent-004']);
  // Receipts that name only unknown children leave the root with no tree at all.
  const unknown = checkpoint({ receipts: { 'root-s:spawn-x': { action: 'spawn_agent', result: { agentID: 'agent-999' } } } });
  assert.equal(workflowTree(unknown, rows)(markerOf('agent-001', 'root-s')), undefined);
  // A receipt for a different action never creates a child link.
  const other = checkpoint({ receipts: { 'root-s:spawn-2': { action: 'update_goal', result: { agentID: 'agent-002' } } } });
  assert.equal(workflowTree(other, rows)(markerOf('agent-001', 'root-s')), undefined);
  // A cycle in the recorded parentage terminates, and an interrupted run shows interrupted for unfinished agents.
  const cyclic = checkpoint({ receipts: { ...checkpoint().receipts, 'child-s:spawn-1': { action: 'spawn_agent', result: { agentID: 'agent-001' } } } });
  assert.deepEqual(workflowTree(cyclic, rows)(markerOf('agent-001', 'root-s')).delegations.map(d => d.id),
    ['agent-002', 'agent-003', 'agent-004']);
  const stopped = workflowTree(checkpoint({ status: 'interrupted' }), rows)(markerOf('agent-001', 'root-s'));
  assert.deepEqual(stopped.delegations.map(d => d.status), ['interrupted', 'interrupted', 'interrupted']);
  // A recorded result outcome is reported instead of the pre-result status.
  const settled = checkpoint();
  settled.agents[1].result = { status: 'failed', report: 'No path forward' };
  assert.equal(workflowTree(settled, rows)(markerOf('agent-001', 'root-s')).delegations[0].status, 'failed');
});
// @relation(RF-SWT-FLOOR-075, scope=range_end)

// @relation(RF-SWT-FLOOR-076, scope=range_start, role=Test)
test('the rollup revision changes with run membership, transcript revision, status and order', () => {
  const delegation = (id, key, revision, status = 'running') => ({ id, parentId: 'agent-001', callId: `spawn-${id}`,
    agent: 'worker', title: `Task ${id}`, status, depth: 1, transcript: { key, revision }, sessionId: `${id}-s` });
  const first = [delegation('agent-002', 'key-a', 'rev-1'), delegation('agent-003', 'key-b', 'rev-2')];
  assert.equal(rollupRevision(first), rollupRevision([...first]));
  assert.notEqual(rollupRevision(first), rollupRevision(first.slice(0, 1)));
  assert.notEqual(rollupRevision(first), rollupRevision([first[1], first[0]]));
  assert.notEqual(rollupRevision(first), rollupRevision([delegation('agent-002', 'key-a', 'rev-9'), first[1]]));
  assert.notEqual(rollupRevision(first), rollupRevision([delegation('agent-002', 'key-a', 'rev-1', 'complete'), first[1]]));
  assert.notEqual(rollupRevision(first), rollupRevision(first, 'complete'));
  assert.equal(rollupRevision(first), rollupRevision(first, undefined));
  // A missing transcript keeps a distinct entry, so its arrival or loss changes the revision.
  const missing = { ...delegation('agent-002', 'key-a', 'rev-1'), transcript: null };
  assert.notEqual(rollupRevision([missing, first[1]]), rollupRevision(first));
  assert.match(rollupRevision([]), /^[A-Za-z0-9_-]{43}$/);
});
// @relation(RF-SWT-FLOOR-076, scope=range_end)
