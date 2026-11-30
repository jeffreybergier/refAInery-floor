export interface ModelBinding { provider: string; model: string }
export interface FrozenModel {
  id: string; provider: string; modelId: string; contextWindow: number;
  reasoning: boolean; input: ("text" | "image")[]; maxOutputTokens?: number;
}
export const bindingKey = (binding: ModelBinding) => JSON.stringify([binding.provider, binding.model]);
export const modelBinding = (model: string | ModelBinding | undefined, fallback: ModelBinding): ModelBinding =>
  typeof model === "string" ? { provider: fallback.provider, model } : model ?? fallback;
