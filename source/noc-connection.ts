import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import WebSocket from 'ws';
import { PiSessionError } from './backend/pi-session-index.ts';
import { SubmissionError, WorkerPreflightSubmissionError } from './backend/web-dispatch.ts';

const protocol = 'refainery.module.v2';

// @relation(RF-SW-FLOOR-098, scope=range_start, role=Implementation)
export async function loadNocConfig(env = process.env) {
  const path = env.REFAINERY_FLOOR_MODULE_KEY_FILE;
  const port = Number(env.REFAINERY_NOC_MODULE_PORT ?? 8001);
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
// @relation(RF-SW-FLOOR-098, scope=range_end)

interface FloorStatus { enabled: boolean; busy: boolean; halted: boolean }

/** Reconnect without restarting or stopping FLOOR's coordinator. */
export function connectToNoc({ key, port }: Awaited<ReturnType<typeof loadNocConfig>>, status: () => FloorStatus,
  operations: Record<string, (params: unknown) => unknown> = {},
  hooks: { onEvent?: (event: { from: string; name: string; data: unknown }) => void; onDisconnect?: () => void } = {}) {
  let stopped = false;
  let retry: NodeJS.Timeout | undefined;
  let socket: WebSocket | undefined;
  let online = false, notifications = false, sequence = 0;
  const pending = new Map<string, (reply: { result?: unknown; status?: number }) => void>();
  // @relation(RF-SW-FLOOR-099, scope=range_start, role=Implementation)
  function send(frame: object) {
    if (!online || socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount >= 512 * 1024) return false;
    const wire = JSON.stringify({ jsonrpc: '2.0', ...frame });
    if (Buffer.byteLength(wire) > 512 * 1024) return false;
    socket.send(wire);
    return true;
  }
  // @relation(RF-SW-FLOOR-099, scope=range_end)
  // @relation(RF-SW-FLOOR-098, scope=range_start, role=Implementation)
  function connect() {
    const peer = new WebSocket(`ws://127.0.0.1:${port}/modules/floor`, protocol, {
      headers: { Authorization: `Bearer ${key}` }, handshakeTimeout: 3000,
      maxPayload: 32 * 1024 * 1024, perMessageDeflate: false,
    });
    socket = peer;
    let registered = false;
    const handshake = setTimeout(() => peer.terminate(), 3000);
  // @relation(RF-SW-FLOOR-098, scope=range_end)
    // @relation(RF-SW-FLOOR-101, scope=range_start, role=Implementation)
    let heartbeat: NodeJS.Timeout | undefined;
    function armHeartbeat() {
      clearTimeout(heartbeat);
      heartbeat = setTimeout(() => peer.terminate(), 15000);
    }
    peer.on('ping', armHeartbeat);
    peer.on('error', () => peer.terminate());
    // @relation(RF-SW-FLOOR-101, scope=range_end)
    // @relation(RF-SW-FLOOR-098, scope=range_start, role=Implementation)
    peer.on('open', () => {
      armHeartbeat();
      peer.send(JSON.stringify({ jsonrpc: '2.0', id: 'floor-register', method: 'noc.register' }));
    });
    // @relation(RF-SW-FLOOR-098, scope=range_end)
    // @relation(RF-SW-FLOOR-099, scope=range_start, role=Implementation)
    peer.on('message', (raw, binary) => {
      let message;
      try { if (!binary) message = JSON.parse(raw.toString()); } catch { /* Reject malformed messages. */ }
      if (!message || message.jsonrpc !== '2.0' ||
          (typeof message.method === 'string' && Buffer.isBuffer(raw) && raw.length > 512 * 1024)) {
        peer.terminate(); return;
      }
    // @relation(RF-SW-FLOOR-099, scope=range_end)
      // @relation(RF-SW-FLOOR-098, scope=range_start, role=Implementation)
      if (!registered) {
        if (message.id !== 'floor-register' || message.result?.registered !== true) { peer.terminate(); return; }
        registered = online = true;
        notifications = message.result.notifications === true;
        clearTimeout(handshake);
        return;
      }
      // @relation(RF-SW-FLOOR-098, scope=range_end)
      // @relation(RF-SW-FLOOR-102, scope=range_start, role=Implementation)
      if (!Object.hasOwn(message, 'id') && message.method === 'noc.event') {
        const { from, name, data } = message.params ?? {};
        if (typeof from !== 'string' || typeof name !== 'string') { peer.terminate(); return; }
        hooks.onEvent?.({ from, name, data });
        return;
      }
      // @relation(RF-SW-FLOOR-102, scope=range_end)
      // @relation(RF-SW-FLOOR-099, scope=range_start, role=Implementation)
      if (typeof message.id !== 'string') { peer.terminate(); return; }
      if (typeof message.method !== 'string') {
        const finish = pending.get(message.id);
        if (finish) finish('result' in message ? { result: message.result } : { status: message.error?.data?.status ?? 502 });
        return;
      }
      // @relation(RF-SW-FLOOR-099, scope=range_end)
      // @relation(RF-SW-FLOOR-100, scope=range_start, role=Implementation)
      const reply = { jsonrpc: '2.0', id: message.id };
      const send = (body: object) => {
        if (peer.readyState !== WebSocket.OPEN) return;
        const frame = JSON.stringify({ ...reply, ...body });
        peer.send(Buffer.byteLength(frame) <= 32 * 1024 * 1024 ? frame : JSON.stringify({ ...reply,
          error: { code: -32000, message: 'FLOOR response is too large', data: { status: 503 } } }));
      };
      if (message.method === 'floor.status') {
        send(Object.hasOwn(message, 'params') ? { error: { code: -32602, message: 'Invalid params' } } : { result: status() });
      } else if (!Object.hasOwn(operations, message.method)) {
        send({ error: { code: -32601, message: 'Method not found' } });
      // @relation(RF-SW-FLOOR-100, scope=range_end)
      // @relation(RF-SW-FLOOR-100, scope=range_start, role=Implementation)
      } else {
        const operation = operations[message.method]!;
        void Promise.resolve().then(() => operation(message.params)).then(result => send({ result }), (error: unknown) => {
          const status = typeof error === 'object' && error && 'status' in error ? error.status : 500;
          const detail = (message.method === 'floor.sessionOperation' &&
            (error instanceof PiSessionError || error instanceof SubmissionError)) ||
            (message.method === 'floor.submit' && error instanceof WorkerPreflightSubmissionError) ? error.message : undefined;
          send({ error: { code: status === 400 ? -32602 : -32000, message: 'FLOOR operation failed',
            data: { status: [400, 404, 409, 503, 504].includes(Number(status)) ? status : 500, detail } } });
        });
      }
      // @relation(RF-SW-FLOOR-100, scope=range_end)
    });
    // @relation(RF-SW-FLOOR-101, scope=range_start, role=Implementation)
    peer.on('close', () => {
      clearTimeout(handshake);
      clearTimeout(heartbeat);
      socket = undefined;
      online = notifications = false;
      if (registered) hooks.onDisconnect?.();
      for (const finish of pending.values()) finish({ status: 504 });
      if (!stopped) retry = setTimeout(connect, 1000);
    // @relation(RF-SW-FLOOR-101, scope=range_end)
    });
  }
  // @relation(RF-SW-FLOOR-101, scope=range_start, role=Implementation)
  connect();
  return Object.assign(() => {
    stopped = true;
    online = false;
    clearTimeout(retry);
    socket?.terminate();
  }, {
  // @relation(RF-SW-FLOOR-101, scope=range_end)
    // @relation(RF-SW-FLOOR-102, scope=range_start, role=Implementation)
    invalidateSessions() { if (notifications) send({ method: 'floor.sessionsChanged' }); },
    publish(to: string, name: string, data: unknown) {
      return notifications && send({ method: 'noc.publish', params: { to, name, data } });
    },
    // @relation(RF-SW-FLOOR-102, scope=range_end)
    // @relation(RF-SW-FLOOR-099, scope=range_start, role=Implementation)
    request(to: string, method: string, params?: unknown) {
      if (pending.size >= 64) return Promise.resolve({ status: 503 });
      return new Promise<{ result?: unknown; status?: number }>(resolve => {
        const id = `floor-${++sequence}`;
        const finish = (reply: { result?: unknown; status?: number }) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(reply);
        };
        const timer = setTimeout(() => finish({ status: 504 }), 16000).unref();
        pending.set(id, finish);
        if (!send({ id, method: 'noc.call', params: { to, method, params } })) finish({ status: 503 });
      });
    },
    // @relation(RF-SW-FLOOR-099, scope=range_end)
  });
}
