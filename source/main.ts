import { once } from "node:events";
import { RequestDispatcher, listenForControl } from "./backend/web-dispatch.ts";
import { createAppServer } from "./server.ts";
import { loadOpenRouterProxies, OpenRouterPricing } from "./backend/openrouter-baseline.ts";
import { cacheRoot, configRoot, piSessionsRoot, stateRoot } from "./environment.ts";

async function main() {
  // @relation(RF-SW-FLOOR-038, scope=range_start, role=Implementation)
  const host = process.env.REFAINERY_BIND ?? "127.0.0.1";
  const port = Number(process.env.REFAINERY_PORT ?? 8000);
  if (!["127.0.0.1", "0.0.0.0"].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("refAInery requires a bind of 127.0.0.1 or 0.0.0.0 and a valid port");
  }
  // @relation(RF-SW-FLOOR-038, scope=range_end)
  const dispatcher = new RequestDispatcher();
  const proxies = await loadOpenRouterProxies(configRoot);
  const server = createAppServer(dispatcher, configRoot, cacheRoot, piSessionsRoot, stateRoot,
    new OpenRouterPricing(undefined, undefined, proxies));
  let control: Awaited<ReturnType<typeof listenForControl>> | undefined;
  const stop = () => {
    control?.close(); server.closeLive(); server.close();
    return Promise.all([server.closeFollowups(), dispatcher.stop()]);
  };
  try {
    // Validate configuration and acquire coordinator state before opening the listeners,
    // but do not admit queued work until both listeners are listening.
    // @relation(RF-SW-FLOOR-049, scope=range_start, role=Implementation)
    await dispatcher.start();
    control = await listenForControl(dispatcher);
    // @relation(RF-SW-FLOOR-038, scope=line, role=Implementation)
    server.listen(port, host);
    await once(server, "listening");
    // @relation(RF-SW-FLOOR-049, scope=range_end)
    // @relation(RF-SW-FLOOR-032, scope=line, role=Implementation)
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
  // @relation(RF-SW-FLOOR-049, scope=range_start, role=Implementation)
  console.error(error instanceof Error ? error.message : "Startup failed.");
  process.exitCode = 1;
  // @relation(RF-SW-FLOOR-049, scope=range_end)
});
