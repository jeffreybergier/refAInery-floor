import { readJSON } from "./backend/storage.ts";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateModelLimits, type ModelLimits } from "./backend/model-limits.ts";

export type Environment = "test" | "prod";
export function environment(defaultMode: Environment = "test"): Environment {
  const mode = process.env.REFAINERY_MODE ?? defaultMode;
  if (mode !== "test" && mode !== "prod") throw new Error("Unknown environment");
  return mode;
}
// The installed host CLI is the default. Compose explicitly opts into legacy SDK execution.
const execution = process.env.REFAINERY_EXECUTION ?? "host";
export const hostExecution = execution === "host";
export function validateExecution() {
  if (!hostExecution && execution !== "sdk") throw new Error("Unknown execution backend");
}
const sibling = (name: string) => fileURLToPath(new URL(`../../${name}`, import.meta.url));
const root = (env: string, name: string, legacy: string) => resolve(process.env[env] ?? (hostExecution ? sibling(name) : legacy));
export const configRoot = root("REFAINERY_CONFIG_DIR", "config", "/config-repo");
export const storageRoot = root("REFAINERY_STORAGE_DIR", "storage", "/storage-repo");
export const storageRepositoryRoot = storageRoot;
export const workspaceRoot = root("REFAINERY_WORKSPACE_DIR", "workspace", "/workspace");
export const cacheRoot = process.env.REFAINERY_CACHE_DIR ?? (hostExecution
  ? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "refainery") : "/cache");
export const controlDirectory = hostExecution
  ? join(process.env.XDG_RUNTIME_DIR || process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "refainery-native")
  : undefined;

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
