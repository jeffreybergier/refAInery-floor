import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, readFile, writeFile, appendFile, stat, utimes, symlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TimelineIndex, parseTimelineQuery } from '../source/backend/timeline-index.ts';
import { TimelineReader } from '../source/backend/timeline-reader.ts';
import { loadTimeline } from '../source/backend/timeline.ts';
import { digest } from '../source/backend/journal.ts';
import { timelineFixture } from './helpers/timeline-fixture.mjs';
import { assistant } from './helpers/jsonl.mjs';
import { currentJsonlFixture } from './helpers/current-run.mjs';
import { createAppServer } from '../source/server.ts';

const query = (values = {}) => ({ level: 4, q: '', order: 'asc', limit: 100, ...values });
const flat = data => data.groups.flatMap(group => group.items);
async function setup(t, options = {}, minimal = false) {
  const directory = await mkdtemp(join(tmpdir(), 'refainery-index-test-'));
  const source = join(directory, 'source'), cache = join(directory, 'cache');
  await mkdir(source);
  const fixture = await (minimal ? currentJsonlFixture(source) : timelineFixture(source, options));
  let index = await TimelineIndex.open(fixture.store, cache);
  t.after(async () => { index.close(); await rm(directory, { recursive: true, force: true }); });
  return { ...fixture, directory, cache, get index() { return index; }, async reopen() {
    index.close(); index = await TimelineIndex.open(fixture.store, cache); return index;
  } };
}
async function collect(index, run, values = {}) {
  const items = []; let cursor;
  do {
    const page = await index.page(run, query({ ...values, ...(cursor ? { cursor } : {}) }));
    items.push(...flat(page)); cursor = page.nextCursor;
  } while (cursor);
  return items;
}

test('indexed pages preserve canonical identities, ordering, group navigation, scoped tools and exact raw provenance', async t => {
  const f = await setup(t, { padding: 210 });
  const run = f.flow.state.runId, expected = await loadTimeline(f.store, run);
  const first = await f.index.page(run, query({ limit: 7 }));
  assert.equal(first.schemaVersion, 3); assert.equal(first.totalItems, expected.totalItems);
  assert.deepEqual(await f.index.probe(run, first.revision), { changed: false }, 'multi-session probes use canonical file ordering');
  assert.equal(flat(first).length, 7); assert(first.nextCursor); assert.equal(first.previousCursor, null);
  const actual = await collect(f.index, run, { limit: 37 });
  assert.deepEqual(actual.map(item => item.id), flat(expected).map(item => item.id));
  assert.equal(new Set(actual.map(item => item.key)).size, actual.length);
  assert.deepEqual(first.outline, expected.groups.map(({ items, ...group }) => group));
  assert(actual.every(item => !Object.hasOwn(item, 'payload')));
  assert(first.agents.every(agent => !Object.hasOwn(agent, 'instructions')));
  assert(!JSON.stringify(actual).includes('opaque-fixture-signature'));
  assert(!JSON.stringify(actual).includes('encrypted-fixture-payload'));
  assert(!JSON.stringify(actual).includes('iVBORw0KGgo'));
  for (const item of flat(expected).filter(item => item.kind === 'tool-result')) {
    assert.equal(actual.find(record => record.id === item.id).relatedItemId, item.relatedItemId);
  }
  const mixed = flat(expected).find(item => item.blocks.some(b => b.callId === 'fixture-read'));
  const detail = await f.index.detail(run, mixed.id, first.revision);
  assert.deepEqual(detail.payload, mixed.payload);
  assert.deepEqual(detail.blocks.map(b => b.contentIndex), mixed.blocks.map(b => b.contentIndex));
  assert.equal(detail.blocks[3].relatedItemId, mixed.blocks[3].relatedItemId);
  const source = (await readFile(f.store.path(f.flow.prefix, mixed.source.path))).toString().split('\n')[mixed.source.line - 1] + '\n';
  assert.equal(Buffer.from((await f.index.detail(run, mixed.id, first.revision, true)).raw).toString(), source);
  assert.equal((await f.index.detail(run, first.agents[0].id, first.revision)).text, expected.agents[0].instructions);
  assert.equal((await f.index.detail(run, 'request', first.revision)).text, expected.request.prompt);
  assert.throws(() => f.index.reader.prepare('DELETE FROM runs').run(), /readonly|read-only/);
  assert.equal(f.index.metrics.builds, 1);
});

