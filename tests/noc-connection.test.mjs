// FLOOR's side of the NOC module interface: the key-file gate, the versioned
// registration handshake, readiness reporting, frame rejection, the bounded
// operation error contract, and reconnecting after the hub drops it without
// disturbing the running coordinator. The second half covers the session
// snapshot and operation surface FLOOR serves on that channel against a
// temporary Pi session tree and an in-memory receipt store: no Pi run, no
// provider, and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { appendFile, chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { writeCatalog } from './helpers/catalog.mjs';
import { entry, header, jsonl, message, piSessionsFixture } from './helpers/pi-sessions.mjs';

// `source/environment.ts` resolves every application path when it is first
// imported, so the disposable sandbox has to be installed before any source module loads.
const sandbox = await mkdtemp(join(tmpdir(), 'refainery-noc-channel-'));
for (const [name, value] of Object.entries({
  // Pi discovers ~/.agents/skills independently of PI_CODING_AGENT_DIR.
  HOME: sandbox,
  REFAINERY_CONFIG_DIR: join(sandbox, 'config'), REFAINERY_STATE_DIR: join(sandbox, 'state'),
  REFAINERY_CACHE_DIR: join(sandbox, 'cache'), PI_CODING_AGENT_DIR: join(sandbox, 'pi'),
  PI_CODING_AGENT_SESSION_DIR: join(sandbox, 'sessions'), PI_OFFLINE: '1',
})) process.env[name] = value;
process.on('exit', () => rmSync(sandbox, { recursive: true, force: true }));

const { connectToNoc, loadNocConfig } = await import('../source/noc-connection.ts');
const { openNocSessions } = await import('../source/backend/noc-sessions.ts');
const { SessionReadState } = await import('../source/backend/session-read-state.ts');
const { PiSessionError } = await import('../source/backend/pi-session-index.ts');
const { SubmissionError } = await import('../source/backend/web-dispatch.ts');

const protocol = 'refainery.module.v2';
const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const poll = async (check, attempts = 100) => {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await check();
    if (value) return value;
    await delay(20);
  }
  throw new Error('timed out waiting for the module channel');
};

async function keyFile(t, contents, mode = 0o600) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-floor-key-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'floor.key');
  await writeFile(path, contents, { mode });
  await chmod(path, mode);
  return { dir, path };
}

// @relation(RF-SWT-FLOOR-078, scope=range_start, role=Test)
test('the module key gate requires a private, owned, hex key', async t => {
  const load = (file, port) => loadNocConfig({
    REFAINERY_FLOOR_MODULE_KEY_FILE: file, REFAINERY_NOC_MODULE_PORT: port,
  });
  await assert.rejects(loadNocConfig({}), /module key file/);
  await assert.rejects(load('/no/such/key'), /module key/);
  for (const [label, contents] of [['empty', ''], ['short', 'abc'], ['non-hex', 'z'.repeat(64)],
    ['uppercase', 'A'.repeat(64)], ['oversized', 'a'.repeat(200)], ['two keys', `${key}\n${key}`]]) {
    const { path } = await keyFile(t, contents);
    await assert.rejects(load(path), /module key/, label);
  }
  for (const mode of [0o644, 0o640, 0o604, 0o755]) {
    const { path } = await keyFile(t, `${key}\n`, mode);
    await assert.rejects(load(path), /module key/, `mode ${mode.toString(8)}`);
  }
  const { dir, path } = await keyFile(t, `${key}\n`);
  const linked = join(dir, 'linked.key');
  await symlink(path, linked);
  await assert.rejects(load(linked), /module key/, 'a symlink is not the key file');
  for (const port of ['abc', '0', '65536', '1.5']) {
    await assert.rejects(load(path, port), /module port/, `port ${port}`);
  }
  assert.deepEqual(await load(path), { key, port: 8001 });
  assert.deepEqual(await load(path, '8011'), { key, port: 8011 });
});
// @relation(RF-SWT-FLOOR-078, scope=range_end)

function queue() {
  const items = [], waiters = [];
  return {
    push: value => waiters.length ? waiters.shift()(value) : void items.push(value),
    next: () => items.length ? Promise.resolve(items.shift()) : new Promise(resolve => waiters.push(resolve)),
  };
}

