import { readJSON } from "./backend/storage.ts";
import { validateModelLimits, type ModelLimits } from "./backend/model-limits.ts";
import { gufoModel, gufoRegistryURL } from "./backend/gufo.ts";
import type { LiveProvider } from "./backend/registry.ts";

export type Environment = "test" | "prod";
export function environment(): Environment {
  const mode = process.env.REFAINERY_MODE ?? "test";
  if (mode !== "test" && mode !== "prod") throw new Error("Unknown environment");
  return mode;
}
// Execution mode controls permission, never the data location.
export const configRoot = "/config-repo";
export const storageRepositoryRoot = "/storage-repo";
export const storageRoot = storageRepositoryRoot;
export const workspaceRoot = "/workspace";

export interface ModelConfiguration extends ModelLimits {
  provider: LiveProvider | "faux";
  model: string;
  registry: string;
}
export async function modelConfiguration(root = configRoot): Promise<ModelConfiguration> {
  const config = await readJSON<ModelConfiguration>(`${root}/model.json`);
  if (!config || !["openrouter", "gufo", "faux"].includes(config.provider) ||
      typeof config.model !== "string" || !config.model.trim() ||
      typeof config.registry !== "string" || !config.registry.trim() ||
      Object.keys(config).some(key => !["provider", "model", "registry", "contextWindow", "compactionReserveTokens"].includes(key))) {
    throw new Error("Invalid model.json");
  }
  if (config.provider === "gufo" && (config.model !== gufoModel || config.registry !== gufoRegistryURL)) {
    throw new Error(`Gufo requires ${gufoModel} at ${gufoRegistryURL}`);
  }
  validateModelLimits(config);
  return config;
}
