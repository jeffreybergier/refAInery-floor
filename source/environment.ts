import { readJSON } from "./backend/storage.ts";
import { validateModelLimits, type ModelLimits } from "./backend/model-limits.ts";

export const configRoot = "/app/config";
export const storageRoot = "/app/storage";
export type Environment = "test" | "prod";
export function environment(): Environment {
  const mode = process.env.REFAINERY_MODE ?? "test";
  if (mode !== "test" && mode !== "prod") throw new Error("Unknown environment");
  return mode;
}
export interface ModelConfiguration extends ModelLimits {
  provider: "openrouter" | "faux";
  model: string;
  registry: string;
}
export async function modelConfiguration(root = configRoot): Promise<ModelConfiguration> {
  const config = await readJSON<ModelConfiguration>(`${root}/model.json`);
  if (!config || !["openrouter", "faux"].includes(config.provider) ||
      typeof config.model !== "string" || !config.model.trim() ||
      typeof config.registry !== "string" || !config.registry.trim() ||
      Object.keys(config).some(key => !["provider", "model", "registry", "contextWindow", "compactionReserveTokens"].includes(key))) {
    throw new Error("Invalid model.json");
  }
  validateModelLimits(config);
  return config;
}
