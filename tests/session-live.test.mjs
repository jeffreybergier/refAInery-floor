import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CoordinatorState } from '../source/backend/coordinator-state.ts';
import { SessionLive } from '../source/backend/session-live.ts';
import { createAppServer } from '../source/server.ts';
import { entry, header, jsonl, marker, message, piSessionsFixture } from './helpers/pi-sessions.mjs';

async function fixture(t, dispatch) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-live-'));
  const f = await piSessionsFixture(root);
  const server = createAppServer(dispatch, undefined, f.cache, f.sessions, f.state);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeLive();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  return { ...f, url: `http://127.0.0.1:${server.address().port}/api/pi-sessions` };
}

async function stream(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/event-stream/);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return {
    close: () => reader.cancel(),
    async next() {
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const match = /^event: (.+)\ndata: (.+)$/.exec(frame);
          if (match) return { event: match[1], data: JSON.parse(match[2]) };
        } else {
          const { value, done } = await reader.read();
          assert.ok(!done, 'stream ended before event');
          buffer += value;
        }
      }
    },
  };
}

const read = url => fetch(url).then(async res => { assert.equal(res.status, 200); return res.json(); });

// @relation(RF-SWT-FLOOR-057, scope=line, role=Test)
test('monitor only scans with a viewer and reconnects with a fresh baseline', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-live-idle-'));
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let loads = 0, queueLoads = 0;
  let finishScan;
  const live = new SessionLive({
    directory: root,
    load: () => {
      loads++;
      return new Promise(resolve => { finishScan = resolve; });
    },
    loadQueue: () => { queueLoads++; return []; },
    requestRevision: () => undefined,
  });
  t.after(async () => { live.close(); await rm(root, { recursive: true, force: true }); });
  class Response extends EventEmitter {
    frames = [];
    writeHead() { return this; }
    write(frame) { this.frames.push(frame); }
    end() { this.emit('close'); }
  }

  live.invalidate();
  live.queueChanged();
  t.mock.timers.tick(30_000);
  assert.equal(loads, 0);

  const first = new Response();
  live.connect(first);
  t.mock.timers.tick(100);
  assert.equal(loads, 1);
  live.invalidate(); // Queue another scan, then leave before it can run.
  first.end();
  live.queueChanged();
  t.mock.timers.tick(30_000);
  assert.equal(loads, 1);
  assert.deepEqual(first.frames, ['retry: 2000\n\n']);

  const returning = new Response();
  live.connect(returning);
  finishScan([{ key: 'old', revision: '1', view: 'stale scan' }]);
  await Promise.resolve();
  assert.equal(queueLoads, 0);
  assert.deepEqual(returning.frames, ['retry: 2000\n\n']);
  t.mock.timers.tick(100);
  assert.equal(loads, 2);
  finishScan([{ key: 'new', revision: '2', view: 'fresh scan' }]);
  await Promise.resolve();
  assert.equal(queueLoads, 1);
  assert.match(returning.frames[1], /event: snapshot\ndata: \{"sessions":\["fresh scan"\],"requests":\[\]\}/);

  live.invalidate();
  returning.end();
  t.mock.timers.tick(30_000);
  assert.equal(loads, 2);
  assert.equal(queueLoads, 1);
  assert.equal(returning.frames.length, 2);
});

