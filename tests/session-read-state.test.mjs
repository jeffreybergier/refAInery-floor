// Read receipts are durable user data; the transcript itself is never copied here.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionReadState } from '../source/backend/session-read-state.ts';
import { createAppServer } from '../source/server.ts';
import { jsonl, message, piSessionsFixture } from './helpers/pi-sessions.mjs';

test('a concurrent receipt rolls back the entire goal without moving a newer anchor', async t => {
  const state = new SessionReadState();
  t.after(() => state.close());
  const expected = await state.all();
  await state.record('child','later',2000,'latest');
  const positions = ['root','child'].map(key => ({key,revision:'earlier',readAt:1000,anchor:'old'}));
  assert.equal(await state.recordBatch(positions,expected),false);
  assert.equal(await state.get('root'),undefined);
  assert.deepEqual(await state.get('child'),{revision:'later',readAt:2000,anchor:'latest'});
});

// @relation(RF-SWT-FLOOR-065, scope=line, role=Test)
test('receipts track revisions, survive reopen, and drop sessions that are gone', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-read-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'state');
  let state = new SessionReadState({ directory });
  assert.deepEqual(await state.all(), new Map());
  assert.deepEqual(await state.record('key-a', 'revision-1', 1000), { readAt: 1000, revision: 'revision-1' });
  await state.record('key-b', 'revision-1', 2000);
  await state.record('key-a', 'revision-2', 3000);
  assert.equal((await stat(join(directory, 'coordinator.sqlite'))).mode & 0o777, 0o600,
    'receipts live in the coordinator database, not a database per feature');
  await state.close();

  state = new SessionReadState({ directory });
  t.after(() => state.close());
  assert.deepEqual(await state.all(), new Map([
    ['key-a', { readAt: 3000, revision: 'revision-2' }],
    ['key-b', { readAt: 2000, revision: 'revision-1' }],
  ]));
  assert.equal(await state.prune(new Set(['key-a'])), 1);
  assert.deepEqual([...(await state.all()).keys()], ['key-a']);
});

async function sessionService(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-read-web-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = { root, state: join(root, 'state'), ...await piSessionsFixture(root) };
  return f;
}

async function serve(t, f, cache = f.cache) {
  const server = createAppServer(undefined, undefined, cache, f.sessions, f.state);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const stop = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  t.after(stop);
  return { origin: `http://127.0.0.1:${server.address().port}`, stop };
}

const markAll = origin => fetch(`${origin}/api/pi-sessions/read`, { method: 'POST' });

const list = async origin => Object.fromEntries((await (await fetch(`${origin}/api/pi-sessions`)).json())
  .sessions.map(item => [item.sessionId, item]));

// @relation(RF-SWT-FLOOR-035, RF-SWT-FLOOR-036, RF-SYST-011, scope=line, role=Test)
test('the session list reports unread state and marks receipts for the current transcript', async t => {
  const f = await sessionService(t);
  const { origin } = await serve(t, f);
  const post = (path, headers = {}) => fetch(`${origin}${path}`, { method: 'POST', headers });

  const initial = await list(origin);
  assert.deepEqual([initial.managed.unread, initial.desktop.unread], [true, true]);
  assert.equal(initial.managed.readAt, null);
  assert.ok(initial.managed.revision === undefined, 'the opaque revision stays server-side');

  assert.equal((await post(`/api/pi-sessions/${initial.desktop.key}/read`)).status, 200);
  const afterRead = await list(origin);
  assert.equal(afterRead.desktop.unread, false);
  assert.ok(Number.isInteger(afterRead.desktop.readAt));
  assert.equal(afterRead.managed.unread, true);

  await appendFile(f.desktop, jsonl(message('assistant', 'reply', 'ask', 'A newer reply')));
  assert.equal((await list(origin)).desktop.unread, true);

  assert.equal((await post('/api/pi-sessions/read')).status, 200);
  const caught = await list(origin);
  assert.deepEqual([caught.desktop.unread, caught.managed.unread], [false, false]);

  const detail = await (await fetch(`${origin}/api/pi-sessions/${initial.desktop.key}`)).json();
  assert.equal(detail.summary.unread, false);
  assert.equal(detail.summary.readAt, caught.desktop.readAt);

  for (const headers of [{ origin: 'https://unrelated.invalid' }, { 'sec-fetch-site': 'cross-site' }])
    assert.equal((await post(`/api/pi-sessions/${initial.desktop.key}/read`, headers)).status, 403, JSON.stringify(headers));
  assert.equal((await post(`/api/pi-sessions/${'0'.repeat(64)}/read`)).status, 404);
  assert.equal((await fetch(`${origin}/api/pi-sessions/${initial.desktop.key}/read`)).status, 404);

  // An orphaned receipt is dropped, and receipts outlive the server instance.
  await rm(f.managed);
  assert.equal((await list(origin)).managed, undefined);
  const reopened = new SessionReadState({ directory: f.state });
  t.after(() => reopened.close());
  assert.deepEqual([...(await reopened.all()).keys()], [initial.desktop.key]);
});