test('cursor pages are reversible, revision/filter pinned, and deep links seek without loading intervening records', async t => {
  const f = await setup(t, { padding: 215 }); const run = f.flow.state.runId;
  const first = await f.index.page(run, query({ limit: 8 }));
  const second = await f.index.page(run, query({ limit: 8, cursor: first.nextCursor }));
  const back = await f.index.page(run, query({ limit: 8, cursor: second.previousCursor }));
  assert.deepEqual(flat(back), flat(first));
  const forward = await collect(f.index, run, { limit: 49 });
  const reverse = await collect(f.index, run, { limit: 53, order: 'desc' });
  assert.deepEqual(reverse.map(i => i.id), forward.map(i => i.id).reverse());
  const anchor = await f.index.page(run, query({ limit: 5, anchor: forward[240].id }));
  assert.equal(flat(anchor)[0].id, forward[240].id); assert.equal(flat(anchor).length, 5);
  const group = await f.index.page(run, query({ limit: 5, anchor: first.outline.at(-2).id }));
  assert.equal(group.groups[0].id, first.outline.at(-2).id);
  for (const values of [{ level: 2 }, { q: 'test' }, { order: 'desc' }, { limit: 9 }, { toolErrors: 0 }]) {
    await assert.rejects(f.index.page(run, query({ limit: 8, ...values, cursor: first.nextCursor })), { status: 400 });
  }
  await f.flow.save();
  await assert.rejects(f.index.page(run, query({ limit: 8, cursor: first.nextCursor })), { status: 409 });
  await assert.rejects(f.index.detail(run, 'item-1', first.revision), { status: 409 });
});

test('tiers are cumulative, mixed messages retain source block indexes, and the default override keeps errors visible', async t => {
  const f = await setup(t); const run = f.flow.state.runId;
  const levels = [];
  for (let level = 1; level <= 4; level++) levels.push(await collect(f.index, run, { level }));
  for (let n = 0; n < 3; n++) assert(levels[n].every(i => levels[n + 1].some(j => j.id === i.id)));
  assert(levels[0].every(i => i.isError || i.handoff === 'result' || ['handoff', 'return', 'lifecycle'].includes(i.kind)));
  assert(levels[1].some(i => i.kind === 'agent')); assert(levels[2].some(i => i.kind === 'tool-result'));
  assert(levels[3].filter(i => i.isError).every(i => levels[0].some(j => i.id === j.id)));
  const mixed = levels[1].find(i => i.blocks.some(b => b.text.includes('interleaved reasoning')));
  assert(mixed); assert.deepEqual(mixed.blocks.map(b => b.index), [1, 4]);
  assert.deepEqual(levels[2].find(i => i.id === mixed.id).blocks.map(b => b.index), [1, 3, 4, 5]);
  assert.deepEqual(levels[3].find(i => i.id === mixed.id).blocks.map(b => b.index), [0, 1, 2, 3, 4, 5]);
});

