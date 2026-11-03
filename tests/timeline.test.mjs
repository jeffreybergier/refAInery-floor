import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, rm, appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadTimeline, nativeItem, timelinePage } from '../source/backend/timeline.ts';
import { timelineFixture } from './helpers/timeline-fixture.mjs';
import { jsonlFixture, assistant } from './helpers/jsonl.mjs';
import { createAppServer } from '../source/server.ts';

async function fixture(t, options) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-timeline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return timelineFixture(root, options);
}
const flat = data => data.groups.flatMap(group => group.items);
const blocks = data => flat(data).flatMap(item => item.blocks);
test('timeline preserves each native record, exact payload and causal order across parent returns and rollover', async t => {
  const { store, flow } = await fixture(t);
  const data = await loadTimeline(store, flow.state.runId), items = flat(data);
  assert.equal(data.schemaVersion, 2);
  assert.equal(data.legacy, false);
  assert.equal(data.agents.length, 7);
  assert.equal(data.agents.at(-2).depth, 5);
  assert.deepEqual(data.groups.filter(g => g.agentId).map(g => g.agentId), [
    'agent-001', 'agent-002', 'agent-003', 'agent-004', 'agent-005', 'agent-006',
    'agent-005', 'agent-004', 'agent-003', 'agent-002', 'agent-002', 'agent-001', 'agent-007', 'agent-001',
  ]);
  const root = data.groups.filter(g => g.agentId === 'agent-001');
  assert.deepEqual(root.map(g => g.resumed), [false, true, true]);
  assert.equal(new Set(root.map(g => g.sessionId)).size, 1);
  assert.equal(items.filter(i => i.kind === 'handoff').length, 6);
  assert.equal(items.filter(i => i.kind === 'return').length, 6);
  assert.equal(items.filter(i => i.kind === 'rollover').length, 1);
  assert(items.every((item, i) => !i || item.source.sequence >= items[i - 1].source.sequence));
  assert.equal(new Set(items.map(i => i.id)).size, items.length);
  const seen = new Set();
  const files = new Map();
  for (const item of items) {
    if (!files.has(item.source.path)) files.set(item.source.path,
      (await readFile(store.path(flow.prefix, item.source.path), 'utf8')).trimEnd().split('\n').map(JSON.parse));
    assert.deepEqual(item.payload, files.get(item.source.path)[item.source.line - 1], 'JSON payload is the complete source line');
    if (item.source.annotation) {
      assert.equal(item.source.path, 'workflow.jsonl');
      assert.equal(item.payload.type, 'checkpoint');
    } else {
      const key = `${item.source.path}:${item.source.line}`;
      assert(!seen.has(key), 'native source line appears exactly once'); seen.add(key);
      if (Array.isArray(item.payload.message?.content)) {
        assert.deepEqual(item.blocks.filter(block => block.contentIndex !== undefined && block.kind !== 'handoff').map(block => block.contentIndex),
          item.payload.message.content.map((_, index) => index));
      }
    }
  }
  assert.equal(seen.size, [...files.entries()].filter(([path]) => path.startsWith('sessions/')).reduce((count, [, lines]) => count + lines.length, 0));
  const kinds = new Set([...items.map(i => i.kind), ...blocks(data).map(b => b.kind)]);
  for (const kind of ['user', 'system', 'developer', 'agent', 'reasoning', 'tool-call', 'tool-result', 'nested-tool',
    'image', 'shell', 'extension', 'notice', 'unknown', 'usage', 'context', 'session', 'handoff', 'return', 'rollover', 'lifecycle']) assert(kinds.has(kind), kind);
  assert(items.some(i => i.source.activeBranch === false));
  assert(!JSON.stringify(blocks(data)).includes('DO NOT DISPLAY REDACTED FIXTURE TEXT'));
  assert(!JSON.stringify(blocks(data)).includes('encrypted-fixture-payload'));
  assert(JSON.stringify(items.map(i => i.payload)).includes('encrypted-fixture-payload'), 'raw JSON is not a filtered inspector');
  assert.equal(blocks(data).filter(b => b.image).length, 2);
  assert(blocks(data).filter(b => b.image).every(b => b.image.mimeType === 'image/png'));
  const callTargets = new Map(items.flatMap(item => item.blocks.map((block, index) => [`${item.id}-block-${index}`, { item, block }])));
  for (const result of items.filter(i => i.callId === 'session-local-call' && i.kind === 'tool-result')) {
    const call = callTargets.get(result.relatedItemId);
    assert.equal(call.item.sessionId, result.sessionId);
    assert.equal(call.item.agentId, result.agentId);
    assert.equal(call.block.relatedItemId, result.id);
  }
  const mixed = items.find(i => i.blocks.some(b => b.callId === 'fixture-command'));
  assert.equal(mixed.kind, 'agent');
  assert.deepEqual(mixed.blocks.map(b => b.kind), ['reasoning', 'text', 'reasoning', 'tool-call', 'text', 'tool-call']);
  for (const call of mixed.blocks.filter(b => b.callId)) {
    const result = items.find(i => i.id === call.relatedItemId);
    assert.equal(result.kind, 'tool-result');
    assert.notEqual(result.id, mixed.id);
    assert.equal(result.callId, call.callId);
  }
  assert.equal(items.find(i => i.blocks.some(b => b.text.startsWith('A reused call ID'))).relatedItemId, undefined);
  const pages = [];
  for (let offset = 0; offset !== null;) {
    const page = timelinePage(data, offset, 7); pages.push(...flat(page)); offset = page.nextOffset;
  }
  assert.deepEqual(pages, items, 'paging never splits a native record or drops blocks');
});
test('all Pi entry families and future values retain their full original JSON', () => {
  const timestamp = '2026-10-30T12:00:00.000Z';
  for (const type of ['model_change', 'thinking_level_change', 'usage', 'compaction', 'context_edit',
    'branch_summary', 'custom', 'custom_message', 'label', 'session_info', 'future_entry']) {
    const entry = { type, id: 'entry', parentId: null, timestamp, future: { keep: true },
      summary: 'Example', customType: 'example', content: 'Saved content', replacement: null };
    const result = nativeItem(entry);
    assert(result.blocks.length > 0, type);
    assert(result.blocks.every(block => typeof block.text === 'string'), type);
    assert.deepEqual(result.payload, entry);
  }
  for (const role of ['system', 'user', 'developer', 'assistant', 'toolResult', 'bashExecution', 'custom',
    'branchSummary', 'compactionSummary', 'future_role']) {
    const entry = { type: 'message', timestamp, message: { role, content: 'Example', summary: 'Example' } };
    const result = nativeItem(entry);
    assert(result.blocks.length > 0, role);
    assert.deepEqual(result.payload, entry);
  }
  const entry = { type: 'message', timestamp, message: assistant([
    { type: 'text', text: 'Before', textSignature: 'opaque' }, { type: 'thinking', thinking: 'Recorded thought' },
    { type: 'toolCall', id: 'one', name: 'read', arguments: {} }, { type: 'text', text: 'After' },
  ]) };
  const original = structuredClone(entry), result = nativeItem(entry);
  assert.equal(result.kind, 'agent');
  assert.deepEqual(result.blocks.map(b => b.kind), ['text', 'reasoning', 'tool-call', 'text']);
  assert.deepEqual(result.blocks.map(b => b.contentIndex), [0, 1, 2, 3]);
  assert.deepEqual(result.payload, original); assert.deepEqual(entry, original);
  assert.equal(nativeItem({ type: 'message', timestamp, message: assistant('plain') }).kind, 'agent');
  for (const name of ['__proto__', 'constructor', 'toString']) {
    assert.equal(nativeItem({ type: name, timestamp }).kind, 'unknown');
    assert.equal(nativeItem({ type: 'message', timestamp, message: { role: name, content: 'Opaque custom role' } }).kind, 'unknown');
  }
});
test('only durable native prefixes and committed journal entries are visible; corruption fails closed', async t => {
  const { store, flow } = await fixture(t);
  const before = await loadTimeline(store, flow.state.runId);
  const path = store.path(flow.prefix, flow.state.agents[0].sessions[0].sessionPath);
  const original = await readFile(path);
  await appendFile(path, '\n{"unpublished":"tail"');
  await appendFile(store.path(flow.prefix, 'workflow.jsonl'), '{"uncommitted":');
  const after = await loadTimeline(store, flow.state.runId);
  assert.equal(after.incomplete, true); assert.equal(after.revision, before.revision);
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
  assert.equal(data.legacy, true); assert.equal(data.agents[0].id, 'orchestrator');
  assert(blocks(data).some(block => block.text === 'Legacy reply'));
});
test('archived interrupted jobs keep errors inside their assistant record and unpaired calls inside content', async t => {
  const { store, flow } = await fixture(t, { interrupted: true });
  const data = await loadTimeline(store, flow.state.runId);
  assert.equal(data.archived, true); assert.equal(data.status, 'interrupted');
  assert(flat(data).some(i => i.kind === 'agent' && i.isError && i.blocks.some(b => b.kind === 'notice')));
  assert(blocks(data).some(b => b.callId === 'unfinished-call' && !b.relatedItemId));
});
test('full job snapshots include all records once, preserve provenance, and stay read-only', async t => {
  const { store, flow } = await fixture(t, { padding: 240 });
  const expected = await loadTimeline(store, flow.state.runId);
  assert(expected.totalItems > 200, 'the full endpoint is not a larger first page');
  let calls = 0;
  const server = createAppServer(undefined, store, 'test', { enabled: () => true, busy: () => false, submit: () => { calls++; } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = `${origin}/api/jobs/${flow.state.runId}/snapshot`;
  const response = await fetch(api);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const snapshot = await response.json();
  assert.deepEqual(snapshot, { ...expected, environment: 'test' });
  assert.equal(snapshot.nextOffset, undefined);
  assert.equal(flat(snapshot).length, snapshot.totalItems);
  assert.equal(new Set(flat(snapshot).map(item => item.id)).size, snapshot.totalItems);
  assert(snapshot.sessions.every(session => session.url.includes('?revision=')));
  const head = await fetch(api, { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  assert.equal((await fetch(api, { method: 'POST' })).status, 405);
  assert.equal((await fetch(api + `?revision=${snapshot.revision}`)).status, 200);
  assert.equal((await fetch(api + '?revision=stale')).status, 409);
  for (const query of ['?offset=0', '?limit=100', '?limit=all', '?unknown=1']) {
    assert.equal((await fetch(api + query)).status, 400, query);
  }
  for (const path of ['/api/jobs/run-../snapshot', `/api/jobs/${flow.state.runId}/snapshot/config`]) {
    assert.equal((await fetch(origin + path)).status, 404);
  }
  assert.equal((await fetch(`${origin}/api/jobs/run-missing/snapshot`)).status, 503);
  // An already returned snapshot remains a value; later calls validate storage anew.
  await flow.save();
  assert.equal((await fetch(api + `?revision=${snapshot.revision}`)).status, 409);
  assert.deepEqual(snapshot.groups, expected.groups);
  const path = store.path(flow.prefix, flow.state.agents[0].sessions[0].sessionPath);
  const changed = await readFile(path); changed[10] ^= 1;
  await writeFile(path, changed);
  assert.equal((await fetch(api)).status, 503, 'invalid history never becomes a partial snapshot');
  assert.equal(calls, 0);
});
test('job HTTP routes enforce bounded revision-pinned record pages and never execute work', async t => {
  const { store, flow } = await fixture(t);
  let calls = 0;
  const server = createAppServer(undefined, store, 'test', { enabled: () => true, busy: () => false, submit: () => { calls++; } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`, api = `${origin}/api/jobs/${flow.state.runId}`;
  const first = await (await fetch(api + '?limit=3')).json();
  assert.equal(flat(first).length, 3);
  assert.equal((await fetch(api + `?offset=3&limit=3&revision=${first.revision}`)).status, 200);
  for (const query of ['?offset=-1', '?offset=1', '?limit=201', '?limit=0', '?offset=NaN']) assert.equal((await fetch(api + query)).status, 400, query);
  assert.equal((await fetch(api + '?revision=stale')).status, 409);
  assert.equal((await fetch(api, { method: 'POST' })).status, 405);
  assert.equal((await fetch(api, { method: 'HEAD' })).status, 200);
  const page = await fetch(`${origin}/jobs/${flow.state.runId}`);
  assert.equal(page.status, 200); assert.match(await page.text(), /job\.js/);
  for (const path of ['/jobs/%2e%2e%2f', '/api/jobs/run-../config', '/assets/../config/frozen.json']) assert.equal((await fetch(origin + path)).status, 404);
  assert.equal(calls, 0);
});
