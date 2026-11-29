import { runAgentTree } from "./agent-runner.ts";
import type { Scenario } from "./scenario.ts";
import type { ModelLimits } from "./model-limits.ts";
import type { RequestRecord } from "./workflow.ts";
import type { AgentConfiguration } from "./agent-config.ts";
import type { FrozenModel } from "./providers.ts";
import type { ScheduledExecution } from "./pi.ts";
import type { HostPi } from "./host-models.ts";

export interface RunOptions extends ModelLimits {
  storage: string; config: string; prompt: string; selectedModel: string;
  registryURL: string; apiKey: string; signal?: AbortSignal;
  /** Live entry points supply their workspace root. Omission is for fixtures. */
  workspaceRoot?: string;
  scenario?: Scenario;
  hostPi?: HostPi;
  rootAgent?: string;
  git?: { root: string };
  /** Only the coordinator owns the storage lock for managed requests. */
  managed?: { request: RequestRecord; configuration: AgentConfiguration; models: FrozenModel[];
    execution: ScheduledExecution; onStorageFailure: () => void };
  onProgress?: (stage: string) => void;
  onAccepted?: (record: { requestId: string; runId: string }) => void | Promise<void>;
}

/** Catalog-only execution. Historical records are read, never replayed. */
export const runOnce = runAgentTree;