test('tool failures are tier 3; the override is independent of tiers and never bypasses search, paging or run scope', async t => {
  const f = await setup(t), run = f.flow.state.runId;
  const all = await collect(f.index, run, { toolErrors: 0 });
  const failures = all.filter(item => item.toolError);
  assert.equal(failures.length, 3, 'failed tool-only call, tool result and direct shell execution');
  assert.deepEqual(new Set(failures.map(item => item.kind)), new Set(['agent', 'tool-result', 'shell']));
  assert(failures.every(item => item.level === 3));
  const provider = all.find(item => item.summary.includes('Synthetic provider error.'));
  assert(provider.isError && !provider.toolError); assert.equal(provider.level, 1);
  const parses = f.index.metrics.nativeParses;
  for (let level = 1; level <= 4; level++) {
    const off = await collect(f.index, run, { level, toolErrors: 0, limit: 7 });
    const on = await collect(f.index, run, { level, toolErrors: 1, limit: 7 });
    assert(on.some(item => item.id === provider.id) && off.some(item => item.id === provider.id));
    if (level < 3) {
      assert(off.every(item => !item.toolError));
      assert.deepEqual(on.filter(item => !item.toolError), off);
      assert.deepEqual(on.filter(item => item.toolError).map(item => item.id), failures.map(item => item.id));
      for (const item of on.filter(item => item.toolError)) {
        assert.equal(item.level, 3, 'override does not relabel activity as workflow');
        assert(item.blocks.length > 0, 'error diagnostics remain readable');
        assert(item.blocks.every(block => block.level === 3));
        assert(!item.blocks.some(block => block.kind === 'reasoning'));
      }
    } else assert.deepEqual(on, off, 'tier 3/4 always includes failures, even with the override off');
  }
  assert.equal(f.index.metrics.nativeParses, parses, 'changing visibility does not rebuild the index');
  const other = await timelineFixture(f.store.root);
  await f.index.page(other.flow.state.runId, query());
  const term = 'Synthetic error: file not found.';
  const selected = await f.index.page(run, query({ level: 1, q: term, toolErrors: 1, limit: 1 }));
  assert.equal(selected.query.toolErrors, 1); assert.equal(selected.matchingItems, 1);
  assert.equal(flat(selected)[0].kind, 'tool-result');
  assert.match(flat(selected)[0].blocks[0].text, /file not found/);
  assert.equal((await f.index.page(run, query({ level: 1, q: term, toolErrors: 0 }))).matchingItems, 0);
  assert.equal((await f.index.page(run, query({ level: 1, q: 'nonmatching search', toolErrors: 1 }))).matchingItems, 0);
  const target = flat(selected)[0].id;
  await assert.rejects(f.index.page(run, query({ level: 1, anchor: target, toolErrors: 0 })), { status: 404 });
  assert.equal(flat(await f.index.page(run, query({ level: 1, anchor: target, toolErrors: 1 })))[0].id, target);
  for (const toolErrors of [0, 1]) {
    const values = { level: 1, toolErrors, limit: 2 };
    const forward = await collect(f.index, run, values), reverse = await collect(f.index, run, { ...values, order: 'desc' });
    assert.deepEqual(reverse.map(i => i.id), forward.map(i => i.id).reverse());
    const first = await f.index.page(run, query(values));
    assert.equal(first.matchingItems, forward.length);
    const next = await f.index.page(run, query({ ...values, cursor: first.nextCursor }));
    const back = await f.index.page(run, query({ ...values, cursor: next.previousCursor }));
    assert.deepEqual(flat(back), flat(first));
    await assert.rejects(f.index.page(run, query({ ...values, toolErrors: 1 - toolErrors, cursor: first.nextCursor })), { status: 400 });
  }
});

test('prior cache versions rebuild old tier-1 tool errors without changing canonical identities', async t => {
  const f = await setup(t), run = f.flow.state.runId;
  const before = await collect(f.index, run);
  assert(before.some(item => item.toolError));
  f.index.writer.exec('UPDATE records SET level=1 WHERE tool_error=1; PRAGMA user_version=2');
  const reopened = await f.reopen();
  const after = await collect(reopened, run);
  assert.deepEqual(after, before);
  assert.equal(reopened.metrics.builds, 1);
  assert.equal(reopened.reader.prepare('SELECT count(*) AS n FROM records WHERE tool_error=1 AND level<>3').get().n, 0);
});

