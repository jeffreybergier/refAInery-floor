import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runOnce } from "./backend/runner.ts";
import { loadScenario } from "./backend/scenario.ts";
import { configRoot, storageRoot, storageRepositoryRoot, environment, modelConfiguration } from "./environment.ts";
import { configureGitHubEnvironment } from "./backend/credentials.ts";

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => controller.abort());
const apiKey = process.env.OPENROUTER_API_KEY ?? "";
delete process.env.OPENROUTER_API_KEY;
try {
  const { values } = parseArgs({ options: {
    "prompt-file": { type: "string" }, "prompt-stdin": { type: "boolean" },
    scenario: { type: "string", default: "happy-path" },
    "root-agent": { type: "string" },
  } });
  const mode = environment();
  configureGitHubEnvironment(mode);
  if (values["prompt-file"] && values["prompt-stdin"]) throw new Error("Choose one prompt source");
  const model = await modelConfiguration();
  const scenario = mode === "test" ? await loadScenario(configRoot, values.scenario!) : undefined;
  let prompt = values["prompt-file"] ? await readFile(values["prompt-file"], "utf8") : scenario?.prompt;
  if (values["prompt-stdin"]) {
    process.stdin.setEncoding("utf8");
    prompt = "";
    for await (const chunk of process.stdin) prompt += chunk;
  }
  if (!prompt) throw new Error("A production request needs --prompt-file or --prompt-stdin");
  const result = await runOnce({ storage: storageRoot, config: configRoot, prompt,
    selectedModel: model.model, contextWindow: model.contextWindow,
    compactionReserveTokens: model.compactionReserveTokens, registryURL: scenario ? join(configRoot, model.registry) : model.registry,
    apiKey, scenario, rootAgent: values["root-agent"], signal: controller.signal,
    git: mode === "prod" ? { root: storageRepositoryRoot, environment: "prod" } : undefined,
    onAccepted: (record) => process.send?.({ type: "accepted", ...record }),
    onProgress: (stage) => console.log(`refAInery ${mode}: ${stage}`) });
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Run failed");
  process.exitCode = 1;
} finally {
  if (process.connected) process.disconnect();
}
