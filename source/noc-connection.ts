import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import WebSocket from 'ws';

const protocol = 'refainery.module.v1';

export async function loadNocConfig(env = process.env) {
  const path = env.REFAINERY_FLOOR_MODULE_KEY_FILE;
  const port = Number(env.REFAINERY_NOC_MODULE_PORT ?? 8011);
  if (!path || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Headless FLOOR requires a module key file and a valid NOC module port.');
  }
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 65) throw new Error();
      const buffer = Buffer.alloc(66);
      const { bytesRead } = await file.read(buffer);
      const key = buffer.subarray(0, bytesRead).toString('utf8').replace(/\n$/, '');
      if (!/^[a-f0-9]{64}$/.test(key)) throw new Error();
      return { key, port };
    } finally { await file.close(); }
  } catch { throw new Error('FLOOR module key must be a private, owned file containing 64 lowercase hex digits.'); }
}

interface FloorStatus { enabled: boolean; busy: boolean; halted: boolean }

/** Reconnect without restarting or stopping FLOOR's coordinator. */
export function connectToNoc({ key, port }: Awaited<ReturnType<typeof loadNocConfig>>, status: () => FloorStatus) {
  let stopped = false;
  let retry: NodeJS.Timeout | undefined;
  let socket: WebSocket | undefined;
  function connect() {
    const peer = new WebSocket(`ws://127.0.0.1:${port}/modules/floor`, protocol, {
      headers: { Authorization: `Bearer ${key}` }, handshakeTimeout: 3000,
      maxPayload: 4096, perMessageDeflate: false,
    });
    socket = peer;
    let registered = false;
    const handshake = setTimeout(() => peer.terminate(), 3000);
    let heartbeat: NodeJS.Timeout | undefined;
    function armHeartbeat() {
      clearTimeout(heartbeat);
      heartbeat = setTimeout(() => peer.terminate(), 15000);
    }
    peer.on('ping', armHeartbeat);
    peer.on('error', () => peer.terminate());
    peer.on('open', () => {
      armHeartbeat();
      peer.send(JSON.stringify({ jsonrpc: '2.0', id: 'floor-register', method: 'noc.register' }));
    });
    peer.on('message', (raw, binary) => {
      let message;
      try { if (!binary) message = JSON.parse(raw.toString()); } catch { /* Reject malformed messages. */ }
      if (!message || message.jsonrpc !== '2.0') { peer.terminate(); return; }
      if (!registered) {
        if (message.id !== 'floor-register' || message.result?.registered !== true) { peer.terminate(); return; }
        registered = true;
        clearTimeout(handshake);
        return;
      }
      if (typeof message.id !== 'string' || typeof message.method !== 'string') { peer.terminate(); return; }
      const reply = { jsonrpc: '2.0', id: message.id };
      if (message.method !== 'floor.status') {
        peer.send(JSON.stringify({ ...reply, error: { code: -32601, message: 'Method not found' } }));
      } else if (Object.hasOwn(message, 'params')) {
        peer.send(JSON.stringify({ ...reply, error: { code: -32602, message: 'Invalid params' } }));
      } else {
        peer.send(JSON.stringify({ ...reply, result: status() }));
      }
    });
    peer.on('close', () => {
      clearTimeout(handshake);
      clearTimeout(heartbeat);
      socket = undefined;
      if (!stopped) retry = setTimeout(connect, 1000);
    });
  }
  connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    socket?.terminate();
  };
}