test('literal Unicode search covers full text, not just bounded previews; opaque replay data is not searched', async t => {
  const f = await setup(t, {}, true); const run = f.flow.state.runId;
  f.manager.appendMessage(assistant('🧪'.repeat(80000) + ' CaFÉ needle_%_\' OR 1=1 -- tail'));
  await f.publish();
  const page = await f.index.page(run, query({ q: 'cafe\u0301 needle_%_\' OR 1=1 --' }));
  assert.equal(flat(page).length, 1);
  assert.equal([...flat(page)[0].blocks[0].text].length, 1600);
  assert.equal(flat(page)[0].blocks[0].truncated, true);
  assert(Buffer.byteLength(JSON.stringify(page)) < 25000, 'large raw payload never enters the page response');
  assert((await f.index.detail(run, flat(page)[0].id, page.revision)).payload.message.content[0].text.endsWith('-- tail'));
  assert.equal(flat(await f.index.page(run, query({ q: '%absent%' }))).length, 0);
  const g = await setup(t);
  for (const q of ['encrypted-fixture-payload', 'DO NOT DISPLAY REDACTED FIXTURE TEXT', 'iVBORw0KGgo']) {
    assert.equal((await g.index.page(g.flow.state.runId, query({ q }))).matchingItems, 0);
  }
});

test('warm/restarted indexes parse no native records; appends index only new lines; cache files remain outside storage', async t => {
  const f = await setup(t, {}, true); const run = f.flow.state.runId;
  const sourceBefore = await readdir(f.store.root);
  const page = await f.index.page(run, query());
  const parses = f.index.metrics.nativeParses;
  const changes = f.index.writer.prepare('SELECT total_changes() AS n').get().n;
  await Promise.all([f.index.page(run, query()), f.index.page(run, query({ level: 2 }))]);
  assert.equal(f.index.metrics.nativeParses, parses); assert.equal(f.index.metrics.builds, 1);
  assert.equal(f.index.writer.prepare('SELECT total_changes() AS n').get().n, changes, 'unchanged reads do not write cache pages');
  assert.equal((await stat(f.index.filename + '-wal')).size, 0, 'ingestion does not retain a second cache-sized WAL');
  const restarted = await f.reopen();
  assert.equal((await restarted.page(run, query())).revision, page.revision);
  assert.equal(restarted.metrics.nativeParses, 0);
  assert.deepEqual(await restarted.probe(run, page.revision), { changed: false });
  f.manager.appendMessage(assistant('A completed later response.')); await f.publish();
  assert.deepEqual(await restarted.probe(run, page.revision), { changed: true });
  const later = await restarted.page(run, query());
  assert.equal(restarted.metrics.nativeParses, 1); assert.equal(restarted.metrics.updates, 1);
  assert.equal(later.totalItems, page.totalItems + 1);
  assert.deepEqual(flat(later).slice(0, -1).map(i => i.key), flat(page).map(i => i.key));
  assert.deepEqual(await readdir(f.store.root), sourceBefore);
  assert.equal((await stat(restarted.filename)).mode & 0o777, 0o600);
});

test('valid journal reformatting rebuilds raw pointers even when event hashes are unchanged', async t => {
  const f = await setup(t), run = f.flow.state.runId;
  const before = await f.index.page(run, query());
  const original = await f.index.detail(run, 'item-1', before.revision, true);
  const file = f.store.path(`runs/${run}/workflow.jsonl`);
  const text = await readFile(file, 'utf8');
  await writeFile(file, text.split('\n').slice(0, -1).map(line => ` ${line} `).join('\n') + '\n');
  const after = await f.index.page(run, query());
  assert.notEqual(after.revision, before.revision);
  assert.deepEqual(flat(after).map(i => i.id), flat(before).map(i => i.id));
  assert.equal(f.index.metrics.builds, 2, 'canonical event hashes alone cannot authorize byte-offset reuse');
  const revised = await f.index.detail(run, 'item-1', after.revision, true);
  assert.equal(Buffer.from(revised.raw).toString(), ` ${Buffer.from(original.raw).toString().slice(0, -1)} \n`);
  await assert.rejects(f.index.detail(run, 'item-1', before.revision), error => error.status === 409);
});

