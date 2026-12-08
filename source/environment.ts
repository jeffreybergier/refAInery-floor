import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const configRoot = resolve(process.env.REFAINERY_CONFIG_DIR ??
  join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "refainery"));
export const stateRoot = resolve(process.env.REFAINERY_STATE_DIR ??
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "refainery"));
const expandHome = (value: string) => value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
const agentRoot = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
export const piSessionsRoot = resolve(expandHome(process.env.PI_CODING_AGENT_SESSION_DIR || join(agentRoot, "sessions")));
export const cacheRoot = process.env.REFAINERY_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "refainery");
// Every other root here has a REFAINERY_ override; the control directory did
// not, which left XDG_RUNTIME_DIR as the only way to move control.sock. That
// matters when more than one checkout runs at a time, because the socket and
// its owner.pid lock are how a coordinator proves it is the only one.
export const controlDirectory = resolve(process.env.REFAINERY_CONTROL_DIR ??
  join(process.env.XDG_RUNTIME_DIR || process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "refainery-native"));