/** Minimal NOC hub for the FLOOR-side contract, independent of the NOC repository. */
async function stubHub(t, { port = 0, notifications = true, accept = true } = {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port });
  const peers = queue(), messages = queue(), closed = queue();
  server.on('connection', (ws, request) => {
    const welcome = accept && request.headers.authorization === `Bearer ${key}` && ws.protocol === protocol;
    if (!welcome) { ws.terminate(); return; }
    peers.push({
      ws,
      send: value => ws.send(JSON.stringify(value)),
      raw: text => ws.send(text),
      terminate: () => ws.terminate(),
    });
    ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
    ws.on('close', () => closed.push());
  });
  await once(server, 'listening');
  let closedServer = false;
  const hub = {
    port: server.address().port,
    notifications,
    peer: peers.next, message: messages.next, closed: closed.next,
    // ws leaves established connections open on close(); end them first so teardown cannot hang.
    close: async () => {
      if (closedServer) return;
      closedServer = true;
      for (const client of server.clients) client.terminate();
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
  t.after(hub.close);
  return hub;
}

/** Answer FLOOR's registration, optionally refusing the protocol version. */
async function handshake(hub, refuse) {
  const peer = await hub.peer();
  const registration = await hub.message();
  assert.equal(registration.method, 'noc.register', 'the module announces itself before any operation');
  peer.send({ jsonrpc: '2.0', id: registration.id, ...(refuse
    ? { error: refuse }
    : { result: { registered: true, notifications: hub.notifications } }) });
  return peer;
}

/** FLOOR accepts notifications only after it has processed the registration
 * reply, so a readiness request is what proves the channel is live. */
function ready(peer, id = 'ready') {
  peer.send({ jsonrpc: '2.0', id, method: 'floor.status' });
  return peer;
}

/** After a deliberate drop, prove the channel is usable again and move on. */
async function reconnected(hub) {
  await hub.closed();
  const peer = await handshake(hub);
  ready(peer);
  assert.deepEqual(await hub.message(),
    { jsonrpc: '2.0', id: 'ready', result: { enabled: true, busy: false, halted: false } });
  return peer;
}

// @relation(RF-SWT-FLOOR-078, scope=range_start, role=Test)
test('FLOOR registers over the versioned protocol and reports readiness on demand', async t => {
  const hub = await stubHub(t);
  const stop = connectToNoc({ key, port: hub.port }, () => ({ enabled: true, busy: false, halted: false }));
  t.after(stop);
  const peer = await handshake(hub);

  peer.send({ jsonrpc: '2.0', id: 'noc-1', method: 'floor.status' });
  assert.deepEqual(await hub.message(),
    { jsonrpc: '2.0', id: 'noc-1', result: { enabled: true, busy: false, halted: false } });

  peer.send({ jsonrpc: '2.0', id: 'noc-2', method: 'floor.unknown' });
  assert.equal((await hub.message()).error.code, -32601, 'unknown methods are refused explicitly');

  peer.send({ jsonrpc: '2.0', id: 'noc-3', method: 'floor.status', params: { surprise: true } });
  assert.equal((await hub.message()).error.code, -32602, 'unexpected params are refused explicitly');
});
// @relation(RF-SWT-FLOOR-078, scope=range_end)

// @relation(RF-SWT-FLOOR-079, scope=range_start, role=Test)
test('FLOOR keeps its coordinator running and reconnects when NOC goes away', async t => {
  const hub = await stubHub(t);
  let readiness = { enabled: true, busy: false, halted: false };
  const stop = connectToNoc({ key, port: hub.port }, () => readiness);
  t.after(stop);
  await handshake(hub);

  // NOC restarts on the same address. Nothing in FLOOR stops, and the next read
  // reflects current coordinator state rather than the last known value.
  readiness = { enabled: true, busy: true, halted: false };
  await hub.close();
  await hub.closed();
  const reopened = await stubHub(t, { port: hub.port });
  const peer = await handshake(reopened);
  peer.send({ jsonrpc: '2.0', id: 'noc-1', method: 'floor.status' });
  assert.deepEqual(await reopened.message(),
    { jsonrpc: '2.0', id: 'noc-1', result: { enabled: true, busy: true, halted: false } });
});
// @relation(RF-SWT-FLOOR-079, scope=range_end)

test('FLOOR refuses a hub that rejects its module protocol and keeps retrying', async t => {
  const hub = await stubHub(t);
  const stop = connectToNoc({ key, port: hub.port }, () => ({ enabled: true, busy: false, halted: false }));
  t.after(stop);
  await handshake(hub, { code: -32600, message: 'Unsupported module protocol' });
  await hub.closed();
  const retry = await handshake(hub, { code: -32600, message: 'Unsupported module protocol' });
  assert.equal(retry.ws.protocol, protocol, 'the retry still offers the module protocol');
});

// @relation(RF-SWT-FLOOR-079, scope=range_start, role=Test)
test('FLOOR will not connect without the key, and retries a hub that stops answering', async t => {
  // A hub that does not accept the module credential never becomes the channel.
  const wrong = await stubHub(t, { accept: false });
  const refused = connectToNoc({ key, port: wrong.port }, () => ({ enabled: true, busy: false, halted: false }));
  t.after(refused);
  assert.equal(await Promise.race([wrong.peer().then(() => true), delay(1200).then(() => false)]), false,
    'a rejected handshake never becomes a registered module');

  // A hub that receives the registration but never answers is dropped, and the
  // next one is used instead.
  const hub = await stubHub(t);
  const stop = connectToNoc({ key, port: hub.port }, () => ({ enabled: true, busy: false, halted: false }));
  t.after(stop);
  await hub.peer();
  await hub.message(); // The registration arrives and is deliberately never answered.
  await hub.closed();
  const peer = await handshake(hub);
  peer.send({ jsonrpc: '2.0', id: 'noc-1', method: 'floor.status' });
  assert.deepEqual((await hub.message()).result, { enabled: true, busy: false, halted: false });
}, { timeout: 20_000 });
// @relation(RF-SWT-FLOOR-079, scope=range_end)

// @relation(RF-SWT-FLOOR-078, scope=range_start, role=Test)
test('FLOOR stops trying once it is shut down', async t => {
  const hub = await stubHub(t);
  const stop = connectToNoc({ key, port: hub.port }, () => ({ enabled: true, busy: false, halted: false }));
  await handshake(hub);
  stop();
  await hub.closed();
  const further = await Promise.race([
    hub.peer().then(() => 'reconnected'),
    new Promise(resolve => setTimeout(() => resolve('silent'), 1500)),
  ]);
  assert.equal(further, 'silent', 'a stopped connector does not reopen the module channel');
});
// @relation(RF-SWT-FLOOR-078, scope=range_end)

// @relation(RF-SWT-FLOOR-080, scope=range_start, role=Test)
test('FLOOR drops a connection for frames outside the module contract', async t => {
  const hub = await stubHub(t);
  let lost = 0;
  const stop = connectToNoc({ key, port: hub.port }, () => ({ enabled: true, busy: false, halted: false }),
    {}, { onDisconnect: () => { lost += 1; } });
  t.after(stop);

  // Before registration is confirmed there is no connection to report losing.
  const early = await hub.peer();
  await hub.message();
  early.send({ jsonrpc: '2.0', id: 'someone-else', result: { registered: true } });
  let peer = await reconnected(hub);
  assert.equal(lost, 0, 'a confirmation for a different request is not a registration');

  for (const [label, frame] of [
    ['unparseable text', '{ not json'],
    ['a frame with neither a request id nor a method', JSON.stringify({ jsonrpc: '2.0' })],
    ['a numeric request id', JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'floor.status' })],
    ['an event with no source module', JSON.stringify({ jsonrpc: '2.0', method: 'noc.event', params: { name: 'x' } })],
    ['an event with no params at all', JSON.stringify({ jsonrpc: '2.0', method: 'noc.event' })],
  ]) {
    peer.raw(frame);
    peer = await reconnected(hub);
    assert.ok(lost >= 1, `${label} was reported as a lost connection`);
  }
});
// @relation(RF-SWT-FLOOR-080, scope=range_end)

// @relation(RF-SWT-FLOOR-080, scope=range_start, role=Test)
test('FLOOR discards an operation reply once its connection is gone', async t => {
  const hub = await stubHub(t);
  let release, began;
  const started = new Promise(resolve => { began = resolve; });
  const connector = connectToNoc({ key, port: hub.port }, () => ({ enabled: true, busy: false, halted: false }),
    { 'floor.slow': () => new Promise(resolve => { release = () => resolve({ late: true }); began(); }) });
  t.after(() => connector());
  const peer = ready(await handshake(hub));
  await hub.message();

  peer.send({ jsonrpc: '2.0', id: 'slow', method: 'floor.slow' });
  await started; // The operation is running; only now does the channel disappear.
  peer.terminate();
  await hub.closed();
  release(); // The result exists, but there is no channel left to answer on.
  const next = await handshake(hub);
  next.send({ jsonrpc: '2.0', id: 'ready-again', method: 'floor.status' });
  assert.deepEqual(await hub.message(),
    { jsonrpc: '2.0', id: 'ready-again', result: { enabled: true, busy: false, halted: false } });
});
// @relation(RF-SWT-FLOOR-080, scope=range_end)

// @relation(RF-SWT-FLOOR-079, scope=range_start, role=Test)
test('FLOOR keeps retrying a hub whose handshake dies, and drops one that goes silent', async t => {
  // A peer that tears the socket down during the handshake is an error, not a crash.
  const broken = createServer();
  broken.on('upgrade', (_request, socket) => socket.destroy());
  broken.listen(0, '127.0.0.1');
  await once(broken, 'listening');
  let attempts = 0;
  broken.on('connection', () => { attempts += 1; });
  const connector = connectToNoc({ key, port: broken.address().port },
    () => ({ enabled: true, busy: false, halted: false }));
  t.after(() => connector());
  await delay(2500);
  assert(attempts >= 2, `the handshake is retried (${attempts} attempts)`);
  broken.close();

  // A hub that registers and then stops proving it is alive is dropped.
  const hub = await stubHub(t);
  const silent = connectToNoc({ key, port: hub.port }, () => ({ enabled: true, busy: false, halted: false }));
  t.after(() => silent());
  await handshake(hub);
  await hub.closed(); // FLOOR's own liveness deadline, so this test is deliberately slow.
  assert.ok(true);
}, { timeout: 25_000 });
// @relation(RF-SWT-FLOOR-079, scope=range_end)

