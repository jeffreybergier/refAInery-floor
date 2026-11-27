import { RequestDispatcher, listenForActivation } from "./backend/web-dispatch.ts";
import { createAppServer } from "./server.ts";
import { Store } from "./backend/storage.ts";
import { Registry } from "./backend/registry.ts";
import { GitPublisher } from "./backend/git-publisher.ts";
import { loadAgentConfiguration } from "./backend/agent-config.ts";
import { configRoot, storageRoot, environment, modelConfiguration } from "./environment.ts";

async function main() {
  const mode = environment();
  // Require a catalog before registry work or opening the server.
  await loadAgentConfiguration(configRoot);
  const model = await modelConfiguration();
  const store = new Store(storageRoot);
  // Viewers read the saved registry through the HTTP reader. No refresh, locks,
  // or writes on test startup; a live run refreshes its own catalog at intake.
  const registry = mode === "prod"
    ? new Registry(store, model.registry, fetch, model.provider === "gufo" ? "gufo" : "openrouter", new GitPublisher(storageRoot), model.model)
    : undefined;
  await registry?.start();
  const dispatcher = new RequestDispatcher(mode, undefined, undefined, model.provider === "gufo" ? "gufo" : "openrouter");
  const activation = mode === "prod" ? await listenForActivation(dispatcher) : undefined;
  const server = createAppServer(undefined, store, mode, dispatcher);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
    activation?.close();
    server.close();
    void Promise.all([dispatcher.stop(), registry?.stop()]);
  });
  // Published container ports reach this network namespace's own interface, not
  // its loopback, so a loopback-only listener would satisfy the Compose
  // healthcheck while staying unreachable from the host. The host boundary is
  // compose.yaml, which republishes this port on the selected host address.
  server.listen(8080, "0.0.0.0", () => {
    console.log(`refAInery ${mode}: saved workflow on port 8080 (no automatic dispatch)`);
  });
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Startup failed");
  process.exitCode = 1;
});
