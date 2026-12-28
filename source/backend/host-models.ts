// @relation(RF-SW-FLOOR-076, scope=range_start, role=Implementation)
import { execFile } from "node:child_process";
import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { bindingKey, isThinkingLevel, modelBinding, type FrozenModel, type ModelBinding, type ModelSelector } from "./models.ts";
import { gufoProperties } from "./gufo-discovery.ts";
import { safeRead } from "./storage.ts";
import { PiRpc } from "./pi-rpc.ts";
import type { AgentDefinition } from "./agent-config.ts";

const exec = promisify(execFile);
const providerId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// @relation(RF-SW-FLOOR-076, scope=range_end)
// @relation(RF-SW-FLOOR-073, scope=line, role=Implementation)
// Use the user's Pi skills and extensions, but do not approve workspace resources.
// @relation(RF-SW-FLOOR-073, scope=line, role=Implementation)
export const hostResourceFlags = ["--no-approve", "--no-mcp", "--no-prompt-templates", "--no-themes"];

// @relation(RF-SW-FLOOR-076, scope=range_start, role=Implementation)
interface PiModel { provider: string; id: string; contextWindow: number; maxTokens: number; reasoning: boolean; input: ("text" | "image")[] }
interface HostPolicy { defaultWorkingDirectory?: string; defaultModel?: ModelSelector; capacity: Record<string, number | "auto"> }
// @relation(RF-SW-FLOOR-076, scope=range_end)

