import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, rm, appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadTimeline, nativeItems, timelinePage } from '../source/backend/timeline.ts';
import { timelineFixture } from './helpers/timeline-fixture.mjs';
import { jsonlFixture, assistant } from './helpers/jsonl.mjs';
import { createAppServer } from '../source/server.ts';

async function fixture(t, options) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-timeline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return timelineFixture(root, options);
}
const flat = data => data.groups.flatMap(group => group.items);
test('timeline interleaves a serial tree by publication, including parent returns and rollover', async t => {
  const { store, flow } = await fixture(t);
  const data = await loadTimeline(store, flow.state.runId), items = flat(data);
  assert.equal(data.legacy, false);
  assert.equal(data.agents.length, 7);
  assert.equal(data.agents.at(-2).depth, 5);
  assert.deepEqual(data.groups.filter(g => g.agentId).map(g => g.agentId), [
    'agent-001', 'agent-002', 'agent-003', 'agent-004', 'agent-005', 'agent-006',
    'agent-005', 'agent-004', 'agent-003', 'agent-002', 'agent-002', 'agent-001', 'agent-007', 'agent-001',
  ]);
  const root = data.groups.filter(g => g.agentId === 'agent-001');
  assert.deepEqual(root.map(g => g.resumed), [false, true, true]);
  assert.equal(new Set(root.map(g => g.sessionId)).size, 1, 'one parent session split across child activity');
  assert.equal(items.filter(i => i.kind === 'handoff').length, 6);
  assert.equal(items.filter(i => i.kind === 'return').length, 6);
  assert.equal(items.filter(i => i.kind === 'rollover').length, 1);
  assert(items.every((item, i) => !i || item.source.sequence >= items[i - 1].source.sequence));
  assert.equal(new Set(items.map(i => i.id)).size, items.length);
  const kinds = new Set(items.map(i => i.kind));
  for (const kind of ['user', 'system', 'developer', 'agent', 'reasoning', 'tool-call', 'tool-result', 'nested-tool',
    'image', 'shell', 'extension', 'notice', 'unknown', 'usage', 'context', 'session', 'handoff', 'return', 'rollover', 'lifecycle']) {
    assert(kinds.has(kind), kind);
  }
  assert(items.some(i => i.source.activeBranch === false));
  assert(items.some(i => i.kind === 'context' && i.title.startsWith('Context edited')));
  assert(items.some(i => i.kind === 'user' && i.text.includes('<script>')));
  assert(!JSON.stringify(data).includes('DO NOT DISPLAY REDACTED FIXTURE TEXT'));
  assert(!JSON.stringify(data).includes('encrypted-fixture-payload'));
  assert(!JSON.stringify(data).includes('opaque-fixture-signature'));
  assert.equal(items.filter(i => i.image).length, 2);
  assert(items.filter(i => i.image).every(i => i.image.mimeType === 'image/png'));
  for (const result of items.filter(i => i.callId === 'session-local-call' && i.kind === 'tool-result')) {
    const call = items.find(i => i.id === result.relatedItemId);
    assert.equal(call.sessionId, result.sessionId);
    assert.equal(call.agentId, result.agentId);
    assert.equal(call.relatedItemId, result.id);
  }
  assert.equal(items.find(i => i.text.startsWith('A reused call ID')).relatedItemId, undefined);
  const pages = [];
  for (let offset = 0; offset !== null;) {
    const page = timelinePage(data, offset, 7);
    pages.push(...flat(page)); offset = page.nextOffset;
  }
  assert.deepEqual(pages, items, 'paging neither loses nor duplicates split groups');
});
test('all Pi entry families and future values have explicit inspectable representations', () => {
  const timestamp = '2026-10-30T12:00:00.000Z';
  for (const type of ['model_change', 'thinking_level_change', 'usage', 'compaction', 'context_edit',
    'branch_summary', 'custom', 'custom_message', 'label', 'session_info', 'future_entry']) {
    const result = nativeItems({ type, id: 'entry', parentId: null, timestamp,
      summary: 'Example', customType: 'example', content: 'Saved content', replacement: null });
    assert(result.length > 0, type);
    assert(result.every(item => typeof item.text === 'string'), type);
  }
  for (const role of ['system', 'user', 'developer', 'assistant', 'toolResult', 'bashExecution', 'custom',
    'branchSummary', 'compactionSummary', 'future_role']) {
    const result = nativeItems({ type: 'message', timestamp, message: { role, content: 'Example', summary: 'Example' } });
    assert(result.length > 0, role);
  }
  const result = nativeItems({ type: 'message', timestamp, message: assistant([
    { type: 'text', text: 'Before' }, { type: 'thinking', thinking: 'Recorded thought' },
    { type: 'toolCall', id: 'one', name: 'read', arguments: {} }, { type: 'text', text: 'After' },
  ]) });
  assert.deepEqual(result.map(i => i.kind), ['agent', 'reasoning', 'tool-call', 'agent']);
  assert.equal(nativeItems({ type: 'message', timestamp, message: assistant('plain') }).some(i => i.kind === 'developer'), false);
});
test('only durable native prefixes and committed journal entries are visible; corruption fails closed', async t => {
  const { store, flow } = await fixture(t);
  const before = await loadTimeline(store, flow.state.runId);
  const path = store.path(flow.prefix, flow.state.agents[0].sessions[0].sessionPath);
  const original = await readFile(path);
  await appendFile(path, '\n{"unpublished":"tail"');
  await appendFile(store.path(flow.prefix, 'workflow.jsonl'), '{"uncommitted":');
  const after = await loadTimeline(store, flow.state.runId);
  assert.equal(after.incomplete, true);
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.groups, before.groups);
  const changed = Buffer.from(original); changed[10] = changed[10] === 65 ? 66 : 65;
  await writeFile(path, changed);
  await assert.rejects(loadTimeline(store, flow.state.runId), /Changed published session|Invalid/);
});
test('legacy native sessions remain readable without inventing a v3 tree', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-legacy-timeline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await jsonlFixture(root);
  fixture.manager.appendMessage(assistant('Legacy reply')); await fixture.publish();
  const data = await loadTimeline(fixture.store, fixture.flow.state.runId);
  assert.equal(data.legacy, true);
  assert.equal(data.agents[0].id, 'orchestrator');
  assert(flat(data).some(item => item.text === 'Legacy reply'));
});
test('archived interrupted jobs show partial responses and unpaired tool calls', async t => {
  const { store, flow } = await fixture(t, { interrupted: true });
  const data = await loadTimeline(store, flow.state.runId);
  assert.equal(data.archived, true);
  assert.equal(data.status, 'interrupted');
  assert(flat(data).some(i => i.kind === 'notice' && i.isError));
  assert(flat(data).some(i => i.callId === 'unfinished-call' && !i.relatedItemId));
});
test('job HTTP routes enforce bounded revision-pinned pages and never execute work', async t => {
  const { store, flow } = await fixture(t);
  let calls = 0;
  const server = createAppServer(undefined, store, 'test', { enabled: () => true, busy: () => false, submit: () => { calls++; } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = `${origin}/api/jobs/${flow.state.runId}`;
  const first = await (await fetch(api + '?limit=3')).json();
  assert.equal(flat(first).length, 3);
  assert.equal((await fetch(api + `?offset=3&limit=3&revision=${first.revision}`)).status, 200);
  for (const query of ['?offset=-1', '?offset=1', '?limit=201', '?limit=0', '?offset=NaN']) {
    assert.equal((await fetch(api + query)).status, 400, query);
  }
  assert.equal((await fetch(api + '?revision=stale')).status, 409);
  assert.equal((await fetch(api, { method: 'POST' })).status, 405);
  assert.equal((await fetch(api, { method: 'HEAD' })).status, 200);
  const page = await fetch(`${origin}/jobs/${flow.state.runId}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /job\.js/);
  for (const path of ['/jobs/%2e%2e%2f', '/api/jobs/run-../config', '/assets/../config/frozen.json']) {
    assert.equal((await fetch(origin + path)).status, 404);
  }
  assert.equal(calls, 0);
});