// @relation(RF-SWT-FLOOR-080, scope=range_start, role=Test)
test('FLOOR delivers hub events and answers routed operations with a bounded error contract', async t => {
  const hub = await stubHub(t);
  const events = [];
  let release;
  let lost = 0;
  const operations = {
    'floor.echo': params => params,
    'floor.slow': () => new Promise(resolve => { release = () => resolve({ late: true }); }),
    'floor.bad': () => { throw new SubmissionError(400, 'Invalid submission.'); },
    'floor.missing': () => { throw new PiSessionError(404, 'Unknown request.'); },
    'floor.conflict': () => { throw new SubmissionError(409, 'Operation already applied.'); },
    'floor.unavailable': () => { throw new SubmissionError(503, 'FLOOR is unavailable.'); },
    'floor.gateway': () => { throw Object.assign(new Error('upstream timed out'), { status: 504 }); },
    'floor.secret': () => { throw new Error('an internal detail that must not reach NOC'); },
    'floor.sessionOperation': () => { throw new PiSessionError(400, 'Invalid session operation.'); },
  };
  const connector = connectToNoc({ key, port: hub.port }, () => ({ enabled: true, busy: false, halted: false }),
    operations, { onEvent: event => events.push(event), onDisconnect: () => { lost += 1; } });
  t.after(() => connector());
  const peer = ready(await handshake(hub));
  assert.deepEqual((await hub.message()).id, 'ready');

  peer.send({ jsonrpc: '2.0', method: 'noc.event', params: { from: 'noc', name: 'sync.change', data: { n: 1 } } });
  assert.deepEqual(await poll(() => events.length ? [...events] : false),
    [{ from: 'noc', name: 'sync.change', data: { n: 1 } }]);

  // A held operation does not block the channel in either direction.
  peer.send({ jsonrpc: '2.0', id: 'slow', method: 'floor.slow' });
  peer.send({ jsonrpc: '2.0', id: 'while-held', method: 'floor.echo', params: { a: 1 } });
  assert.deepEqual(await hub.message(), { jsonrpc: '2.0', id: 'while-held', result: { a: 1 } });
  const reverse = connector.request('mess', 'mess.status');
  const call = await hub.message();
  assert.equal(call.method, 'noc.call');
  assert.deepEqual(call.params, { to: 'mess', method: 'mess.status' });
  peer.send({ jsonrpc: '2.0', id: call.id, result: { sent: true } });
  assert.deepEqual(await reverse, { result: { sent: true } });
  release();
  assert.deepEqual(await hub.message(), { jsonrpc: '2.0', id: 'slow', result: { late: true } });

  for (const [method, status, code] of [['floor.bad', 400, -32602], ['floor.missing', 404, -32000],
    ['floor.conflict', 409, -32000], ['floor.unavailable', 503, -32000], ['floor.gateway', 504, -32000],
    ['floor.secret', 500, -32000]]) {
    peer.send({ jsonrpc: '2.0', id: `fail-${method}`, method });
    const failure = (await hub.message()).error;
    assert.deepEqual(failure, { code, message: 'FLOOR operation failed', data: { status } },
      `${method} maps its outcome without leaking the failure text`);
  }
  peer.send({ jsonrpc: '2.0', id: 'op-fail', method: 'floor.sessionOperation' });
  assert.deepEqual((await hub.message()).error.data, { status: 400, detail: 'Invalid session operation.' },
    'only a session operation may carry its own diagnostic');

  // A request for a method FLOOR never offered is refused, not guessed at.
  peer.send({ jsonrpc: '2.0', id: 'unknown', method: 'floor.deleteEverything' });
  assert.equal((await hub.message()).error.code, -32601);
  assert.equal(lost, 0, 'refusals answer in place; they do not drop the module channel');
});
// @relation(RF-SWT-FLOOR-080, scope=range_end)

// @relation(RF-SWT-FLOOR-080, scope=range_start, role=Test)
test('FLOOR reports an oversized operation result as an error instead of the payload', async t => {
  const hub = await stubHub(t);
  const connector = connectToNoc({ key, port: hub.port }, () => ({ enabled: true, busy: false, halted: false }),
    { 'floor.huge': () => 'x'.repeat(33 * 1024 * 1024) });
  t.after(() => connector());
  const peer = ready(await handshake(hub));
  await hub.message();
  peer.send({ jsonrpc: '2.0', id: 'too-big', method: 'floor.huge' });
  const refused = await hub.message();
  assert.equal(refused.id, 'too-big');
  assert.equal(refused.error.data.status, 503);
  assert.match(refused.error.message, /too large/);
  peer.send({ jsonrpc: '2.0', id: 'still-here', method: 'floor.status' });
  assert.equal((await hub.message()).result.enabled, true, 'the channel survives an oversized result');
});
// @relation(RF-SWT-FLOOR-080, scope=range_end)

// @relation(RF-SWT-FLOOR-081, scope=range_start, role=Test)
test('FLOOR correlates its own requests through NOC and settles them when the link is lost', async t => {
  const hub = await stubHub(t);
  const connector = connectToNoc({ key, port: hub.port }, () => ({ enabled: true, busy: false, halted: false }));
  t.after(() => connector());
  const peer = ready(await handshake(hub));
  assert.deepEqual(await hub.message(),
    { jsonrpc: '2.0', id: 'ready', result: { enabled: true, busy: false, halted: false } });

  connector.invalidateSessions();
  assert.deepEqual(await hub.message(), { jsonrpc: '2.0', method: 'floor.sessionsChanged' },
    'invalidation is a notification, never a reply');
  assert.equal(connector.publish('mess', 'sessions.changed', { n: 1 }), true);
  assert.deepEqual(await hub.message(),
    { jsonrpc: '2.0', method: 'noc.publish', params: { to: 'mess', name: 'sessions.changed', data: { n: 1 } } });

  const answered = connector.request('mess', 'mess.read', { key: 'abc' });
  const call = await hub.message();
  peer.send({ jsonrpc: '2.0', id: call.id, result: { ok: true } });
  assert.deepEqual(await answered, { result: { ok: true } });

  const failed = connector.request('mess', 'mess.read');
  peer.send({ jsonrpc: '2.0', id: (await hub.message()).id,
    error: { code: -32000, message: 'no', data: { status: 404 } } });
  assert.deepEqual(await failed, { status: 404 });

  const unmapped = connector.request('mess', 'mess.read');
  peer.send({ jsonrpc: '2.0', id: (await hub.message()).id, error: { code: -32000, message: 'no' } });
  assert.deepEqual(await unmapped, { status: 502 }, 'an error without a status is a bad gateway');

  assert.deepEqual(await connector.request('mess', 'mess.send', { blob: 'y'.repeat(600 * 1024) }), { status: 503 },
    'a frame larger than the module limit is refused before it is queued');

  // A hub that answers nothing keeps requests outstanding until the connection
  // is lost; then each one settles as unknown rather than waiting for its timer.
  const outstanding = [...Array(64)].map(() => connector.request('mess', 'mess.read'));
  assert.deepEqual(await connector.request('mess', 'mess.read'), { status: 503 },
    'outstanding requests are capped at 64');
  peer.terminate();
  await hub.closed();
  assert.deepEqual(await Promise.all(outstanding), [...Array(64)].map(() => ({ status: 504 })),
    'a lost connection settles every outstanding request as unknown');
  assert.deepEqual(await connector.request('mess', 'mess.read'), { status: 503 },
    'nothing is queued while NOC is unreachable');
  assert.equal(connector.publish('mess', 'sessions.changed', { n: 2 }), false,
    'a lost connection reports the undelivered update to its caller');
  connector.invalidateSessions(); // Silently skipped until NOC is back.

  const next = ready(await handshake(hub));
  await hub.message(); // The readiness answer proves notifications are enabled again.
  connector.invalidateSessions();
  assert.deepEqual(await hub.message(), { jsonrpc: '2.0', method: 'floor.sessionsChanged' },
    'the reconnected channel carries updates again');
  next.send({ jsonrpc: '2.0', id: 'ready', method: 'floor.status' });
  assert.equal((await hub.message()).result.enabled, true);
});
// @relation(RF-SWT-FLOOR-081, scope=range_end)