test('an old worker exit cannot reject requests belonging to its replacement', async t => {
  const f = await setup(t), reader = new TimelineReader(f.store, f.cache);
  try {
    const failed = reader.page(f.flow.state.runId, query());
    const rejected = assert.rejects(failed, /Viewer worker unavailable/);
    const old = reader.worker;
    old.emit('error', new Error('Simulated worker failure'));
    const stopped = old.terminate();
    const replacement = reader.page(f.flow.state.runId, query());
    await Promise.all([rejected, stopped]);
    assert((await replacement).totalItems > 0);
  } finally { await reader.close(); }
});

test('source verification detects same-size edits even with restored mtime and never serves stale cached details', async t => {
  const f = await setup(t, {}, true); const run = f.flow.state.runId;
  const page = await f.index.page(run, query());
  const file = f.session.sessionFile, original = await readFile(file), info = await stat(file);
  await writeFile(file, original.toString().replace('Fixture request', 'Changed request'));
  await utimes(file, info.atime, info.mtime);
  await assert.rejects(f.index.page(run, query()), /Changed published session/);
  await assert.rejects(f.index.detail(run, 'item-1', page.revision), /Changed published session/);
  await writeFile(file, original);
  assert.equal((await f.index.page(run, query())).revision, page.revision);
});

test('unpublished native/journal tails stay invisible, while corrupt intermediate publications fail closed', async t => {
  const f = await setup(t, {}, true); const run = f.flow.state.runId;
  const first = await f.index.page(run, query());
  await appendFile(f.session.sessionFile, '{"not-published":');
  assert.deepEqual(flat(await f.index.page(run, query())), flat(first));
  await appendFile(f.store.path(f.flow.prefix, 'workflow.jsonl'), '{"incomplete":');
  const incomplete = await f.index.page(run, query());
  assert.equal(incomplete.incomplete, true); assert.deepEqual(flat(incomplete), flat(first));
  const g = await setup(t); const id = g.flow.state.runId;
  await g.index.page(id, query());
  const path = g.store.path(g.flow.prefix, 'workflow.jsonl');
  const entries = (await readFile(path, 'utf8')).trimEnd().split('\n').map(JSON.parse).filter(row => row.type !== 'commit');
  entries.find(row => row.type === 'session').data.sha256 = 'a'.repeat(64);
  const result = []; let previous = null;
  for (const entry of entries) {
    const { hash, ...body } = entry; body.previous = previous;
    const next = { ...body, hash: digest(JSON.stringify(body)) }; previous = next.hash;
    result.push(next, { type: 'commit', sequence: next.sequence, hash: next.hash });
  }
  await writeFile(path, result.map(JSON.stringify).join('\n') + '\n');
  await assert.rejects(g.index.page(id, query()), /historical session prefix/);
});

test('cache loss/corruption rebuilds without changing IDs; unsafe cache and session symlinks are rejected', async t => {
  const f = await setup(t, {}, true); const run = f.flow.state.runId;
  const first = await f.index.page(run, query());
  const filename = f.index.filename;
  // Replace the file after closing; reopen() closes the still-open old inode.
  await rm(filename); await writeFile(filename, 'not a SQLite database');
  const next = await f.reopen();
  assert.deepEqual(flat(await next.page(run, query())).map(i => i.id), flat(first).map(i => i.id));
  await assert.rejects(TimelineIndex.open(f.store, join(f.store.root, 'cache')), /outside storage/);
  await assert.rejects(TimelineIndex.open(f.store, join(f.store.root, '..cache')), /outside storage/);
  await assert.rejects(stat(join(f.store.root, 'cache')), { code: 'ENOENT' });
  const link = join(f.directory, 'cache-link'); await symlink(f.store.root, link);
  await assert.rejects(TimelineIndex.open(f.store, join(link, 'index')), /outside storage/);
  const original = f.session.sessionFile, moved = original + '.moved';
  await writeFile(moved, await readFile(original)); await rm(original); await symlink(moved, original);
  await assert.rejects(next.page(run, query()), /Invalid session location/);
});

