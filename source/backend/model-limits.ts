import { SettingsManager } from "@earendil-works/pi-coding-agent";

export class ModelConfigurationError extends Error {}

/** Provider-advertised output capacity, not an application output budget.
 * Unknown capacity stays unknown; do not request the entire context window as
 * a fabricated completion limit during native summarization.
 */
export function resolveOutputLimit(value: unknown, contextWindow: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new ModelConfigurationError("Invalid provider output capacity");
  }
  return Math.min(value as number, contextWindow);
}

export interface ModelLimits {
  contextWindow?: number;
  compactionReserveTokens?: number;
}

export function validateModelLimits(limits: ModelLimits) {
  if (limits.contextWindow !== undefined &&
      (!Number.isSafeInteger(limits.contextWindow) || limits.contextWindow < 1)) {
    throw new ModelConfigurationError("contextWindow must be a positive safe integer");
  }
  if (limits.compactionReserveTokens !== undefined &&
      (!Number.isSafeInteger(limits.compactionReserveTokens) || limits.compactionReserveTokens < 1)) {
    throw new ModelConfigurationError("compactionReserveTokens must be a positive safe integer");
  }
}

/** Operator-selected context capacity cannot exceed the provider's catalog.
 * Omitted values use the catalog capacity and Pi's own compaction reserve.
 */
export function resolveModelLimits(limits: ModelLimits, providerContextWindow: number) {
  validateModelLimits(limits);
  if (!Number.isSafeInteger(providerContextWindow) || providerContextWindow < 1) {
    throw new ModelConfigurationError("Invalid provider context capacity");
  }
  const contextWindow = limits.contextWindow ?? providerContextWindow;
  const compactionReserveTokens = limits.compactionReserveTokens
    ?? SettingsManager.inMemory().getCompactionReserveTokens();
  if (contextWindow > providerContextWindow) {
    throw new ModelConfigurationError("Configured contextWindow exceeds the provider catalog capacity");
  }
  if (compactionReserveTokens >= contextWindow) {
    throw new ModelConfigurationError("compactionReserveTokens must leave room for model context");
  }
  return { contextWindow, compactionReserveTokens };
}

/** Capacity for one model within a multi-model run.
 *
 * `model.json` describes the operator's selected model, so its explicit limits
 * are authoritative only for that model. Agent-pinned models in the same run
 * use their own catalog capacity and Pi's compaction reserve: the selection can
 * neither over-provision a smaller model nor fail the whole run. `limits` are
 * still validated, because the authoritative model resolves them in every run.
 */
export function resolveRunModelLimits(limits: ModelLimits, providerContextWindow: number,
  authoritative: boolean) {
  validateModelLimits(limits);
  return resolveModelLimits(authoritative ? limits : {}, providerContextWindow);
}