// @relation(RF-SWT-FLOOR-036, RF-SWT-FLOOR-065, scope=line, role=Test)
test('receipts written before the merge are copied into the coordinator database once', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = await mkdtemp(join(tmpdir(), 'refainery-read-merge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, 'session-read-state.sqlite');
  const before = new DatabaseSync(legacy);
  before.exec('CREATE TABLE session_reads (key TEXT PRIMARY KEY, revision TEXT NOT NULL, read_at INTEGER NOT NULL)');
  before.prepare('INSERT INTO session_reads VALUES (?, ?, ?)').run('key-a', 'revision-1', 1000);
  before.close();

  // The coordinator opens its database first, so the receipts table lands beside the queue.
  const { CoordinatorState } = await import('../source/backend/coordinator-state.ts');
  const queue = await CoordinatorState.open(root);
  queue.submit({ prompt: 'Still queued\n', source: 'web', rootAgent: 'assistant', sourceRequestId: 'queued' });

  const state = new SessionReadState({ file: queue.stateFile, directory: root });
  t.after(() => state.close());
  assert.deepEqual(await state.all(), new Map([['key-a', { readAt: 1000, revision: 'revision-1' }]]));
  assert.equal(existsSync(legacy), false, 'the copied file is retired only after a completed copy');

  // One durable database holds the queue and the receipts together.
  const merged = new DatabaseSync(join(root, 'coordinator.sqlite'), { readOnly: true });
  assert.deepEqual(merged.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('requests','runs','session_reads') ORDER BY name")
    .all().map(row => row.name), ['requests', 'runs', 'session_reads']);
  assert.equal(merged.prepare('PRAGMA user_version').get().user_version, 5, 'current schema version including the RF-SW-FLOOR-183 thinking-overrides column');
  assert.equal(merged.prepare('SELECT count(*) n FROM requests').get().n, 1, 'the queue survived the merge');
  merged.close();
  queue.close();

  // A second open must not look for the retired file again.
  await state.close();
  const after = new SessionReadState({ file: join(root, 'coordinator.sqlite'), directory: root });
  t.after(() => after.close());
  await after.record('key-b', 'revision-1', 2000);
  assert.deepEqual([...(await after.all()).keys()], ['key-a', 'key-b']);
});

// @relation(RF-SYST-016, scope=line, role=Test)
test('removing the disposable index rebuilds the same sessions, transcript and receipts', async t => {
  const f = await sessionService(t);
  const first = await serve(t, f, join(f.root, 'cache-a'));
  assert.equal((await markAll(first.origin)).status, 200);
  const baseline = await list(first.origin);
  const detail = await (await fetch(`${first.origin}/api/pi-sessions/${baseline.desktop.key}`)).json();
  const transcripts = { managed: await readFile(f.managed, 'utf8'), desktop: await readFile(f.desktop, 'utf8') };
  await first.stop();

  // The index is disposable: remove it entirely while the native transcripts and the
  // receipt store stay untouched, then serve again from a fresh, empty cache.
  await rm(join(f.root, 'cache-a'), { recursive: true, force: true });
  const second = await serve(t, f, join(f.root, 'cache-b'));
  const rebuilt = await list(second.origin);
  assert.deepEqual(Object.keys(rebuilt), Object.keys(baseline));
  for (const id of Object.keys(baseline)) {
    assert.equal(rebuilt[id].key, baseline[id].key, `${id}: each key comes from the session's own path`);
    assert.equal(rebuilt[id].title, baseline[id].title);
    assert.equal(rebuilt[id].unread, false, 'the durable receipt still applies after a rebuild');
    assert.equal(rebuilt[id].readAt, baseline[id].readAt);
  }
  assert.equal(await readFile(f.managed, 'utf8'), transcripts.managed, 'nothing wrote back to the native history');
  assert.equal(await readFile(f.desktop, 'utf8'), transcripts.desktop);
  const after = await (await fetch(`${second.origin}/api/pi-sessions/${baseline.desktop.key}`)).json();
  assert.deepEqual(after.entries, detail.entries, 'the detail still comes from the unchanged native file');
  assert.equal(after.summary.readAt, detail.summary.readAt);
});

// @relation(RF-SYST-011, scope=line, role=Test)
test('receipts survive a rebuilt index and still notice entries saved afterwards', async t => {
  const f = await sessionService(t);
  const first = await serve(t, f, join(f.root, 'cache-a'));
  await markAll(first.origin);
  const marked = await list(first.origin);
  assert.equal(marked.desktop.unread, false);
  await first.stop();

  // A new server with an empty cache rescans Pi history; the receipts are not cache.
  const second = await serve(t, f, join(f.root, 'cache-b'));
  const rebuilt = await list(second.origin);
  assert.equal(rebuilt.desktop.unread, false, 'a rebuilt index still matches the receipt');
  assert.equal(rebuilt.desktop.readAt, marked.desktop.readAt);
  await appendFile(f.desktop, jsonl(message('assistant', 'reply', 'ask', 'A newer reply')));
  assert.equal((await list(second.origin)).desktop.unread, true);
});
