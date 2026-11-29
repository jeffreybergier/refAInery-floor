import { RequestDispatcher, listenForActivation } from "./backend/web-dispatch.ts";
import { createAppServer } from "./server.ts";
import { Store } from "./backend/storage.ts";
import { loadAgentConfiguration } from "./backend/agent-config.ts";
import { providerConfiguration } from "./backend/providers.ts";
import { once } from "node:events";
import { hostPolicy } from "./backend/host-models.ts";
import { cacheRoot, configRoot, storageRoot, environment, hostExecution, validateExecution } from "./environment.ts";

async function main() {
  const mode = environment(hostExecution ? "prod" : "test");
  validateExecution();
  const host = hostExecution ? process.env.REFAINERY_BIND ?? "127.0.0.1" : "0.0.0.0";
  const port = hostExecution ? Number(process.env.REFAINERY_PORT ?? 8000) : 8080;
  if (!["127.0.0.1", "0.0.0.0"].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("refAInery requires a bind of 127.0.0.1 or 0.0.0.0 and a valid port");
  }
  // Validate configuration before binding. Only native production starts its queue at boot.
  await loadAgentConfiguration(configRoot);
  await (hostExecution ? hostPolicy(configRoot) : providerConfiguration(configRoot));
  const store = new Store(storageRoot);
  const dispatcher = new RequestDispatcher(mode, hostExecution ? { host: {} } : {});
  const server = createAppServer(undefined, store, mode, dispatcher, configRoot, cacheRoot);
  server.listen(port, host);
  await once(server, "listening");
  let activation: Awaited<ReturnType<typeof listenForActivation>> | undefined;
  const stop = () => {
    activation?.close(); server.close();
    return dispatcher.stop();
  };
  try {
    if (mode === "prod") activation = await listenForActivation(dispatcher);
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
      void stop().catch(() => { process.exitCode = 1; });
    });
    if (hostExecution && mode === "prod") await dispatcher.enable();
  } catch (error) {
    await stop();
    throw error;
  }
  const state = mode === "test" ? "execution disabled in test mode"
    : hostExecution ? "ready for submissions" : "execution requires authorization";
  console.log(`refAInery ${mode} (${hostExecution ? "host Pi" : "legacy SDK"}): listening on ${host}:${port}; ${state}`);
}
main().catch(error => {
  console.error(error instanceof Error ? error.message : "Startup failed; no work was dispatched.");
  process.exitCode = 1;
});
