import { once } from "node:events";
import { RequestDispatcher, listenForControl } from "./backend/web-dispatch.ts";
import { createAppServer } from "./server.ts";
import { cacheRoot, configRoot, piSessionsRoot, stateRoot } from "./environment.ts";

async function main() {
  const host = process.env.REFAINERY_BIND ?? "127.0.0.1";
  const port = Number(process.env.REFAINERY_PORT ?? 8000);
  if (!["127.0.0.1", "0.0.0.0"].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("refAInery requires a bind of 127.0.0.1 or 0.0.0.0 and a valid port");
  }
  const dispatcher = new RequestDispatcher();
  const server = createAppServer(dispatcher, configRoot, cacheRoot, piSessionsRoot, stateRoot);
  let control: Awaited<ReturnType<typeof listenForControl>> | undefined;
  const stop = () => {
    control?.close(); server.closeLive(); server.close();
    return Promise.all([server.closeFollowups(), dispatcher.stop()]);
  };
  try {
    // Validate configuration and acquire coordinator state before opening the listeners,
    // but do not admit queued work until both listeners are listening.
    await dispatcher.start();
    control = await listenForControl(dispatcher);
    server.listen(port, host);
    await once(server, "listening");
    dispatcher.resumeQueue();
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
      void stop().catch(() => { process.exitCode = 1; });
    });
    console.log(`refAInery: listening on ${host}:${port}; ready for submissions`);
  } catch (error) {
    await stop();
    throw error;
  }
}
main().catch(error => {
  console.error(error instanceof Error ? error.message : "Startup failed.");
  process.exitCode = 1;
});
