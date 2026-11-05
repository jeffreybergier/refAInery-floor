import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { readJSON, Store } from "./storage.ts";
import { Registry } from "./registry.ts";
import { resolveModelLimits, resolveOutputLimit, validateModelLimits, type ModelLimits } from "./model-limits.ts";
import { defaultSchedulerSettings, type SchedulerSettings } from "./scheduler.ts";
import type { GitPublisher } from "./git-publisher.ts";
import type { AgentDefinition } from "./agent-config.ts";

export interface ModelBinding { provider: string; model: string }
export type ProviderAuth = { type: "none" } | { type: "api-key"; credentialRef: string } |
  { type: "header"; credentialRef: string; headerName: string; prefix?: string };
export type Adapter = "openrouter" | "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
export interface ModelPricing {
  currency: "USD"; unit: "per-million-tokens";
  input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null;
}
export interface OfferedModel {
  id: string; contextWindow: number; maxOutputTokens?: number; tools: boolean;
  reasoning?: boolean; input?: ("text" | "image")[]; pricing?: ModelPricing | null;
}
export interface ProviderDefinition {
  id: string; name: string; adapter: Adapter; baseUrl: string; auth: ProviderAuth;
  allowedSimultaneousSessions: number; models?: OfferedModel[];
}
export interface ProviderConfiguration extends ModelLimits {
  schemaVersion: 1; defaultModel: ModelBinding; providers: ProviderDefinition[];
  scheduler: SchedulerSettings;
}
export interface FrozenModel {
  id: string; provider: string; modelId: string; contextWindow: number;
  compactionReserveTokens?: number; maxOutputTokens?: number;
  connection?: { adapter: Adapter; baseUrl: string; auth: ProviderAuth };
  pricing?: ModelPricing | null; tools?: true; reasoning?: boolean; input?: ("text" | "image")[];
  registrySnapshotId?: string; registryPath?: string;
}
export const bindingKey = (binding: ModelBinding) => JSON.stringify([binding.provider, binding.model]);
export const modelBinding = (model: string | ModelBinding | undefined, fallback: ModelBinding): ModelBinding =>
  model === undefined ? { ...fallback } : typeof model === "string" ? { provider: fallback.provider, model } : { ...model };
export const apiFor = (adapter: Adapter) => adapter === "openrouter" ? "openai-completions" : adapter;
const schema = JSON.parse(readFileSync(new URL("../../schemas/config/v1/providers.schema.json", import.meta.url), "utf8"));
const validate = new Ajv2020({ strict: true }).compile<ProviderConfiguration>(schema);

export function validateProviders(value: unknown): ProviderConfiguration {
  if (!validate(value)) throw new Error("Invalid providers.json: " + new Ajv2020().errorsText(validate.errors));
  const config = structuredClone(value);
  const ids = new Set<string>();
  for (const provider of config.providers) {
    if (["__proto__", "constructor", "prototype", "faux"].includes(provider.id) || ids.has(provider.id)) throw new Error("Invalid or duplicate provider ID");
    ids.add(provider.id);
    const url = new URL(provider.baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("Provider endpoint must be an HTTP(S) URL without credentials, query, or fragment");
    }
    if (provider.auth.type === "header" && ["host", "content-length", "content-type"].includes(provider.auth.headerName.toLowerCase())) {
      throw new Error("Invalid credential header");
    }
    if (provider.adapter === "google-generative-ai" && provider.auth.type !== "api-key") {
      throw new Error("Pi's Google adapter requires API-key authentication and does not support a scoped custom fetch");
    }
    if (!provider.models && provider.adapter !== "openrouter") throw new Error("This provider requires explicit model metadata");
    if (provider.models && new Set(provider.models.map(m => m.id)).size !== provider.models.length) throw new Error("Duplicate provider model");
    for (const model of provider.models ?? []) {
      if (model.maxOutputTokens !== undefined && model.maxOutputTokens > model.contextWindow) throw new Error("Output capacity exceeds context");
      if (provider.adapter === "anthropic-messages" && model.maxOutputTokens === undefined) throw new Error("Anthropic Messages requires explicit output capacity");
    }
  }
  if (!ids.has(config.defaultModel.provider)) throw new Error("Default model refers to an unknown provider");
  validateModelLimits(config);
  config.scheduler = { ...defaultSchedulerSettings, ...config.scheduler };
  return config;
}

/** Read-only best-effort migration: existing operator model.json remains usable.
 * New installations author providers.json. Nothing rewrites the mounted config.
 */
