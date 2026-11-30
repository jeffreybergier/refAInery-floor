import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { bindingKey, modelBinding, providerConfiguration, type FrozenModel, type ModelBinding } from "./providers.ts";
import { PiRpc } from "./pi-rpc.ts";
import type { AgentDefinition } from "./agent-config.ts";

const exec = promisify(execFile);
const providerId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// Use the user's Pi skills and extensions, but do not approve workspace resources.
export const hostResourceFlags = ["--no-approve", "--no-mcp", "--no-prompt-templates", "--no-themes"];

interface PiModel { provider: string; id: string; contextWindow: number; maxTokens: number; reasoning: boolean; input: ("text" | "image")[] }
interface HostPolicy { defaultModel?: ModelBinding; capacity: Record<string, number> }

/** Only refAInery policy lives here. Pi resolves all transports and credentials. */
export async function hostPolicy(config: string): Promise<HostPolicy> {
  let value: any;
  try { value = JSON.parse(await readFile(join(config, "host.json"), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Invalid host.json");
    try {
      const legacy = await providerConfiguration(config);
      return { defaultModel: legacy.defaultModel,
        capacity: Object.fromEntries(legacy.providers.map(p => [p.id, p.allowedSimultaneousSessions])) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return { capacity: {} };
    }
  }
  const obj = (x: unknown) => x !== null && typeof x === "object" && !Array.isArray(x);
  const binding = value?.defaultModel;
  if (!obj(value) || value.schemaVersion !== 1 || Object.keys(value).some(k => !["schemaVersion", "defaultModel", "capacity"].includes(k)) ||
      (binding !== undefined && (!obj(binding) || Object.keys(binding).sort().join() !== "model,provider" ||
       typeof binding.provider !== "string" || !providerId.test(binding.provider) ||
       typeof binding.model !== "string" || !/^\S{1,512}$/.test(binding.model))) ||
      (value.capacity !== undefined && (!obj(value.capacity) || Object.entries(value.capacity).some(([key, n]) =>
        !providerId.test(key) || !Number.isSafeInteger(n) || (n as number) < 0)))) throw new Error("Invalid host.json");
  return { defaultModel: binding, capacity: value.capacity ?? {} };
}

export interface HostPiOptions { executable?: string; env?: NodeJS.ProcessEnv; toolAllowlist?: string }
export interface HostPi {
  executable: string; env: NodeJS.ProcessEnv; version: string; toolAllowlist: string;
  defaultModel: ModelBinding; capacity: Record<string, number>;
  resolve(agents: AgentDefinition[]): { agents: AgentDefinition[]; models: FrozenModel[] };
}

export async function discoverHostPi(config: string, options: HostPiOptions = {}): Promise<HostPi> {
  const policy = await hostPolicy(config);
  const env = { ...(options.env ?? process.env) };
  const home = env.HOME || homedir();
  const managed = join(home, ".pi/agent/bin/pi");
  const executable = options.executable ?? env.REFAINERY_PI_BIN ??
    (await access(managed, constants.X_OK).then(() => managed, () => "pi"));
  const toolAllowlist = options.toolAllowlist ?? env.REFAINERY_HOST_TOOL_ALLOWLIST ??
    join(env.XDG_CONFIG_HOME || join(home, ".config"), "refainery/host-tools.json");
  let version;
  try { version = (await exec(executable, ["--version"], { env, timeout: 10_000 })).stdout.trim(); }
  catch { throw new Error("Could not run host Pi; check REFAINERY_PI_BIN and PATH"); }
  if (!/^1\.7\.\d+$/.test(version)) throw new Error("This host runner has been validated with Pi 1.7.x only");
  // A neutral cwd avoids loading project-specific model or context state during discovery.
  const rpc = new PiRpc(executable, [...hostResourceFlags, "--offline", "--no-session", "--no-context-files"], home, env);
  let models: PiModel[], selected: PiModel | undefined;
  try {
    ({ models } = await rpc.command<{ models: PiModel[] }>("get_available_models"));
    ({ model: selected } = await rpc.command<{ model?: PiModel }>("get_state"));
  } finally { await rpc.close(); }
  const defaultModel = policy.defaultModel ?? (selected && { provider: selected.provider, model: selected.id });
  if (!defaultModel) throw new Error("No default model is configured in host Pi");
  const byKey = new Map(models.map(model => [bindingKey({ provider: model.provider, model: model.id }), model]));
  return { executable, env, version, toolAllowlist, defaultModel,
    capacity: Object.fromEntries([...new Set(models.map(m => m.provider))].map(id =>
      [id, Object.hasOwn(policy.capacity, id) ? policy.capacity[id]! : 1])),
    resolve(agents) {
      const resolved = agents.map(agent => ({ ...structuredClone(agent), model: modelBinding(agent.model, defaultModel) }));
      const bindings = [defaultModel, ...resolved.map(a => a.model)];
      const distinct = [...new Map(bindings.map(b => [bindingKey(b), b])).values()];
      return { agents: resolved, models: distinct.map((binding, index) => {
        const model = byKey.get(bindingKey(binding));
        if (!model || !model.input?.includes("text") || !Number.isSafeInteger(model.contextWindow) || model.contextWindow < 1) {
          throw new Error(`Model ${binding.provider}/${binding.model} is not available in host Pi`);
        }
        // Do not publish a model's URL, headers, environment or credentials.
        return { id: index ? `model-${index + 1}` : "default", provider: model.provider, modelId: model.id,
          contextWindow: model.contextWindow, reasoning: model.reasoning, input: [...model.input], pricing: null,
          ...(Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0 && model.maxTokens <= model.contextWindow
            ? { maxOutputTokens: model.maxTokens } : {}) };
      }) };
    },
  };
}