// @relation(RF-SW-FLOOR-076, scope=line, role=Implementation)
/** Only refAInery policy lives here. Pi resolves all transports and credentials. */
// @relation(RF-SW-FLOOR-076, scope=range_start, role=Implementation)
async function hostPolicy(config: string): Promise<HostPolicy> {
  let value: any;
  try { value = JSON.parse(await safeRead(config, "host.json")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { capacity: {} };
    throw new Error("Invalid host.json");
  }
  const obj = (x: unknown) => x !== null && typeof x === "object" && !Array.isArray(x);
  const binding = value?.defaultModel;
  const directory = value?.defaultWorkingDirectory;
  if (!obj(value) || value.schemaVersion !== 1 ||
      Object.keys(value).some(k => !["schemaVersion", "defaultWorkingDirectory", "defaultModel", "capacity"].includes(k)) ||
      (directory !== undefined && (typeof directory !== "string" || directory.includes("\0") ||
        !(isAbsolute(directory) || directory === "$HOME" || directory.startsWith("$HOME/")))) ||
      (binding !== undefined && (!obj(binding) || Object.keys(binding).some(k => k !== "model" && k !== "provider") ||
       typeof binding.provider !== "string" || !providerId.test(binding.provider) ||
       (binding.model !== undefined && (typeof binding.model !== "string" || !/^\S{1,512}$/.test(binding.model))))) ||
      (value.capacity !== undefined && (!obj(value.capacity) || Object.entries(value.capacity).some(([key, n]) =>
        !providerId.test(key) || (!(key === "gufo" && n === "auto") && (!Number.isSafeInteger(n) || (n as number) < 0)))))) throw new Error("Invalid host.json");
  return { defaultWorkingDirectory: directory, defaultModel: binding, capacity: value.capacity ?? {} };
}

// @relation(RF-SW-FLOOR-076, scope=range_end)

// @relation(RF-SW-FLOOR-076, scope=range_start, role=Implementation)
export interface InstalledPi {
  executable: string; env: NodeJS.ProcessEnv; version: string; defaultWorkingDirectory: string;
}
export interface HostPi extends InstalledPi {
  defaultModel: ModelBinding; capacity: Record<string, number>;
  // @relation(RF-SW-FLOOR-182, scope=range_start, role=Implementation)
  /** Probe the host Pi for the thinking levels each referenced model offers and caches them. */
  probeThinkingLevels(agents: AgentDefinition[]): Promise<void>;
  resolve(agents: AgentDefinition[]): { agents: AgentDefinition[]; models: FrozenModel[] };
  // @relation(RF-SW-FLOOR-182, scope=range_end)
}
// @relation(RF-SW-FLOOR-076, scope=range_end)

// @relation(RF-SW-FLOOR-076, scope=range_start, role=Implementation)
export async function discoverHostPi(config: string, agents: AgentDefinition[] = []): Promise<HostPi> {
  return (await prepareHostPi(config)).discover(agents);
}

// @relation(RF-SW-FLOOR-199, scope=range_start, role=Implementation)
export async function prepareHostPi(config: string) {
  const policy = await hostPolicy(config);
  const env = { ...process.env };
  const home = env.HOME || homedir();
  const configured = policy.defaultWorkingDirectory ?? "$HOME";
  const directory = configured.startsWith("$HOME") ? join(home, configured.slice(5)) : configured;
  let defaultWorkingDirectory: string;
  // @relation(RF-SW-FLOOR-041, scope=range_start, role=Implementation)
  try {
    defaultWorkingDirectory = await realpath(directory);
    if (!(await stat(defaultWorkingDirectory)).isDirectory()) throw new Error("Not a directory");
  } catch {
    throw new Error("host.json defaultWorkingDirectory must point to an existing directory");
  }
  // @relation(RF-SW-FLOOR-041, scope=range_end)
  const managed = join(home, ".pi/agent/bin/pi");
  const executable = env.REFAINERY_PI_BIN ??
    (await access(managed, constants.X_OK).then(() => managed, () => "pi"));
  // The reported version is recorded for status and catalog reporting only.
  // Any Pi that answers --version is used; discovery itself decides usability.
// @relation(RF-SW-FLOOR-113, scope=range_start, role=Implementation)
  let version;
  try { version = (await exec(executable, ["--version"], { env, timeout: 10_000 })).stdout.trim(); }
  catch { throw new Error("Could not run host Pi; check REFAINERY_PI_BIN and PATH"); }
// @relation(RF-SW-FLOOR-113, scope=range_end)
  const host = { executable, env, version, defaultWorkingDirectory };
  return { ...host, discover: (agents: AgentDefinition[]) => discover(host, policy, agents) };
}

async function discover(host: InstalledPi, policy: HostPolicy, agents: AgentDefinition[]): Promise<HostPi> {
  const { executable, env } = host;
  const home = env.HOME || homedir();
  // Explicit bindings (including recovered ones) do not depend on the host default.
  const explicit = agents.flatMap(a => typeof a.model === 'object' ? [a.model] : []);
  const fallback = explicit.length === agents.length && explicit.length ? explicit[0] : policy.defaultModel;
  const selectors = fallback ? [fallback, ...explicit] : explicit;
  const gufo = selectors.filter(m => m.provider === 'gufo');
  const autoSlots = policy.capacity.gufo === 'auto';
  // Fail fast when we know Gufo is needed, before loading Pi's extensions.
  let props = gufo.some(m => !m.model || autoSlots) ? await gufoProperties(home, env) : undefined;
  // A neutral cwd avoids loading project-specific model or context state during discovery.
  const rpc = new PiRpc(executable, [...hostResourceFlags, "--offline", "--no-session", "--no-context-files"], home, env);
  let models: PiModel[], selected: PiModel | undefined;
  try {
    ({ models } = await rpc.command<{ models: PiModel[] }>("get_available_models"));
    ({ model: selected } = await rpc.command<{ model?: PiModel }>("get_state"));
  } finally { await rpc.close(); }
// @relation(RF-SW-FLOOR-113, scope=range_start, role=Implementation)
  if (autoSlots && !fallback && selected?.provider === 'gufo') props ??= await gufoProperties(home, env);
  const providers = [...new Set(models.map(m => m.provider))].filter(id =>
    id !== 'gufo' || !autoSlots || props);
  const capacity: Record<string, number> = Object.fromEntries(providers.map(id => {
    const limit = Object.hasOwn(policy.capacity, id) ? policy.capacity[id] : 1;
    if (typeof limit === "number") return [id, limit];
    const slots = props?.total_slots;
    if (typeof slots !== "number" || !Number.isSafeInteger(slots) || slots < 1) throw new Error("Invalid Gufo total_slots");
    return [id, slots];
  }));
  if (autoSlots && props && !capacity.gufo) throw new Error("Gufo is not available in host Pi");
  function select({ provider, model }: ModelSelector): ModelBinding {
    if (model !== undefined) return { provider, model };
    if (provider === "gufo") {
      const id = props?.model;
      if (typeof id !== "string" || !/^\S{1,512}$/.test(id)) throw new Error("Invalid Gufo primary model");
      return { provider, model: id };
    }
    const ids = new Set(models.filter(m => m.provider === provider && m.input?.includes("text") &&
      Number.isSafeInteger(m.contextWindow) && m.contextWindow > 0).map(m => m.id));
    const [id] = ids;
    if (!id || ids.size !== 1) throw new Error(`Expected exactly one available text model for ${provider}`);
    return { provider, model: id };
  }
  const defaultModel = fallback ? select(fallback) : selected && { provider: selected.provider, model: selected.id };
  if (!defaultModel) throw new Error("No default model is configured in host Pi");
// @relation(RF-SW-FLOOR-113, scope=range_end)
// @relation(RF-SW-FLOOR-199, scope=range_end)
  const byKey = new Map(models.map(model => [bindingKey({ provider: model.provider, model: model.id }), model]));
  // @relation(RF-SW-FLOOR-182, scope=range_start, role=Implementation)
  const levels = new Map<string, { levels?: string[]; defaultThinkingLevel?: string }>();
  const bindingOf = (agent: AgentDefinition) => typeof agent.model === "object" ? select(agent.model) : modelBinding(agent.model, defaultModel);
  const bindingsOf = (agents: AgentDefinition[]) => [defaultModel, ...agents.map(bindingOf)];
  async function probeThinkingLevels(agents: AgentDefinition[]) {
    const missing = [...new Map(bindingsOf(agents).map(binding => [bindingKey(binding), binding])).values()]
      .filter(binding => !levels.has(bindingKey(binding)));
    if (!missing.length) return;
    // One throwaway offline session; no inference and no session file is involved.
    const probe = new PiRpc(executable, [...hostResourceFlags, "--offline", "--no-session", "--no-context-files"], home, env);
    try {
      for (const binding of missing) {
        const key = bindingKey(binding);
        try {
          await probe.command("set_model", { provider: binding.provider, modelId: binding.model });
          const [state, available] = await Promise.all([
            probe.command<{ thinkingLevel?: string }>("get_state"),
            probe.command<{ levels?: unknown }>("get_available_thinking_levels"),
          ]);
          // An older or unusual host may not answer a probe; an unprobed model simply
          // offers no level list, and resolve() still refuses models the catalog lacks.
          levels.set(key, {
            ...(Array.isArray(available?.levels) && available.levels.every(isThinkingLevel)
              ? { levels: [...available.levels] } : {}),
            ...(isThinkingLevel(state?.thinkingLevel) ? { defaultThinkingLevel: state.thinkingLevel } : {}),
          });
        } catch { /* Leave the binding unprobed; resolve() reports availability. */ }
      }
    } finally { await probe.close(true); }
  }
  // @relation(RF-SW-FLOOR-182, scope=range_end)
  return { ...host, defaultModel, capacity,
    // @relation(RF-SW-FLOOR-182, scope=range_start, role=Implementation)
    probeThinkingLevels,
    // @relation(RF-SW-FLOOR-182, scope=range_end)
    resolve(agents) {
      const resolved = agents.map(agent => ({ ...structuredClone(agent), model: bindingOf(agent) }));
      const bindings = [defaultModel, ...resolved.map(a => a.model)];
      const distinct = [...new Map(bindings.map(b => [bindingKey(b), b])).values()];
      const frozen = distinct.map((binding, index) => {
        const model = byKey.get(bindingKey(binding));
        if (!model || !model.input?.includes("text") || !Number.isSafeInteger(model.contextWindow) || model.contextWindow < 1) {
          throw new Error(`Model ${binding.provider}/${binding.model} is not available in host Pi`);
        }
        // Do not publish a model's URL, headers, environment or credentials.
        const probed = levels.get(bindingKey(binding));
        return { id: index ? `model-${index + 1}` : "default", provider: model.provider, modelId: model.id,
          contextWindow: model.contextWindow, reasoning: model.reasoning, input: [...model.input],
          ...(Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0 && model.maxTokens <= model.contextWindow
            ? { maxOutputTokens: model.maxTokens } : {}),
          ...(probed?.levels ? { thinkingLevels: probed.levels } : {}),
          ...(probed?.defaultThinkingLevel ? { defaultThinkingLevel: probed.defaultThinkingLevel } : {}) };
      });
      // @relation(RF-SW-FLOOR-182, scope=range_start, role=Implementation)
      // A configured level the host Pi does not offer for the bound model is a
      // configuration error, reported before any session can start.
      for (const agent of resolved) {
        if (agent.thinkingLevel === undefined) continue;
        const probed = levels.get(bindingKey(agent.model));
        if (probed?.levels && !probed.levels.includes(agent.thinkingLevel)) {
          throw new Error(`Agent ${agent.id} thinking level ${agent.thinkingLevel} is not available in host Pi`);
        }
      }
      // @relation(RF-SW-FLOOR-182, scope=range_end)
      return { agents: resolved, models: frozen };
    },
  };
}
// @relation(RF-SW-FLOOR-076, scope=range_end)
