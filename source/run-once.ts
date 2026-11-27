import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { runOnce } from "./backend/runner.ts";
import { configRoot, storageRoot, storageRepositoryRoot, workspaceRoot, environment, modelConfiguration } from "./environment.ts";
import { configureGitHubEnvironment } from "./backend/credentials.ts";

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => controller.abort());
const apiKey = process.env.OPENROUTER_API_KEY ?? "";
delete process.env.OPENROUTER_API_KEY;
try {
  const { values } = parseArgs({ options: {
    "prompt-file": { type: "string" }, "prompt-stdin": { type: "boolean" },
    "root-agent": { type: "string" },
  } });
  const mode = environment();
  if (mode !== "prod") throw new Error("Test mode is viewer-only; use disposable checks for offline execution");
  const model = await modelConfiguration();
  if (model.provider === "faux") throw new Error("Scripted models are not available for live runs");
  if (model.provider === "openrouter" && !apiKey.trim()) throw new Error("Live runs require OPENROUTER_API_KEY");
  configureGitHubEnvironment(mode);
  if (values["prompt-file"] && values["prompt-stdin"]) throw new Error("Choose one prompt source");
  let prompt = values["prompt-file"] ? await readFile(values["prompt-file"], "utf8") : undefined;
  if (values["prompt-stdin"]) {
    process.stdin.setEncoding("utf8");
    prompt = "";
    for await (const chunk of process.stdin) prompt += chunk;
  }
  if (!prompt) throw new Error("A production request needs --prompt-file or --prompt-stdin");
  const result = await runOnce({ storage: storageRoot, workspaceRoot, config: configRoot, prompt,
    selectedModel: model.model, contextWindow: model.contextWindow,
    compactionReserveTokens: model.compactionReserveTokens, registryURL: model.registry, provider: model.provider,
    apiKey, rootAgent: values["root-agent"], signal: controller.signal,
    git: { root: storageRepositoryRoot },
    onAccepted: (record) => process.send?.({ type: "accepted", ...record }),
    onProgress: (stage) => console.log(`refAInery ${mode}: ${stage}`) });
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Run failed");
  process.exitCode = 1;
} finally {
  if (process.connected) process.disconnect();
}
