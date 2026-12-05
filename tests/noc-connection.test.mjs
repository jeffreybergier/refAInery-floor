// FLOOR's side of the NOC module interface: the key-file gate, the versioned
// registration handshake, readiness reporting, and reconnecting after the hub
// drops it without disturbing the running coordinator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { connectToNoc, loadNocConfig } from '../source/noc-connection.ts';

const protocol = 'refainery.module.v2';
const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

async function keyFile(t, contents, mode = 0o600) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-floor-key-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'floor.key');
  await writeFile(path, contents, { mode });
  await chmod(path, mode);
  return { dir, path };
}

test('the module key gate requires a private, owned, hex key', async t => {
  const load = (file, port = '8011') => loadNocConfig({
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
  assert.deepEqual(await load(path), { key, port: 8011 });
});

function queue() {
  const items = [], waiters = [];
  return {
    push: value => waiters.length ? waiters.shift()(value) : void items.push(value),
    next: () => items.length ? Promise.resolve(items.shift()) : new Promise(resolve => waiters.push(resolve)),
  };
}

/** Minimal NOC hub for the FLOOR-side contract, independent of the NOC repository. */
async function stubHub(t, { port = 0 } = {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port });
  const peers = queue(), messages = queue(), closed = queue();
  server.on('connection', (ws, request) => {
    if (request.headers.authorization !== `Bearer ${key}` || ws.protocol !== protocol) { ws.terminate(); return; }
    peers.push({ ws, send: value => ws.send(JSON.stringify(value)) });
    ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
    ws.on('close', () => closed.push());
  });
  await once(server, 'listening');
  let closedServer = false;
  const hub = {
    port: server.address().port,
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
  peer.send({ jsonrpc: '2.0', id: registration.id,
    ...(refuse ? { error: refuse } : { result: { registered: true } }) });
  return peer;
}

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

test('FLOOR refuses a hub that rejects its module protocol and keeps retrying', async t => {
  const hub = await stubHub(t);
  const stop = connectToNoc({ key, port: hub.port }, () => ({ enabled: true, busy: false, halted: false }));
  t.after(stop);
  await handshake(hub, { code: -32600, message: 'Unsupported module protocol' });
  await hub.closed();
  const retry = await handshake(hub, { code: -32600, message: 'Unsupported module protocol' });
  assert.equal(retry.ws.protocol, protocol, 'the retry still offers the module protocol');
});

test('FLOOR abandons a hub that never completes registration and retries', async t => {
  const hub = await stubHub(t);
  const stop = connectToNoc({ key, port: hub.port }, () => ({ enabled: true, busy: false, halted: false }));
  t.after(stop);
  await hub.peer();
  await hub.message(); // The registration arrives and is deliberately never answered.
  await hub.closed();
  const peer = await handshake(hub);
  peer.send({ jsonrpc: '2.0', id: 'noc-1', method: 'floor.status' });
  assert.deepEqual((await hub.message()).result, { enabled: true, busy: false, halted: false });
}, { timeout: 15_000 });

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