// @relation(RF-SWT-FLOOR-081, scope=range_start, role=Test)
test('a hub that does not accept notifications receives no live updates', async t => {
  const hub = await stubHub(t, { notifications: false });
  const connector = connectToNoc({ key, port: hub.port }, () => ({ enabled: true, busy: false, halted: false }));
  t.after(() => connector());
  const peer = ready(await handshake(hub));
  await hub.message();
  connector.invalidateSessions();
  assert.equal(connector.publish('mess', 'sessions.changed', { n: 1 }), false);

  // Only the readiness request still travels the channel.
  peer.send({ jsonrpc: '2.0', id: 'noc-1', method: 'floor.status' });
  assert.deepEqual(await hub.message(),
    { jsonrpc: '2.0', id: 'noc-1', result: { enabled: true, busy: false, halted: false } });

  // NOC keeps the connection alive by pinging; a ping rearms the deadline.
  peer.ws.ping();
  await delay(200);
  assert.equal(connector.publish('mess', 'sessions.changed', { n: 3 }), false);
  peer.send({ jsonrpc: '2.0', id: 'noc-2', method: 'floor.status' });
  assert.deepEqual((await hub.message()).result, { enabled: true, busy: false, halted: false },
    'the channel is still live after a ping');
});
// @relation(RF-SWT-FLOOR-081, scope=range_end)