export async function providerConfiguration(root: string): Promise<ProviderConfiguration> {
  try { return validateProviders(await readJSON(`${root}/providers.json`)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const old = await readJSON<{ provider: string; model: string; registry: string } & ModelLimits>(`${root}/model.json`);
  if (old.provider !== "openrouter" || old.registry !== "https://openrouter.ai/api/v1/models" ||
      Object.keys(old).some(key => !["provider", "model", "registry", "contextWindow", "compactionReserveTokens"].includes(key))) {
    throw new Error("Cannot migrate model.json; author providers.json explicitly");
  }
  return validateProviders({ schemaVersion: 1, defaultModel: { provider: "openrouter", model: old.model },
    ...(old.contextWindow === undefined ? {} : { contextWindow: old.contextWindow }),
    ...(old.compactionReserveTokens === undefined ? {} : { compactionReserveTokens: old.compactionReserveTokens }),
    providers: [{ id: "openrouter", name: "OpenRouter", adapter: "openrouter", baseUrl: "https://openrouter.ai/api/v1",
      auth: { type: "api-key", credentialRef: "OPENROUTER_API_KEY" }, allowedSimultaneousSessions: 1 }] });
}

export function requiredCredentials(config: ProviderConfiguration) {
  return [...new Set(["GITHUB_TOKEN", ...config.providers.flatMap(p => p.auth.type === "none" ? [] : [p.auth.credentialRef])])];
}
export function validateCredentials(config: ProviderConfiguration, supplied: Record<string, string>) {
  const result: Record<string, string> = Object.create(null);
  for (const name of requiredCredentials(config)) {
    if (typeof supplied?.[name] !== "string" || !supplied[name].trim() || /[\r\n]/.test(supplied[name])) {
      throw new Error(`Required credential unavailable: ${name}`);
    }
    result[name] = supplied[name];
  }
  return result;
}

/** Catalog discovery is provider-scoped. Static metadata needs no network;
 * OpenRouter snapshots retain the existing scoped publication guarantees.
 */
export class ProviderCatalogs {
  private registries = new Map<string, Registry>();
  readonly config: ProviderConfiguration;
  readonly store: Store;
  constructor(config: ProviderConfiguration, store: Store,
    publisher?: GitPublisher, fetcher: typeof fetch = fetch) {
    this.config = config; this.store = store;
    for (const provider of config.providers) if (!provider.models) {
      this.registries.set(provider.id, new Registry(store, "https://openrouter.ai/api/v1/models", fetcher,
        provider.id, publisher, `registry/providers/${provider.id}`));
    }
  }
  async start() {
    try {
      await Promise.all([...this.registries.values()].map(r => r.start()));
      for (const registry of this.registries.values()) {
        if (!registry.current || registry.reference().registryFreshness !== "fresh") throw new Error("Fresh provider catalog required");
      }
    } catch (error) { await this.stop(); throw error; }
  }
  async stop() { await Promise.all([...this.registries.values()].map(r => r.stop())); }
  freeze(binding: ModelBinding, id: string): FrozenModel {
    const provider = this.config.providers.find(p => p.id === binding.provider);
    if (!provider) throw new Error("Unknown configured provider");
    let offered = provider.models?.find(m => m.id === binding.model);
    const registry = this.registries.get(provider.id);
    if (registry) {
      if (registry.reference().registryFreshness !== "fresh") throw new Error("Fresh provider catalog required");
      const row = registry.current?.models.find(m => m.id === binding.model);
      if (row) {
        const price = (key: string) => {
          const value = row.pricing[key];
          const normalized = Number(value) * 1e6;
          return typeof value === "string" && Number.isFinite(normalized) && normalized >= 0 ? normalized : null;
        };
        const top = row.top_provider as { max_completion_tokens?: unknown } | undefined;
        offered = { id: row.id, contextWindow: row.context_length, tools: row.supported_parameters?.includes("tools") ?? false,
          maxOutputTokens: resolveOutputLimit(top?.max_completion_tokens, row.context_length),
          reasoning: row.supported_parameters?.includes("reasoning") ?? false,
          input: ["text"], pricing: { currency: "USD", unit: "per-million-tokens",
            input: price("prompt"), output: price("completion"), cacheRead: price("input_cache_read"), cacheWrite: price("input_cache_write") } };
      }
    }
    if (!offered?.tools) throw new Error("Configured model unavailable or lacks verified tool support");
    if (offered.input && !offered.input.includes("text")) throw new Error("Configured model does not accept text");
    const limits = resolveModelLimits(this.config, offered.contextWindow);
    return { id, provider: provider.id, modelId: offered.id, ...limits,
      ...(offered.maxOutputTokens === undefined ? {} : { maxOutputTokens: Math.min(offered.maxOutputTokens, limits.contextWindow) }),
      connection: { adapter: provider.adapter, baseUrl: provider.baseUrl, auth: structuredClone(provider.auth) },
      pricing: structuredClone(offered.pricing ?? null), tools: true, reasoning: offered.reasoning ?? false, input: [...(offered.input ?? ["text"])],
      ...(registry?.current ? { registrySnapshotId: registry.current.id,
        registryPath: `${registry.prefix}/snapshots/${registry.current.fetchedAt.replace(/[:.]/g, "-")}-${registry.current.id}.json` } : {}) };
  }
  resolve(agents: AgentDefinition[]) {
    const bindings = [this.config.defaultModel, ...agents.map(agent => modelBinding(agent.model, this.config.defaultModel))];
    const distinct = [...new Map(bindings.map(b => [bindingKey(b), b])).values()];
    const models = distinct.map((binding, index) => this.freeze(binding, index ? `model-${index + 1}` : "default"));
    const resolved = structuredClone(agents);
    for (const agent of resolved) {
      agent.model = modelBinding(agent.model, this.config.defaultModel);
      const model = models.find(m => m.provider === (agent.model as ModelBinding).provider && m.modelId === (agent.model as ModelBinding).model)!;
      if (agent.availableTools.some(t => ["web_search", "web_fetch"].includes(t)) &&
          model.connection!.adapter !== "openrouter" &&
          !(model.connection!.adapter === "openai-responses" && !agent.availableTools.includes("web_fetch"))) {
        throw new Error(`Provider lacks requested native web capability for agent ${agent.id}`);
      }
    }
    return { agents: resolved, models };
  }
}
