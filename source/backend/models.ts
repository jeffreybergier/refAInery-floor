export interface ModelBinding { provider: string; model: string }
// @relation(RF-SW-FLOOR-182, scope=range_start, role=Implementation)
/** Pi thinking levels, lowest first. Host Pi clamps a level to what a model offers. */
export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = typeof thinkingLevels[number];
export const isThinkingLevel = (value: unknown): value is ThinkingLevel =>
  typeof value === "string" && (thinkingLevels as readonly string[]).includes(value);
/** Intake shape check only: reachability and per-model levels are validated by the dispatcher. */
export const isThinkingOverrideMap = (value: unknown): value is Record<string, string> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= 64 && entries.every(([kind, level]) =>
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(kind) && isThinkingLevel(level));
};
export interface FrozenModel {
  id: string; provider: string; modelId: string; contextWindow: number;
  reasoning: boolean; input: ("text" | "image")[]; maxOutputTokens?: number;
  /** Levels the host Pi offers for this model and its startup level, when probed. */
  thinkingLevels?: string[]; defaultThinkingLevel?: string;
}
// @relation(RF-SW-FLOOR-182, scope=range_end)
export const bindingKey = (binding: ModelBinding) => JSON.stringify([binding.provider, binding.model]);
export const modelBinding = (model: string | ModelBinding | undefined, fallback: ModelBinding): ModelBinding =>
  typeof model === "string" ? { provider: fallback.provider, model } : model ?? fallback;