// The operations FLOOR serves on the module channel. The coordinator is reduced
// to the interface `openNocSessions` uses; the session index, the native Pi
// session files and the read receipts are the real ones, under a temporary root.
async function fakeProbePi(t) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-noc-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'pi.mjs');
  const model = { provider: 'loopback', id: 'fixture', contextWindow: 65536, maxTokens: 2048,
    reasoning: false, input: ['text'] };
  await writeFile(executable, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
if (process.env.REFAINERY_PROBE_FILE) {
  const { socket } = JSON.parse(readFileSync(process.env.REFAINERY_PROBE_FILE));
  const client = createConnection(socket, () => client.write(JSON.stringify({ type: 'catalog',
    tools: [{ name: 'fixture_tool', description: 'Offline fixture', parameters: { type: 'object' } },
      { name: 'read', description: 'Saved file reader', parameters: { type: 'object' } },
      { name: 'spawn_agent', description: 'Delegate work', parameters: { type: 'object' } }],
    commands: [{ name: 'skill:fixture-skill', description: 'Offline skill', source: 'skill' }] }) + '\\n'));
  client.on('error', () => process.exit(1));
  client.resume();
}
const model = ${JSON.stringify(model)};
const argv = process.argv.slice(2);
if (argv.includes('--version') && !argv.includes('rpc')) { console.log('1.7.3'); process.exit(0); }
createInterface({ input: process.stdin }).on('line', line => {
  const record = JSON.parse(line);
  const data = record.type === 'get_available_models' ? { models: [model] }
    : record.type === 'get_state' ? { model } : undefined;
  process.stdout.write(JSON.stringify({ type: 'response', id: record.id, success: true, data }) + '\\n');
});
`, { mode: 0o755 });
  await chmod(executable, 0o755);
  return { executable, env: { ...process.env }, version: '1.7.3' };
}

/** The reader slice of the coordinator that the session surface is allowed to use. */
async function coordinator(t, { requests = [], workflow, available = true, followup = true, hosts = true } = {}) {
  const config = join(sandbox, 'config');
  await writeCatalog(config);
  // Only the orchestrator may start a run; the worker stays a delegation target. One
  // agent names its model as text, the other as provider/model, and both are granted
  // a probed tool and a profile skill, so the settings view has to project each shape.
  await writeFile(join(config, 'agents.json'), JSON.stringify({ schemaVersion: 3,
    agents: ['orchestrator', 'worker', 'grantee', 'modelled'], rootAgent: 'orchestrator',
    rootAgents: ['orchestrator'] }));
  await writeFile(join(config, 'agents', 'grantee.yaml'), `schemaVersion: 3
id: grantee
name: Grantee
extends: builtin:agent
instructions: Offline grant fixture.
availableTools: [get_goal, update_goal, read]
skills: [fixture-skill]
allowedAgents: []
model: loopback/fixture
`);
  await writeFile(join(config, 'agents', 'modelled.yaml'), `schemaVersion: 3
id: modelled
name: Modelled
extends: builtin:agent
instructions: Offline model fixture.
availableTools: [get_goal, update_goal, read]
allowedAgents: []
model:
  provider: loopback
  model: fixture
`);
  // A profile skill for the listing Pi would otherwise report.
  await mkdir(join(sandbox, 'pi', 'skills', 'profile-skill'), { recursive: true });
  await writeFile(join(sandbox, 'pi', 'skills', 'profile-skill', 'SKILL.md'),
    '---\nname: profile-skill\ndescription:   A profile   skill.  \n---\n\nBody.\n');
  const { loadAgentConfiguration } = await import('../source/backend/agent-config.ts');
  const agents = await loadAgentConfiguration(join(sandbox, 'config'));
  const pi = await fakeProbePi(t);
  const reads = new SessionReadState();
  const state = { requests, available, workflow, followup, hosts, contextReads: 0 };
  const dispatch = {
    state,
    enabled: () => state.available,
    busy: () => false,
    halted: () => false,
    agents: () => (state.available && state.hosts ? agents : undefined),
    pi: () => (state.available && state.hosts ? pi : undefined),
    followupPi: () => (state.available && state.followup ? pi : undefined),
    sessionReads: () => (state.available ? reads : undefined),
    workflow: id => state.workflow?.(id),
    sessionContext: (requestIds, runIds) => {
      state.contextReads++;
      return { requests: state.requests.filter(row => requestIds.has(row.request.id) || ['queued', 'starting', 'running'].includes(row.status)),
        workflows: new Map([...runIds].flatMap(id => {
          const checkpoint = state.workflow?.(id);
          return checkpoint ? [[id, checkpoint]] : [];
        })) };
    },
    requestStatus: id => state.requests.find(item => item.request.id === id),
  };
  return { dispatch, reads, agents, pi, state };
}

/** A managed run with a child transcript, plus the fixture's managed and desktop sessions. */
async function sessionTree(t, options = {}) {
  const files = await piSessionsFixture(sandbox);
  // An ordinary session whose recorded working directory really exists.
  await writeFile(join(files.directory, 'resumable.jsonl'),
    jsonl({ ...header('resumable'), cwd: sandbox }, message('user', 'q', 'header', 'A saved question')));
  t.after(() => rm(join(files.directory, 'resumable.jsonl'), { force: true }).catch(() => {}));
  const runRoot = join(files.directory, 'run-root.jsonl'), child = join(files.directory, 'child.jsonl');
  const flag = (id, agentId) => entry('custom', `mark-${id}`, null, { customType: 'refainery.session',
    data: { v: 1, sessionId: id, runId: 'run-view', requestId: 'request-view', agentId } });
  await writeFile(runRoot, jsonl(header('run-root'), flag('run-root', 'agent-001'),
    message('user', 'goal', 'mark-run-root', 'Run the  nightly   view  ' + 'x'.repeat(200)),
    message('assistant', 'answer', 'goal', 'Run answer.')));
  await writeFile(child, jsonl(header('child'), flag('child', 'agent-002'),
    message('assistant', 'child-answer', 'mark-child', 'Child answer.')));
  t.after(() => rm(runRoot, { force: true }).catch(() => {}));
  t.after(() => rm(child, { force: true }).catch(() => {}));
  const checkpoint = {
    runId: 'run-view', requestId: 'request-view', objective: 'Run the nightly view', status: 'running',
    agents: [
      { id: 'agent-001', agent: 'orchestrator', parentId: null, sessionId: 'run-root', status: 'running' },
      { id: 'agent-002', agent: 'worker', parentId: 'agent-001', sessionId: 'child', status: 'completed',
        title: 'Inspect  the  fixture', result: { status: 'complete', report: 'Child report.' } },
    ],
    pending: {}, receipts: { 'run-root:call-1': { action: 'spawn_agent', result: { agentID: 'agent-002' } } },
  };
  const request = {
    request: { id: 'request-view', prompt: 'Run the  nightly   view  ' + 'x'.repeat(200),
      rootAgent: 'orchestrator', priority: 'background', receivedAt: '2026-11-29T16:03:00Z' },
    status: 'running', runId: 'run-view', cancelRequested: false, error: null,
    updatedAt: '2026-11-29T16:05:00Z',
  };
  const surface = await coordinator(t, {
    requests: options.hideRequest ? [] : [request],
    workflow: options.hideWorkflow ? undefined : id => (id === 'run-view' ? checkpoint : undefined),
    ...options,
  });
  const invalidations = [];
  const sessions = await openNocSessions(surface.dispatch, () => invalidations.push(invalidations.length));
  t.after(() => sessions.close());
  return { files, sessions, invalidations, surface };
}

const rowFor = (snapshot, sessionId) => snapshot.rows.find(row => row.session.sessionId === sessionId);

// @relation(RF-SWT-FLOOR-082, scope=range_start, role=Test)
test('goal reads reject a changed child before recording anything and isolate the group', async t => {
  const {files,sessions}=await sessionTree(t);
  const first=await sessions.snapshot(), root=rowFor(first,'run-root');
  const read=row=>sessions.operate({op:'read-goal',key:row.session.key,query:`at=${row.goalRevision}`});
  assert.match(root.goalRevision,/^[a-f0-9]{64}$/);
  assert.equal(root.goalRevision,rowFor(first,'child').goalRevision);
  assert.equal(rowFor(first,'desktop').goalRevision,undefined);
  await appendFile(join(files.directory,'child.jsonl'),jsonl(message('assistant','later','new','Another result')));
  await assert.rejects(read(root),{status:409});
  const changed=await sessions.snapshot();
  assert.ok(changed.rows.every(r=>r.session.unread));
  assert.deepEqual(await read(rowFor(changed,'run-root')),{marked:2});
  const after=await sessions.snapshot();
  for (const {session} of after.rows) assert.equal(session.unread,!['run-root','child'].includes(session.sessionId));
  await assert.rejects(read(rowFor(changed,'run-root')),{status:409});
});

test('goal unread restores only the root, preserves the reading position and rejects stale selections', async t => {
  const {sessions,surface,files}=await sessionTree(t);
  const change=(row,op='unread-goal')=>sessions.operate({op,key:row.session.key,query:`at=${row.goalRevision}`});
  const initial=rowFor(await sessions.snapshot(),'run-root');
  await assert.rejects(change(initial),{status:409});
  await change(initial,'read-goal');
  const snapshot=await sessions.snapshot(), root=rowFor(snapshot,'run-root'), child=rowFor(snapshot,'child');
  const before=await surface.reads.get(root.session.key), sibling=await surface.reads.get(child.session.key);
  assert.ok(before.anchor);
  await assert.rejects(change(child),{status:409});
  await assert.rejects(change({...rowFor(snapshot,'desktop'),goalRevision:root.goalRevision}),{status:409});
  assert.deepEqual(await change(root),{marked:1});
  const unread=await sessions.snapshot(), marked=rowFor(unread,'run-root');
  assert.equal(marked.session.unread,true);
  assert.equal(marked.session.readAt,before.readAt);
  assert.equal((await surface.reads.get(root.session.key)).anchor,before.anchor);
  assert.deepEqual(await surface.reads.get(child.session.key),sibling);
  assert.equal(rowFor(unread,'child').session.unread,false);
  await assert.rejects(change(root),{status:409});
  await assert.rejects(change(marked),{status:409});
  assert.deepEqual(await change(marked,'read-goal'),{marked:1});
  const restored=rowFor(await sessions.snapshot(),'run-root');
  assert.equal(restored.session.unread,false);
  await appendFile(join(files.directory,'child.jsonl'),jsonl(message('assistant','later','new','Another result')));
  await assert.rejects(change(restored),{status:409});
  await assert.rejects(change(rowFor(await sessions.snapshot(),'run-root')),{status:409});
  assert.equal(rowFor(await sessions.snapshot(),'run-root').session.unread,false);
});

test('bulk read leaves acknowledged goals stable for a queued unread and preserves their anchors', async t => {
  const {sessions,surface}=await sessionTree(t);
  const root=rowFor(await sessions.snapshot(),'run-root');
  await sessions.operate({op:'read-goal',key:root.session.key,query:`at=${root.goalRevision}`});
  const read=rowFor(await sessions.snapshot(),'run-root'), receipt=await surface.reads.get(root.session.key);
  assert.deepEqual(await sessions.operate({op:'read'}),{marked:5});
  const after=await sessions.snapshot();
  assert.ok(after.rows.every(r=>!r.session.unread));
  assert.deepEqual(await surface.reads.get(root.session.key),receipt);
  assert.equal(rowFor(after,'run-root').goalRevision,read.goalRevision);
  assert.deepEqual(await sessions.operate({op:'unread-goal',key:read.session.key,query:`at=${read.goalRevision}`}),{marked:1});
});

test('the session snapshot projects native rows, run grouping and active goals for NOC', async t => {
  const { files, sessions, surface } = await sessionTree(t);
  const snapshot = await sessions.snapshot();
  assert.equal(surface.state.contextReads, 1, 'one batched context read for the whole snapshot');
  assert.deepEqual(snapshot.rows.map(row => row.session.sessionId).sort(),
    ['child', 'desktop', 'managed', 'resumable', 'run-root']);

  const root = rowFor(snapshot, 'run-root'), child = rowFor(snapshot, 'child');
  assert.equal(root.session.managed.runId, 'run-view');
  assert.equal(root.session.managed.isRoot, true, 'the checkpoint decides which member leads the run');
  assert.equal(child.session.managed.parentKey, root.session.key, 'a child groups under its orchestrator row');
  assert.equal(child.session.managed.depth, 1);
  assert.equal(child.session.managed.kind, 'worker');
  assert.deepEqual(root.session.managed.run, { objective: 'Run the nightly view', agent: 'orchestrator',
    spawned: 1, done: 1, failed: 0, blocked: 0, interrupted: 0, active: 0 });
  assert.equal(JSON.stringify(snapshot).includes('sessionFile'), false);

  // Goal-card context comes from the request record, never from the transcript.
  assert.deepEqual(root.session.job, { status: 'running', cancelRequested: false, error: null,
    rootAgent: 'orchestrator', priority: 'background', receivedAt: '2026-11-29T16:03:00Z',
    updatedAt: '2026-11-29T16:05:00Z' });
  assert.deepEqual(child.session.job, root.session.job,
    'every member of the run reports the same saved request state');
  assert.equal(rowFor(snapshot, 'desktop').session.job, undefined,
    'an ordinary session has no goal card, only the run members do');

  // Unread until the receipt revision matches the indexed transcript revision.
  assert(snapshot.rows.every(row => row.session.unread && typeof row.revision === 'string'
    && row.session.readAt === null), 'nothing has been read yet');
  assert.equal(Object.hasOwn(rowFor(snapshot, 'managed').session, 'revision'), false,
    'the internal transcript revision stays internal');

  assert.deepEqual(snapshot.requests, [{ id: 'request-view',
    title: ('Run the nightly view ' + 'x'.repeat(200)).slice(0, 180), rootAgent: 'orchestrator',
    priority: 'background', status: 'running', runId: 'run-view', cancelRequested: false }]);
  assert.equal(snapshot.requests[0].title.length, 180);
  assert.equal(JSON.stringify(snapshot.requests).includes('x'.repeat(181)), false,
    'the active-goal projection carries a bounded title, never the whole goal');
  assert.equal('prompt' in snapshot.requests[0], false);

  // Marking the list read makes the rows read; a later saved revision makes them
  // unread again, and a removed session loses its receipt.
  assert.deepEqual(await sessions.operate({ op: 'read' }), { marked: 5 });
  const read = await sessions.snapshot();
  assert(read.rows.every(row => !row.session.unread && typeof row.session.readAt === 'number'));
  await appendFile(files.managed, jsonl(message('assistant', 'later', 'new', 'Saved after the receipt')));
  const changed = await sessions.snapshot();
  assert.equal(rowFor(changed, 'managed').session.unread, true, 'a later revision is unread again');
  assert.notDeepEqual(rowFor(changed, 'managed').revision, rowFor(read, 'managed').revision);

  await rm(files.desktop);
  const pruned = await poll(async () => {
    const next = await sessions.snapshot();
    const ids = next.rows.map(row => row.session.sessionId);
    return ids.includes('desktop') || (await surface.reads.all()).has('desktop') ? false : next;
  });
  assert.deepEqual(pruned.rows.map(row => row.session.sessionId).sort(),
    ['child', 'managed', 'resumable', 'run-root']);
  assert.equal((await sessions.operate({ op: 'read', key: rowFor(pruned, 'managed').session.key })).marked, 1);
});
// @relation(RF-SWT-FLOOR-082, scope=range_end)

// @relation(RF-SWT-FLOOR-082, scope=range_start, role=Test)
test('a session snapshot reports unavailable instead of an empty view when FLOOR cannot serve it', async t => {
  const { sessions, surface } = await sessionTree(t);
  surface.state.available = false;
  await assert.rejects(sessions.snapshot(),
    (error) => error instanceof PiSessionError && error.status === 503);
  await assert.rejects(sessions.operate({ op: 'detail', key: 'a'.repeat(64) }),
    (error) => error instanceof PiSessionError && error.status === 503);
  await assert.rejects(sessions.operate({ op: 'config' }),
    (error) => error instanceof PiSessionError && error.status === 503);

  // A coordinator without durable receipt storage cannot serve sessions at all.
  const withoutReceipts = await coordinator(t, { available: false });
  await assert.rejects(openNocSessions(withoutReceipts.dispatch, () => {}),
    (error) => error instanceof PiSessionError && error.status === 503);

  // Losing the host configuration and Pi only takes the settings view away.
  const hostless = await coordinator(t, { hosts: false });
  const hostlessSessions = await openNocSessions(hostless.dispatch, () => {});
  t.after(() => hostlessSessions.close());
  await assert.rejects(hostlessSessions.operate({ op: 'config' }),
    (error) => error instanceof PiSessionError && error.status === 503);
  assert((await hostlessSessions.operate({ op: 'read' })).marked >= 1,
    'reading transcripts does not need the agent configuration');
});
// @relation(RF-SWT-FLOOR-082, scope=range_end)

// @relation(RF-SWT-FLOOR-083, scope=range_start, role=Test)
test('session operations refuse bad selection, filters and content before any Pi work', async t => {
  const { sessions, invalidations } = await sessionTree(t);
  const key = (await sessions.snapshot()).rows.find(row => !row.session.managed).session.key;
  const invalid = (params) => sessions.operate(params).then(
    () => assert.fail(`expected a refusal for ${JSON.stringify(params)}`),
    error => assert.deepEqual([error.constructor.name, error.status], ['PiSessionError', 400]));

  for (const bad of [undefined, null, 'x', 7, [], {}, { op: 7 }, { op: 'detail' }, { key },
    { op: 'detail', key: 'not-a-session-key' }, { op: 'detail', key: 7 },
    { op: 'detail', key, query: 'tier=5' }, { op: 'detail', key, query: 'offset=-1' },
    { op: 'detail', key, query: 'order=sideways' }, { op: 'detail', key, query: 'errors=2' },
    { op: 'detail', key, query: 'usage=2' }, { op: 'detail', key, query: 'tip=0' },
    { op: 'detail', key, query: 'offset=0&after=cursor-1' }, { op: 'detail', key, query: 'after=&tip=1' },
    { op: 'detail', key, query: 'unknown=1' }, { op: 'detail', key, query: 'offset=1&offset=2' },
    { op: 'detail', key, query: `${'a'.repeat(4096)}=1` }, { op: 'responses', key, query: 'offset=x' },
    { op: 'prompt', key, query: 'x=1', prompt: 'hello' }]) await invalid(bad);
  for (const prompt of [undefined, null, '', '   ', 7, {}, ['text']]) {
    await invalid({ op: 'prompt', key, prompt });
  }

  assert.deepEqual(invalidations, [], 'a refusal does not invalidate anyone’s view');

  // A well-formed operation on a key with no native file is a definite 404.
  await assert.rejects(sessions.operate({ op: 'detail', key: 'f'.repeat(64) }),
    (error) => error instanceof PiSessionError && error.status === 404);
  // A prompt needs a resumable native target; run sessions never take one.
  const managed = (await sessions.snapshot()).rows.find(row => row.session.managed).session.key;
  await assert.rejects(sessions.operate({ op: 'prompt', key: managed, prompt: 'continue' }),
    /do not accept follow-ups/);
});
// @relation(RF-SWT-FLOOR-083, scope=range_end)

// @relation(RF-SWT-FLOOR-083, scope=range_start, role=Test)
test('detail, statistics and usage operations answer from the native transcript', async t => {
  const { sessions } = await sessionTree(t);
  const snapshot = await sessions.snapshot();
  const managedKey = rowFor(snapshot, 'managed').session.key;
  const desktopKey = rowFor(snapshot, 'desktop').session.key;

  assert.deepEqual(await sessions.operate({ op: 'read', key: 'f'.repeat(64) }).catch(error => error.status), 404,
    'marking an unknown session read is a definite not-found');

  const detail = await sessions.operate({ op: 'detail', key: managedKey, query: 'tier=2&errors=1' });
  assert.equal(detail.summary.key, managedKey);
  assert.equal(Object.hasOwn(detail.summary, 'revision'), false);
  assert.match(JSON.stringify(detail.entries), /Latest reply/);
  assert.equal(detail.job, null, 'a run session without a request binding reports no goal state');
  assert.equal(detail.followup, null, 'a managed session offers no follow-up composer');
  assert.equal(detail.summary.managed.isRoot, true, 'detail keeps the run grouping hint of the list');

  const rootDetail = await sessions.operate({ op: 'detail', key: rowFor(snapshot, 'run-root').session.key });
  assert.deepEqual(rootDetail.job, { status: 'running', cancelRequested: false },
    'detail reports the request state of its own managed session');

  // Filters are validated, then applied: a shallow tier omits conversational text.
  const shallow = await sessions.operate({ op: 'detail', key: desktopKey, query: 'tier=1' });
  assert.equal(JSON.stringify(shallow.entries).includes('Desktop conversation'), false);
  const deep = await sessions.operate({ op: 'detail', key: managedKey, query: 'tier=4&order=desc&usage=1' });
  assert(JSON.stringify(deep.entries).length > JSON.stringify(detail.entries).length,
    'a deeper tier serializes more of the saved transcript');
  // A saved alternate branch is readable by its tip without writing the file.
  const tips = detail.tips;
  assert(tips.length >= 2, 'the fixture session is branched');
  const alternate = tips.find(choice => choice.line !== detail.tip);
  const branched = await sessions.operate({ op: 'detail', key: managedKey,
    query: `tier=4&tip=${alternate.line}` });
  assert.match(JSON.stringify(branched.entries), /Alternative reply/);
  const resumable = rowFor(snapshot, 'resumable').session.key;
  const resumed = await sessions.operate({ op: 'detail', key: resumable });
  assert.equal(resumed.followup, 'idle', 'an ordinary session can take a follow-up');

  const statistics = await sessions.operate({ op: 'statistics', key: desktopKey });
  assert.equal(typeof statistics.revision, 'string');
  assert.equal(typeof statistics.toolCalls, 'number');
  assert(Array.isArray(statistics.byTool) && Array.isArray(statistics.byModel));

  const usage = await sessions.operate({ op: 'responses', key: desktopKey, query: 'offset=0' });
  assert.deepEqual(Object.keys(usage).sort(), ['nextOffset', 'responses', 'revision']);
  assert.deepEqual(usage.responses, [], 'the fixture desktop session recorded no assistant usage');
  assert.equal(usage.nextOffset, null);
  assert.deepEqual(Object.keys(await sessions.operate({ op: 'responses', key: managedKey })).sort(),
    ['nextOffset', 'responses', 'revision']);

  // Detail of a child keeps the grouping the list gave it.
  const childDetail = await sessions.operate({ op: 'detail', key: rowFor(snapshot, 'child').session.key });
  assert.equal(childDetail.summary.managed.parentKey, rowFor(snapshot, 'run-root').session.key);
});
// @relation(RF-SWT-FLOOR-083, scope=range_end)

// @relation(RF-SWT-NOC-034, scope=range_start, role=Test)
test('detail keeps a terminal outcome outside transcript tiers without promoting recoverable failures', async t => {
  const { sessions, files, surface } = await sessionTree(t);
  const snapshot = await sessions.snapshot();
  const root = rowFor(snapshot, 'run-root').session.key;
  const child = rowFor(snapshot, 'child').session.key;
  const desktop = rowFor(snapshot, 'desktop').session.key;
  const detail = (key, query = 'tier=1&errors=0') => sessions.operate({ op: 'detail', key, query });
  const fail = (id, parent) => entry('message', id, parent, { message: { role: 'assistant', stopReason: 'error',
    errorMessage: 'Response invalid', content: [{ type: 'thinking', thinking: 'Hidden failure reasoning' }] } });
  const tool = entry('message', 'bad-tool', 'answer', { message: { role: 'toolResult', toolName: 'fixture', isError: true,
    content: [{ type: 'text', text: 'Recoverable tool failure' }] } });
  await appendFile(join(files.directory, 'run-root.jsonl'), jsonl(tool, fail('bad-response', 'bad-tool')));
  const active = await detail(root);
  assert.equal(active.outcome, undefined, 'a response error while the run is active is not a terminal outcome');
  assert.doesNotMatch(JSON.stringify(active.entries), /Recoverable tool failure|Response invalid|Hidden failure reasoning/);
  assert.doesNotMatch(JSON.stringify((await detail(root, 'tier=3&errors=0')).entries), /Recoverable tool failure/);
  assert.match(JSON.stringify((await detail(root, 'tier=3&errors=1')).entries), /Recoverable tool failure/);
  surface.state.requests[0].status = 'failed';
  const failed = await detail(root, `tier=1&errors=0&after=${active.cursor}`);
  assert.deepEqual(failed.entries, [], 'a status-only delta needs no new transcript cards');
  assert.deepEqual(failed.outcome, { title: 'Session failed', reason: 'Response invalid', status: 'failed' });
  assert.deepEqual((await detail(root, 'tier=2&errors=0')).outcome, failed.outcome);
  assert.equal((await detail(child)).outcome, undefined, 'a sibling does not inherit the parent failure');
  surface.state.requests[0].status = 'cancelled';
  assert.deepEqual((await detail(root)).outcome, { title: 'Session cancelled', status: 'cancelled' });
  await appendFile(join(files.directory, 'run-root.jsonl'), jsonl(message('user', 'unfinished-retry', 'bad-response', 'Try again')));
  surface.state.requests[0].status = 'failed';
  assert.deepEqual((await detail(root)).outcome, { title: 'Session failed', status: 'failed' },
    'a failure without a saved explanation does not reuse the superseded response error or invent a reason');
  surface.state.requests[0].error = 'Pi exited before saving a reply';
  assert.deepEqual((await detail(root)).outcome,
    { title: 'Session failed', reason: 'Pi exited before saving a reply', status: 'failed' });

  await appendFile(files.desktop, jsonl(fail('old-failure', 'ask'), message('assistant', 'recover', 'old-failure', 'Recovered')));
  const recovered = await detail(desktop);
  assert.equal(recovered.outcome, undefined);
  assert.match(JSON.stringify((await detail(desktop, 'tier=3&errors=0')).entries), /Response invalid/);
  const failedTip = recovered.tip - 1;
  assert.deepEqual((await detail(desktop, `tier=1&errors=0&tip=${failedTip}`)).outcome,
    { title: 'Response failed', reason: 'Response invalid' });
  await appendFile(files.desktop, jsonl(fail('last-failure', 'recover')));
  assert.deepEqual((await detail(desktop)).outcome, { title: 'Response failed', reason: 'Response invalid' });
  await appendFile(files.desktop, jsonl(message('user', 'new-try', 'last-failure', 'Retry'),
    entry('message', 'limit', 'new-try', { message: { role: 'assistant', stopReason: 'length' } })));
  assert.deepEqual((await detail(desktop)).outcome, { title: 'Response limit reached' });
  await appendFile(files.desktop, jsonl(message('user', 'try-again', 'limit', 'Continue'),
    entry('message', 'abort', 'try-again', { message: { role: 'assistant', stopReason: 'aborted' } })));
  assert.deepEqual((await detail(desktop)).outcome, { title: 'Response aborted' });
});

// @relation(RF-SWT-NOC-034, scope=range_end)

// @relation(RF-SWT-FLOOR-084, scope=range_start, role=Test)
test('the active configuration is shaped for the settings view', async t => {
  const { sessions } = await sessionTree(t);
  // The catalog is measured by a real Pi child process, and production reports an
  // absent catalog rather than failing the view whenever a probe cannot be completed
  // (asserted by the next test). Only the process start is outside the fixture's
  // control, so the settings view is re-read within a bounded window; the
  // projection below is still required to come from a real probe.
  let config = await sessions.operate({ op: 'config' });
  for (let attempt = 0; !config.pi.catalog && attempt < 5; attempt += 1) {
    await delay(200);
    config = await sessions.operate({ op: 'config' });
  }
  assert.equal(config.rootAgent, 'orchestrator');
  assert.equal(config.toolCatalogVersion, 'refainery-tools-v21');
  assert.equal(config.pi.version, '1.7.3');
  assert.equal(typeof config.pi.catalog.probedAt, 'number');
  assert.deepEqual(config.agents.map(agent => agent.id), ['orchestrator', 'worker', 'grantee', 'modelled']);
  assert.deepEqual(config.agents.map(agent => agent.root), [true, false, false, false],
    'only the configured root agents are offered');
  assert.deepEqual(config.agents[0].allowedAgents, ['worker']);
  assert.equal(config.agents[1].skills, null, 'an unbounded grant is reported as such');
  assert(config.agents[1].availableTools.includes('bash'));
  const models = Object.fromEntries(config.agents.map(agent => [agent.id, agent.model]));
  assert.equal(models.orchestrator, null, 'an agent with no configured model says so');
  assert.equal(models.grantee, 'loopback/fixture');
  assert.equal(models.modelled, 'loopback/fixture', 'a provider/model pair is projected as one label');
  const probed = config.tools.map(tool => tool.name);
  assert(probed.includes('fixture_tool'), 'the probed catalog is reported');
  assert.deepEqual(config.tools.find(tool => tool.name === 'spawn_agent').grantedBy, ['orchestrator'],
    'each tool names the agents granted to use it');
  assert.deepEqual(config.tools.find(tool => tool.name === 'fixture_tool').grantedBy, [],
    'a tool no agent is granted is still listed, ungranted');
  assert.deepEqual(config.skills.map(skill => skill.invocation), ['/skill:fixture-skill']);
  assert.deepEqual(config.skills[0].grantedBy, ['grantee']);

  for (const query of ['refresh=1','refresh='])
    await assert.rejects(sessions.operate({ op: 'config', query }), { status: 400 });
  assert.deepEqual((await sessions.operate({ op: 'config' })).pi.catalog, config.pi.catalog);
});
// @relation(RF-SWT-FLOOR-084, scope=range_end)

// @relation(RF-SWT-FLOOR-084, scope=range_start, role=Test)
test('a Pi that cannot report its catalog still yields the agent configuration', async t => {
  const surface = await coordinator(t);
  const dir = await mkdtemp(join(tmpdir(), 'refainery-noc-nopi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dead = join(dir, 'pi.mjs');
  await writeFile(dead, '#!/usr/bin/env node\nprocess.exit(1);\n', { mode: 0o755 });
  await chmod(dead, 0o755);
  surface.state.piOverride = { executable: dead, env: {}, version: '0.0.0' };
  surface.dispatch.pi = () => surface.state.piOverride;
  surface.dispatch.followupPi = () => surface.state.piOverride;
  const sessions = await openNocSessions(surface.dispatch, () => {});
  t.after(() => sessions.close());
  const config = await sessions.operate({ op: 'config' });
  assert.equal(config.pi.catalog, null, 'no probe result is reported as absent, never invented');
  assert.equal(config.tools, null);
  assert.deepEqual(config.agents.map(agent => agent.id), ['orchestrator', 'worker', 'grantee', 'modelled']);
  assert.deepEqual(config.skills, [{ name: 'profile-skill', description: 'A profile skill.',
    invocation: '/skill:profile-skill', source: 'profile', scope: 'unknown', origin: 'unknown',
    grantedBy: [] }], 'the settings view falls back to the skills in the Pi profile');
});
// @relation(RF-SWT-FLOOR-084, scope=range_end)

// @relation(RF-SWT-FLOOR-085, scope=range_start, role=Test)
test('a follow-up is accepted for an ordinary session and refused when Pi is not available', async t => {
  const { sessions, invalidations, surface } = await sessionTree(t);
  const snapshot = await sessions.snapshot();
  const resumable = rowFor(snapshot, 'resumable').session.key;

  surface.state.followup = false;
  await assert.rejects(sessions.operate({ op: 'prompt', key: resumable, prompt: 'keep going' }),
    (error) => error instanceof PiSessionError && error.status === 503,
    'no follow-up is accepted without a host Pi to run it');
  surface.state.followup = true;

  assert.deepEqual(await sessions.operate({ op: 'prompt', key: resumable, prompt: 'keep going' }),
    { accepted: true });
  assert(invalidations.length >= 1, 'a started follow-up invalidates the shared view');
  assert.equal((await sessions.operate({ op: 'detail', key: resumable })).followup, 'running');
});
// @relation(RF-SWT-FLOOR-085, scope=range_end)

// @relation(RF-SWT-FLOOR-085, scope=range_start, role=Test)
test('session monitoring runs only while NOC is watching', async t => {
  const { files, sessions, invalidations } = await sessionTree(t);

  // Monitoring off: a saved change does not invalidate anyone's view.
  await appendFile(files.desktop, jsonl(message('assistant', 'unwatched', 'ask', 'Saved while unwatched')));
  await delay(300);
  assert.deepEqual(invalidations, [], 'no watcher runs while NOC is not watching');

  sessions.monitor(true);
  await appendFile(files.desktop, jsonl(message('assistant', 'watched', 'unwatched', 'Saved while watched')));
  await poll(() => invalidations.length ? invalidations.length : false);
  assert(invalidations.length >= 1, 'a saved transcript update invalidates the shared view');
  assert(await sessions.snapshot().then(snapshot =>
    snapshot.rows.some(row => row.session.sessionId === 'desktop')), 'the snapshot reflects the saved change');

  sessions.monitor(false);
  const seen = invalidations.length;
  await appendFile(files.desktop, jsonl(message('assistant', 'after', 'watched', 'Saved after watching stopped')));
  await delay(300);
  assert.equal(invalidations.length, seen, 'closing the last viewer stops the background watch');

  // Pi creates its session directory lazily; a missing one is retried, not fatal.
  await rm(join(sandbox, 'sessions'), { recursive: true, force: true });
  sessions.monitor(true);
  sessions.monitor(false);
  assert.ok(true, 'a missing Pi session root does not break monitoring');
});
// @relation(RF-SWT-FLOOR-085, scope=range_end)
