import { runAgentTree } from "./agent-runner.ts";
import type { Scenario } from "./scenario.ts";
import type { ModelLimits } from "./model-limits.ts";
import type { LiveProvider } from "./registry.ts";

export interface RunOptions extends ModelLimits {
  storage: string; config: string; prompt: string; selectedModel: string;
  registryURL: string; provider?: LiveProvider; apiKey: string; signal?: AbortSignal;
  /** Live entry points always supply /workspace. Omission is for disposable fixtures. */
  workspaceRoot?: string;
  scenario?: Scenario;
  rootAgent?: string;
  git?: { root: string };
  onProgress?: (stage: string) => void;
  onAccepted?: (record: { requestId: string; runId: string }) => void;
}

/** Catalog-only execution. Historical records are read, never replayed. */
export const runOnce = runAgentTree;
