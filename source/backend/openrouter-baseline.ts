// @relation(RF-SW-FLOOR-110, RF-SW-FLOOR-111, RF-SW-FLOOR-112, scope=range_start, role=Implementation)
import { object, type UsageView } from "./session-transcript.ts";
import { safeRead } from "./storage.ts";
// @relation(RF-SW-FLOOR-110, RF-SW-FLOOR-111, RF-SW-FLOOR-112, scope=range_end)

// @relation(RF-SW-FLOOR-111, scope=range_start, role=Implementation)
export async function loadOpenRouterProxies(configRoot: string) {
  const proxies = new Map<string, string>();
  try {
    const config = object(JSON.parse(await safeRead(configRoot, "openrouter-baseline.json")));
    const mappings = object(config?.proxies);
    const id = /^[\w.~:-]+\/[\w.~/:-]+$/;
    if (!config || Object.keys(config).some(key => key !== "proxies") || !mappings) throw new Error();
    for (const [source, target] of Object.entries(mappings)) {
      if (!id.test(source) || typeof target !== "string" || !id.test(target)) throw new Error();
      proxies.set(source, target);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Ignoring invalid openrouter-baseline.json");
    proxies.clear();
  }
  return proxies;
}
// @relation(RF-SW-FLOOR-111, scope=range_end)

// @relation(RF-SW-FLOOR-112, scope=range_start, role=Implementation)
const catalogURL = "https://openrouter.ai/api/v1/models";
const hour = 60 * 60 * 1000;
const minute = 60 * 1000;
// @relation(RF-SW-FLOOR-112, scope=range_end)
// @relation(RF-SW-FLOOR-110, scope=range_start, role=Implementation)
const aliases = new Map([
  ["anthropic/claude-sonnet-4-5-20250929", "anthropic/claude-sonnet-4.5"],
  ["anthropic/claude-opus-4-5-20251101", "anthropic/claude-opus-4.5"],
  ["anthropic/claude-sonnet-4-6", "anthropic/claude-sonnet-4.6"],
  ["anthropic/claude-opus-4-6", "anthropic/claude-opus-4.6"],
]);
// @relation(RF-SW-FLOOR-110, scope=range_end)
// @relation(RF-SW-FLOOR-110, RF-SW-FLOOR-112, scope=range_start, role=Implementation)
const rateKeys = ["prompt", "completion", "input_cache_read", "input_cache_write", "input_cache_write_1h", "internal_reasoning", "request"] as const;
type Rates = Partial<Record<typeof rateKeys[number], number>>;
type Catalog = Map<string, Rates>;
export interface BaselineRecord { provider: string | null; model: string | null; tokens?: UsageView["tokens"] }
// @relation(RF-SW-FLOOR-110, RF-SW-FLOOR-112, scope=range_end)

// @relation(RF-SW-FLOOR-112, scope=range_start, role=Implementation)
function parseCatalog(payload: unknown): Catalog {
  const rows = object(payload)?.data;
  if (!Array.isArray(rows)) throw new Error("Invalid OpenRouter model catalog");
  const models: Catalog = new Map(), canonical = new Map<string, Rates | null>();
  for (const row of rows) {
    const model = object(row), pricing = object(model?.pricing);
    if (typeof model?.id !== "string" || !pricing) continue;
    const rates: Rates = {};
    for (const key of rateKeys) {
      const raw = pricing[key];
      if (typeof raw !== "number" && (typeof raw !== "string" || !raw.trim())) continue;
      const value = Number(raw);
      if (Number.isFinite(value) && value >= 0) rates[key] = value;
    }
    if (rates.prompt === undefined || rates.completion === undefined) continue;
    models.set(model.id, rates);
    // Batch/free/other variants can share a canonical slug with the regular model.
    if (typeof model.canonical_slug === "string" && !model.id.includes(":")) {
      canonical.set(model.canonical_slug, canonical.has(model.canonical_slug) ? null : rates);
    }
  }
  if (!models.size) throw new Error("Empty OpenRouter model catalog");
  for (const [slug, rates] of canonical) if (rates && !models.has(slug)) models.set(slug, rates);
  return models;
}
// @relation(RF-SW-FLOOR-112, scope=range_end)

// @relation(RF-SW-FLOOR-110, scope=range_start, role=Implementation)
function recordCost(catalog: Catalog, proxies: ReadonlyMap<string, string>, { provider, model, tokens }: BaselineRecord) {
  if (!provider || !model || !tokens) return;
  const publisher = provider === "openai-codex" ? "openai" : provider;
  const proxy = proxies.get(`${provider}/${model}`);
  if (!proxy && provider !== "openrouter" && model.includes("/") && !model.startsWith(`${publisher}/`)) return;
  const key = proxy ?? (model.includes("/") ? model : `${publisher}/${model}`);
  const rates = catalog.get(key) ?? (proxy ? undefined : catalog.get(aliases.get(key) ?? ""));
  if (!rates) return;
  const { input, output, cacheRead, cacheWrite, cacheWrite1h = 0, reasoning, imageOutput = 0 } = tokens;
  if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined ||
      cacheWrite1h > cacheWrite || imageOutput > 0 || (reasoning !== undefined && reasoning > output)) return;
  if ((cacheRead && rates.input_cache_read === undefined) ||
      (cacheWrite > cacheWrite1h && rates.input_cache_write === undefined) ||
      (cacheWrite1h && rates.input_cache_write_1h === undefined)) return;
  const completion = rates.completion!;
  if (rates.internal_reasoning !== undefined && rates.internal_reasoning !== completion && reasoning === undefined && output > 0) return;
  const cost = input * rates.prompt! + (output - (reasoning ?? 0)) * completion +
    (reasoning ?? 0) * (rates.internal_reasoning ?? completion) + cacheRead * (rates.input_cache_read ?? 0) +
    (cacheWrite - cacheWrite1h) * (rates.input_cache_write ?? 0) + cacheWrite1h * (rates.input_cache_write_1h ?? 0) + (rates.request ?? 0);
  if (Number.isFinite(cost)) return { cost, proxy };
}
// @relation(RF-SW-FLOOR-110, scope=range_end)