test('per-response accounting joins exact provider IDs, labels reported vs estimated cost, and never double-counts tokens', async t => {
  const f = await setup(t, {}, true); const run = f.flow.state.runId;
  const startedAt = new Date().toISOString();
  const intent = { schemaVersion: 2, id: 'call-accounting', runId: run, sessionId: f.session.sessionId,
    agentId: 'orchestrator', agentInstanceId: f.flow.state.rootAgentId, revision: 1, startedAt, endedAt: null, status: 'started',
    provider: 'openrouter', requestedModel: 'alias', actualModel: null, actualModelSource: null,
    providerResponseId: null, registrySnapshotId: null, registryFreshness: 'unavailable',
    providerUsage: null, reportedCost: null, normalizedUsage: null };
  await f.flow.recordInference(intent);
  const msg = assistant('A billable response.');
  Object.assign(msg, { provider: 'openrouter', responseId: 'gen-accounting', durationMs: 1250 });
  msg.usage = { input: 12, output: 7, reasoning: 3, totalTokens: 19, cacheRead: 0, cacheWrite: 0,
    cost: { input: 0.002, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.004 } };
  f.manager.appendMessage(msg); await f.publish();
  const before = await f.index.page(run, query());
  assert.equal(flat(before).at(-1).stats.cost.source, 'pi-estimate');
  await f.flow.recordInference({ ...intent, revision: 2, endedAt: new Date().toISOString(), status: 'stop',
    providerResponseId: 'gen-accounting', actualModel: 'resolved', actualModelSource: 'provider-stream.model',
    reportedCost: { amount: '0.001', currency: 'USD', source: 'provider-stream.usage.cost' } });
  const page = await f.index.page(run, query()), stats = flat(page).at(-1).stats;
  assert.equal(stats.round, 1); assert.equal(stats.model, 'resolved'); assert.equal(stats.durationMs, 1250);
  assert.deepEqual(stats.cost, { amount: 0.001, source: 'provider-reported' });
  assert.equal(stats.usage.output, 7); assert.equal(stats.usage.reasoning, 3); assert.equal(stats.usage.totalTokens, 19);
  assert.deepEqual(page.accounting, { calls: 1, completed: 1, attributed: 1, reportedCost: 0.001, costCoverage: 1 });
  assert.equal(f.index.metrics.nativeParses, 3, 'inference completion updates stats without reparsing native records');
});

test('query validation rejects arbitrary SQL, wild sort fields, oversized input and malformed cursors', async t => {
  for (const text of ['sql=select+*+from+runs', 'level=0', 'level=5', 'level=2&level=3', 'limit=201', 'limit=NaN',
    'order=ordinal;DROP+TABLE+runs', 'q=' + 'x'.repeat(513), 'anchor=../../etc/passwd', 'cursor=x&anchor=item-1',
    'toolErrors=', 'toolErrors=true', 'toolErrors=2', 'toolErrors=0&toolErrors=1', 'toolErrors=1+OR+1=1']) {
    assert.throws(() => parseTimelineQuery(new URLSearchParams(text)), { status: 400 }, text);
  }
  assert.equal(parseTimelineQuery(new URLSearchParams()).toolErrors, 1);
  assert.equal(parseTimelineQuery(new URLSearchParams('toolErrors=0')).toolErrors, 0);
  assert.equal(parseTimelineQuery(new URLSearchParams('toolErrors=1')).toolErrors, 1);
  const f = await setup(t, {}, true);
  for (const cursor of ['?', Buffer.from('{}').toString('base64url')]) {
    await assert.rejects(f.index.page(f.flow.state.runId, query({ cursor })), { status: 400 });
  }
});

