import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PiSessionIndex } from '../source/backend/pi-session-index.ts';
import { managedRunViews } from '../source/backend/session-rollup.ts';
import { jsonl, piSessionsFixture } from './helpers/pi-sessions.mjs';
import { delegationFixture, fixtureResponse } from './helpers/session-rollup.mjs';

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
