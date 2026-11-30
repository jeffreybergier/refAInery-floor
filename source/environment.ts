import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = (env: string, sibling: string) => resolve(process.env[env] ?? fileURLToPath(new URL(`../../${sibling}`, import.meta.url)));
export const configRoot = resolve(process.env.REFAINERY_CONFIG_DIR ??
  join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "refainery"));
export const stateRoot = resolve(process.env.REFAINERY_STATE_DIR ??
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "refainery"));
export const workspaceRoot = root("REFAINERY_WORKSPACE_DIR", "workspace");
const expandHome = (value: string) => value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
const agentRoot = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
export const piSessionsRoot = resolve(expandHome(process.env.PI_CODING_AGENT_SESSION_DIR || join(agentRoot, "sessions")));
export const cacheRoot = process.env.REFAINERY_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "refainery");
export const controlDirectory = join(process.env.XDG_RUNTIME_DIR || process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "refainery-native");