// @relation(RF-SW-FLOOR-110, RF-SW-FLOOR-112, scope=range_start, role=Implementation)
export class OpenRouterPricing {
  private snapshot?: { catalog: Catalog; fetchedAt: number };
  private pending?: Promise<void>;
  private refreshAt = -Infinity;

  private readonly request: typeof fetch;
  private readonly now: () => number;

  private readonly proxies: ReadonlyMap<string, string>;

  constructor(request = fetch, now = Date.now, proxies: ReadonlyMap<string, string> = new Map()) {
    this.request = request;
    this.now = now;
    this.proxies = proxies;
  }

  async load() {
    if (!this.pending && this.now() >= this.refreshAt) {
      this.pending = this.refresh().finally(() => { this.pending = undefined; });
    }
    // A cold load waits briefly; refreshes with a usable snapshot don't block the viewer.
    if (!this.snapshot) await this.pending;
    const snapshot = this.snapshot;
    const stale = !!snapshot && this.now() - snapshot.fetchedAt >= hour;
    return (records: Iterable<BaselineRecord>, totalRecords: number) => {
      let value: number | null = null, priced = 0;
      const proxiesUsed = new Set<string>();
      if (snapshot) for (const record of records) {
        const result = recordCost(snapshot.catalog, this.proxies, record);
        if (!result) continue;
        value = (value ?? 0) + result.cost;
        if (result.proxy) proxiesUsed.add(result.proxy);
        priced++;
      }
      return { value, priced, totalRecords, proxiesUsed: [...proxiesUsed].sort(),
        fetchedAt: snapshot ? new Date(snapshot.fetchedAt).toISOString() : null, stale };
    };
  }

  private async refresh() {
    try {
      const response = await this.request(catalogURL, { signal: AbortSignal.timeout(2500), redirect: "error" });
      if (!response.ok) throw new Error("OpenRouter model catalog unavailable");
      const catalog = parseCatalog(await response.json());
      const fetchedAt = this.now();
      this.snapshot = { catalog, fetchedAt };
      this.refreshAt = fetchedAt + hour;
    } catch {
      this.refreshAt = this.now() + minute;
    }
  }
}
// @relation(RF-SW-FLOOR-110, RF-SW-FLOOR-112, scope=range_end)
