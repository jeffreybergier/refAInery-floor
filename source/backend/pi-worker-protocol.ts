import { createConnection, createServer, type Socket } from "node:net";
import { once } from "node:events";

export interface WorkerRequest { type: string; [key: string]: unknown }
// @relation(RF-SW-FLOOR-081, scope=range_start, role=Implementation)
const frameLimit = 2 * 1024 * 1024;

function line(socket: Socket, consume: (result: unknown) => void, reject: () => void) {
  let text = "", finished = false;
  socket.setEncoding("utf8");
  socket.on("data", chunk => {
    if (finished) return;
    text += chunk;
    if (Buffer.byteLength(text) > frameLimit) { finished = true; reject(); return; }
    const end = text.indexOf("\n");
    if (end < 0) return;
    finished = true;
    try { consume(JSON.parse(text.slice(0, end))); } catch { reject(); }
  });
}

export async function listenForWorker(path: string, handle: (request: WorkerRequest) => Promise<unknown>) {
  const connections = new Set<Socket>();
  const pending = new Set<Promise<void>>();
  const server = createServer(socket => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(60_000, () => socket.destroy());
    line(socket, input => {
      const request = input as WorkerRequest;
      if (!request || typeof request.type !== "string") { socket.destroy(); return; }
      const task = (async () => {
        let response;
        try { response = { ok: true, value: await handle(request) }; }
        catch { response = { ok: false }; }
        if (!socket.destroyed) socket.end(JSON.stringify(response) + "\n");
      })();
      pending.add(task);
      void task.finally(() => pending.delete(task)).catch(() => socket.destroy());
    }, () => socket.destroy());
  });
  // @relation(RF-SW-FLOOR-081, scope=range_end)
  server.listen(path);
  await once(server, "listening");
  // @relation(RF-SW-FLOOR-072, scope=range_start, role=Implementation)
  return { async drain() { await Promise.allSettled([...pending]); }, async close() {
    for (const socket of connections) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.allSettled([...pending]);
  } };
}

// @relation(RF-SW-FLOOR-072, scope=range_end)

// @relation(RF-SW-FLOOR-081, scope=range_start, role=Implementation)
export async function workerRequest<T>(path: string, request: WorkerRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const failure = () => { reject(new Error("refAInery worker control request failed")); socket.destroy(); };
    socket.setTimeout(60_000, failure);
    socket.on("error", failure);
    socket.once("end", failure);
    socket.once("connect", () => socket.write(JSON.stringify(request) + "\n"));
    line(socket, data => {
      const response = data as { ok: boolean; value: T };
      if (response?.ok === true) { resolve(response.value); socket.destroy(); }
      else failure();
    }, failure);
  });
}
// @relation(RF-SW-FLOOR-081, scope=range_end)
