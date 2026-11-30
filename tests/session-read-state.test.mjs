// Read receipts are durable user data; the transcript itself is never copied here.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionReadState } from '../source/backend/session-read-state.ts';
import { createAppServer } from '../source/server.ts';
import { jsonl, message, piSessionsFixture } from './helpers/pi-sessions.mjs';

test('receipts track revisions, survive reopen, and drop sessions that are gone', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-read-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'state');
  let state = new SessionReadState(directory);
  assert.deepEqual(await state.all(), new Map());
  assert.deepEqual(await state.record('key-a', 'revision-1', 1000), { readAt: 1000, revision: 'revision-1' });
  await state.record('key-b', 'revision-1', 2000);
  await state.record('key-a', 'revision-2', 3000);
  assert.equal((await stat(join(directory, 'session-read-state.sqlite'))).mode & 0o777, 0o600);
  await state.close();

  state = new SessionReadState(directory);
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
  const reopened = new SessionReadState(f.state);
  t.after(() => reopened.close());
  assert.deepEqual([...(await reopened.all()).keys()], [initial.desktop.key]);
});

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
