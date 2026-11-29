import { RequestDispatcher, listenForActivation } from "./backend/web-dispatch.ts";
import { createAppServer } from "./server.ts";
import { Store } from "./backend/storage.ts";
import { loadAgentConfiguration } from "./backend/agent-config.ts";
import { providerConfiguration } from "./backend/providers.ts";
import { once } from "node:events";
import { hostPolicy } from "./backend/host-models.ts";
import { cacheRoot, configRoot, storageRoot, environment, hostExecution, validateExecution } from "./environment.ts";

async function main() {
  const mode = environment();
  validateExecution();
  const host = hostExecution ? process.env.REFAINERY_BIND ?? "127.0.0.1" : "0.0.0.0";
  const port = hostExecution ? Number(process.env.REFAINERY_PORT ?? 8000) : 8080;
  if (!["127.0.0.1", "0.0.0.0"].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("refAInery requires a bind of 127.0.0.1 or 0.0.0.0 and a valid port");
  }
  // Startup only validates configuration. Never query providers or drain the queue on boot.
  await loadAgentConfiguration(configRoot);
  await (hostExecution ? hostPolicy(configRoot) : providerConfiguration(configRoot));
  const store = new Store(storageRoot);
  const dispatcher = new RequestDispatcher(mode, hostExecution ? { host: {} } : {});
  const server = createAppServer(undefined, store, mode, dispatcher, configRoot, cacheRoot, hostExecution);
  server.listen(port, host);
  await once(server, "listening");
  let activation: Awaited<ReturnType<typeof listenForActivation>> | undefined;
  try { if (mode === "prod") activation = await listenForActivation(dispatcher); }
  catch (error) { server.close(); throw error; }
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
    activation?.close(); server.close();
    void dispatcher.stop().catch(() => { process.exitCode = 1; });
  });
  console.log(`refAInery ${mode} (${hostExecution ? "host Pi" : "legacy SDK"}): listening on ${host}:${port}; execution requires authorization`);
}
main().catch(error => {
  console.error(error instanceof Error ? error.message : "Startup failed; no work was dispatched.");
  process.exitCode = 1;
});
