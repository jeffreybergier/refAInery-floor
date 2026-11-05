import { RequestDispatcher, listenForActivation } from "./backend/web-dispatch.ts";
import { createAppServer } from "./server.ts";
import { Store } from "./backend/storage.ts";
import { loadAgentConfiguration } from "./backend/agent-config.ts";
import { providerConfiguration } from "./backend/providers.ts";
import { configRoot, storageRoot, environment } from "./environment.ts";

async function main() {
  const mode = environment();
  // Startup validates configuration, but never activates credentials, refreshes
  // providers, or executes queued/interrupted work. Test remains read-only.
  await loadAgentConfiguration(configRoot);
  await providerConfiguration(configRoot);
  const store = new Store(storageRoot);
  const dispatcher = new RequestDispatcher(mode);
  const activation = mode === "prod" ? await listenForActivation(dispatcher) : undefined;
  const server = createAppServer(undefined, store, mode, dispatcher);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
    activation?.close(); server.close();
    void dispatcher.stop().catch(() => { process.exitCode = 1; });
  });
  server.listen(8080, "0.0.0.0", () => {
    console.log(`refAInery ${mode}: saved workflow on port 8080 (no automatic dispatch; execution requires authorization)`);
  });
}
main().catch(error => {
  console.error(error instanceof Error ? error.message : "Startup failed; no work was dispatched.");
  process.exitCode = 1;
});
