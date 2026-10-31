import { runAgentTree } from "./agent-runner.ts";
import type { Scenario } from "./scenario.ts";
import type { ModelLimits } from "./model-limits.ts";

export interface RunOptions extends ModelLimits {
  storage: string; config: string; prompt: string; selectedModel: string;
  registryURL: string; apiKey: string; signal?: AbortSignal;
  scenario?: Scenario;
  rootAgent?: string;
  git?: { root: string; environment: "test" | "prod" };
  onProgress?: (stage: string) => void;
  onAccepted?: (record: { requestId: string; runId: string }) => void;
}

/** Catalog-only execution. Historical records are read, never replayed. */
export const runOnce = runAgentTree;
