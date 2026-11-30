import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = (env: string, sibling: string) => resolve(process.env[env] ?? fileURLToPath(new URL(`../../${sibling}`, import.meta.url)));
export const configRoot = root("REFAINERY_CONFIG_DIR", "config");
export const storageRoot = root("REFAINERY_STORAGE_DIR", "storage");
export const workspaceRoot = root("REFAINERY_WORKSPACE_DIR", "workspace");
export const cacheRoot = process.env.REFAINERY_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "refainery");
export const controlDirectory = join(process.env.XDG_RUNTIME_DIR || process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "refainery-native");
