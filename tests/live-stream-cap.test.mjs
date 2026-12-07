import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionLive } from '../source/backend/session-live.ts';

// Stands in for the ServerResponse SessionLive streams to, recording the same
// writeHead/write/end/close surface the real clients exercise.
class Response extends EventEmitter {
  status; headers; frames = [];
  writeHead(status = 200, headers) { this.status = status; this.headers = headers; return this; }
  write(frame) { this.frames.push(frame); }
  end() { this.emit('close'); }
}

// @relation(RF-SWT-FLOOR-046, RF-SYST-015, scope=line, role=Test)
test('event stream registry caps clients at 64 and frees slots when streams close', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-live-cap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const live = new SessionLive({
    directory: root,
    load: async () => [],
    loadQueue: () => [],
    requestRevision: () => undefined,
  });
  t.after(() => live.close());

  const clients = Array.from({ length: 64 }, () => new Response());
  for (const client of clients) {
    live.connect(client);
    assert.equal(client.status, 200);
    assert.match(client.headers['Content-Type'], /^text\/event-stream/);
    assert.deepEqual(client.frames, ['retry: 2000\n\n']);
  }

  // A 65th stream over the registered-client ceiling is refused with 503...
  const rejected = new Response();
  live.connect(rejected);
  assert.equal(rejected.status, 503);
  // ...without ever opening a stream: no event-stream headers and no frames.
  assert.equal(rejected.headers, undefined);
  assert.deepEqual(rejected.frames, []);

  // Ending registered streams takes them out of the count again.
  clients[0].end();
  clients[1].end();
  for (const freed of [new Response(), new Response()]) {
    live.connect(freed);
    assert.equal(freed.status, 200);
    assert.match(freed.headers['Content-Type'], /^text\/event-stream/);
    assert.deepEqual(freed.frames, ['retry: 2000\n\n']);
  }
});