test('incremental branches retain abandoned records without pairing a reused tool ID across branches', async t => {
  const f = await setup(t, {}, true); const run = f.flow.state.runId;
  const call = () => assistant([{ type: 'toolCall', id: 'reused', name: 'read', arguments: { path: 'a.txt' } }], 'toolUse');
  const result = () => ({ role: 'toolResult', toolName: 'read', toolCallId: 'reused', isError: false,
    content: [{ type: 'text', text: 'Result' }], timestamp: Date.now() });
  f.manager.appendMessage(call()); f.manager.appendMessage(result()); await f.publish();
  const first = await f.index.page(run, query());
  const oldCall = flat(first).find(i => i.singleCall !== null);
  const parses = f.index.metrics.nativeParses;
  f.manager.branchWithSummary(f.userId, 'Alternative branch');
  f.manager.appendMessage(result()); f.manager.appendMessage(call()); f.manager.appendMessage(result());
  await f.publish();
  const page = await f.index.page(run, query());
  assert.equal(f.index.metrics.nativeParses - parses, 4);
  assert.equal(flat(page).find(i => i.id === oldCall.id).source.activeBranch, false);
  const results = flat(page).filter(i => i.kind === 'tool-result');
  assert(results[0].relatedItemId.startsWith(oldCall.id)); assert.equal(results[1].relatedItemId, undefined);
  assert(!results[2].relatedItemId.startsWith(oldCall.id));
  const full = await loadTimeline(f.store, run);
  assert.deepEqual(flat(page).map(i => [i.id, i.source.activeBranch ?? true, i.relatedItemId]),
    flat(full).map(i => [i.id, i.source.activeBranch ?? true, i.relatedItemId]));
});

test('archive/request/config changes invalidate the cache independently of journal appends', async t => {
  const f = await setup(t, { interrupted: true }); const run = f.flow.state.runId;
  const first = await f.index.page(run, query()); assert(first.archived);
  const marker = f.store.path(f.flow.prefix, 'metadata.json'), original = await readFile(marker);
  await rm(marker);
  const second = await f.index.page(run, query()); assert.equal(second.archived, false); assert.notEqual(second.revision, first.revision);
  await writeFile(marker, original); assert((await f.index.page(run, query())).archived);
  const request = f.store.path('requests', f.request.id + '.json'), saved = await readFile(request);
  await writeFile(request, saved.toString().replace('interrupted synthetic job', 'different synthetic job'));
  await assert.rejects(f.index.page(run, query()), /Invalid request linkage/);
  await writeFile(request, saved);
  const config = f.store.path(f.flow.prefix, 'config/frozen.json'), frozen = await readFile(config);
  await writeFile(config, frozen.toString().replace('Orchestrator', 'Impersonator'));
  await assert.rejects(f.index.page(run, query()), /Frozen configuration changed/);
});

test('a writer racing a warm verification is not acknowledged by the next revision probe', async t => {
  const f = await setup(t, {}, true); const run = f.flow.state.runId;
  const page = await f.index.page(run, query());
  const manifest = f.index.manifest.bind(f.index); let injected = false;
  f.index.manifest = async (...args) => {
    const snapshot = await manifest(...args);
    if (!injected) { injected = true; f.manager.appendMessage(assistant('Concurrent completed response')); await f.publish(); }
    return snapshot;
  };
  const old = await f.index.page(run, query());
  assert.equal(old.revision, page.revision, 'old published prefix is still a valid captured snapshot');
  assert.deepEqual(await f.index.probe(run, page.revision), { changed: true });
  const latest = await f.index.page(run, query()); assert.equal(latest.totalItems, page.totalItems + 1);
});