// @relation(RF-SWT-FLOOR-037, scope=line, role=Test)
test('one SSE feed sends index changes, scoped invalidations, and committed queue updates', async t => {
  const db = CoordinatorState.memory();
  t.after(() => db.close());
  const f = await fixture(t, {
    activeRequests: () => db.active(), requestStatus: id => db.get(id), onQueueChange: listener => db.onChange(listener),
  });
  const forbidden = await fetch(`${f.url}/events`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(forbidden.status, 404);
  const index = await stream(`${f.url}/events`);
  const start = await index.next();
  assert.equal(start.event, 'snapshot');
  const desktop = start.data.sessions.find(row => row.title === 'Desktop conversation');
  const managed = start.data.sessions.find(row => row.title === 'Managed conversation');
  const details = await stream(`${f.url}/events?key=${desktop.key}`);
  assert.deepEqual(await details.next(), { event: 'session', data: { available: true } });

  const request = db.submit({ prompt: 'Queue fixture', rootAgent: 'root', source: 'test' }).request;
  const queued = await index.next();
  assert.equal(queued.event, 'queue');
  assert.equal(queued.data[0].status, 'queued');

  await appendFile(f.managed, jsonl(entry('session_info', 'rename', 'new', { name: 'Renamed live' })));
  const rename = await index.next();
  assert.equal(rename.event, 'sessions');
  assert.deepEqual(rename.data.upserts.map(row => [row.key, row.title]), [[managed.key, 'Renamed live']]);

  await appendFile(f.desktop, jsonl(message('assistant', 'live', 'ask', 'Preview over SSE ' + 'x'.repeat(420) + ' Unsent tail')));
  const appended = await index.next();
  assert.deepEqual(appended.data.upserts.map(row => row.key), [desktop.key]);
  assert.match(appended.data.upserts[0].answerPreview, /^Preview over SSE x+…$/);
  assert.doesNotMatch(JSON.stringify(appended), /Unsent tail/);
  assert.deepEqual(await details.next(), { event: 'session', data: { available: true } });

  const directory = join(f.sessions, '--new-project--');
  await mkdir(directory);
  const filename = join(directory, 'new.jsonl');
  await writeFile(filename, jsonl(header('new'), { ...marker, data: { ...marker.data, sessionId: 'new', requestId: request.id } },
    message('user', 'hello', 'mark', 'New project')));
  const added = await index.next();
  const key = added.data.upserts.find(row => row.title === 'New project').key;
  const jobDetail = await stream(`${f.url}/events?key=${key}`);
  await jobDetail.next();
  assert.equal((await read(`${f.url}/${key}`)).job.status, 'queued');
  db.claim(request.id);
  const changed = await index.next();
  assert.equal(changed.event, 'sessions');
  assert.equal(changed.data.upserts[0].job.status, 'starting');
  assert.equal((await index.next()).data[0].status, 'starting');
  assert.deepEqual(await jobDetail.next(), { event: 'session', data: { available: true } });
  assert.equal((await read(`${f.url}/${key}`)).job.status, 'starting');
  await rm(filename);
  assert.deepEqual(await index.next(), { event: 'sessions', data: { upserts: [], removals: [key] } });
  assert.deepEqual(await jobDetail.next(), { event: 'session', data: { available: false } });
  await jobDetail.close();

  const response = await fetch(`${f.url}/${desktop.key}/read`, { method: 'POST' });
  assert.equal(response.status, 200);
  assert.equal((await index.next()).data.upserts[0].unread, false);
  assert.deepEqual(await details.next(), { event: 'session', data: { available: true } });
  await details.close();
  await index.close();

  db.failToStart(request.id, false);
  const reconnected = await stream(`${f.url}/events`);
  const baseline = await reconnected.next();
  assert.equal(baseline.event, 'snapshot');
  assert.deepEqual(baseline.data.requests, []);
  assert.equal(baseline.data.sessions.find(row => row.key === desktop.key).unread, false);
  await reconnected.close();
});

// @relation(RF-SWT-FLOOR-013, scope=line, role=Test)
test('detail cursors catch up in ordered batches and reset on branch switch or rewrite', async t => {
  const f = await fixture(t);
  const { sessions } = await read(f.url);
  const url = `${f.url}/${sessions.find(row => row.title === 'Managed conversation').key}`;
  const current = () => read(`${url}?order=desc`);
  const delta = cursor => read(`${url}?order=desc&after=${cursor}`);
  const original = await current();
  const partial = jsonl(message('assistant', 'first', 'new', 'First complete delta')).trimEnd();
  await appendFile(f.managed, partial);
  const notYet = await delta(original.cursor);
  assert.deepEqual(notYet.entries, []);
  assert.equal(notYet.cursor, original.cursor);
  await appendFile(f.managed, '\n' + jsonl(...Array.from({ length: 59 }, (_, i) =>
    message('assistant', `reply-${i}`, i ? `reply-${i - 1}` : 'first', `Delta ${i}`))));
  const batch = await delta(notYet.cursor);
  assert.equal(batch.reset, false);
  assert.equal(batch.deltaMore, true);
  assert.equal(batch.entries.length, 50);
  assert.match(batch.entries[0].body[0].html, /Delta 48/);
  assert.match(batch.entries.at(-1).body[0].html, /First complete delta/);
  const tail = await delta(batch.cursor);
  assert.equal(tail.deltaMore, false);
  assert.equal(tail.entries.length, 10);
  assert.match(tail.entries[0].body[0].html, /Delta 58/);
  assert.deepEqual((await delta(tail.cursor)).entries, []);
  const pinnedURL = `${url}?tip=${original.tip}`;
  const pinned = await read(pinnedURL);
  await appendFile(f.managed, jsonl(message('assistant', 'switch', 'old', 'Branch switched')));
  assert.deepEqual((await read(`${pinnedURL}&after=${pinned.cursor}`)).entries, []);
  const switched = await delta(tail.cursor);
  assert.equal(switched.reset, true);
  assert.match(switched.entries[0].body[0].html, /Branch switched/);
  await writeFile(f.managed, jsonl(header('managed'), marker, message('user', 'replacement', 'mark', 'Rewritten transcript')));
  const replaced = await delta(switched.cursor);
  assert.equal(replaced.reset, true);
  assert.match(replaced.entries[0].body[0].html, /Rewritten transcript/);
});