test('ambiguous provider IDs never guess accounting links or charge synthetic assistant history', async t => {
  const f = await setup(t, {}, true); const run = f.flow.state.runId;
  const intent = { schemaVersion: 2, id: 'call-ambiguous', runId: run, sessionId: f.session.sessionId,
    agentId: 'orchestrator', agentInstanceId: f.flow.state.rootAgentId, revision: 1, startedAt: new Date().toISOString(), endedAt: null, status: 'started',
    provider: 'openrouter', requestedModel: 'fixture', actualModel: null, actualModelSource: null, providerResponseId: null,
    registrySnapshotId: null, registryFreshness: 'unavailable', providerUsage: null, reportedCost: null, normalizedUsage: null };
  await f.flow.recordInference(intent);
  for (const provider of ['openrouter', 'openrouter', 'refainery']) {
    f.manager.appendMessage({ ...assistant('Imported response'), provider, responseId: 'duplicate' });
  }
  await f.publish();
  await f.flow.recordInference({ ...intent, revision: 2, endedAt: new Date().toISOString(), status: 'stop',
    providerResponseId: 'duplicate', reportedCost: { amount: '0.01', currency: 'USD', source: 'provider-stream.usage.cost' } });
  const page = await f.index.page(run, query());
  assert.equal(flat(page).filter(i => i.stats).length, 2);
  assert(flat(page).filter(i => i.stats).every(i => i.stats.round === null));
  assert.equal(page.accounting.reportedCost, 0.01); assert.equal(page.accounting.costCoverage, 1);
  assert.equal(page.accounting.attributed, 0);
});

test('HTTP indexed reads are bounded, compressed, revision-pinned, GET-only and cannot dispatch', async t => {
  const f = await setup(t, {}, true); let dispatched = 0;
  f.manager.appendMessage({ role: 'toolResult', toolName: 'read', toolCallId: 'http-error', isError: true,
    content: [{ type: 'text', text: 'HTTP tool failure fixture' }], timestamp: Date.now() });
  await f.publish();
  const server = createAppServer(undefined, f.store, 'test', { enabled: () => true, busy: () => false, submit: () => { dispatched++; } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`, api = `${origin}/api/jobs/${f.flow.state.runId}`;
  const response = await fetch(api + '/timeline?level=4&limit=1', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-encoding'), 'gzip');
  const page = await response.json(); assert.equal(flat(page).length, 1);
  assert.equal(page.query.toolErrors, 1);
  for (const [level, toolErrors, count] of [[1, 0, 0], [1, 1, 1], [2, 0, 0], [2, 1, 1], [3, 0, 1], [4, 0, 1]]) {
    const result = await fetch(`${api}/timeline?level=${level}&toolErrors=${toolErrors}&q=HTTP+tool+failure+fixture`);
    assert.equal(result.status, 200);
    const data = await result.json(); assert.equal(data.query.toolErrors, toolErrors);
    assert.equal(data.matchingItems, count); assert.equal(flat(data).length, count);
  }
  const detail = `${api}/records/item-1?revision=${page.revision}`;
  assert.equal((await fetch(detail)).status, 200);
  const download = await fetch(detail + '&download=1');
  assert.match(download.headers.get('content-disposition'), /attachment/);
  assert((await download.text()).endsWith('\n'));
  assert.equal((await fetch(detail, { method: 'POST' })).status, 405);
  assert.equal((await fetch(api + '/timeline', { method: 'HEAD' })).status, 200);
  assert.deepEqual(await (await fetch(api + `/revision?revision=${page.revision}`)).json(), { changed: false });
  for (const suffix of ['/timeline?sql=DELETE', '/timeline?limit=0', '/timeline?toolErrors=invalid',
    '/timeline?toolErrors=1&toolErrors=0', '/records/item-1', '/revision?revision=x',
    `/records/item-1?revision=${page.revision}&sql=SELECT`, `/records/request?revision=${page.revision}&download=1`]) {
    assert.equal((await fetch(api + suffix)).status, 400, suffix);
  }
  assert.equal((await fetch(`${api}/records/not-a-record?revision=${page.revision}`)).status, 404);
  assert.equal((await fetch(`${api}/records/item-1?revision=${'0'.repeat(64)}`)).status, 409);
  assert.equal((await fetch(api + '/records/../../config/frozen.json')).status, 404);
  assert.equal(dispatched, 0);
});
