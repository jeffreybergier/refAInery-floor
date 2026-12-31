// @relation(RF-SW-FLOOR-086, scope=range_start, role=Implementation)
import { object, readUsage, returnedAgents, stagedSpawn, type Entry, type SessionRecord, type UsageView } from "./session-transcript.ts";

import type { BaselineRecord } from "./openrouter-baseline.ts";

const tokenFields = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "reasoning"] as const;
const usageFields = [...tokenFields, "cost"] as const;
const mixFields = ["output", "reasoning"] as const;
type UsageField = typeof usageFields[number];
type Metric = { value: number | null; recorded: number };

export interface UsageTotals {
  /** Number of eligible saved records, including ones without usage. */
  records: number;
  metrics: Record<UsageField, Metric>;
  tokenMix: Record<typeof mixFields[number], Metric>;
  totalInput: Metric;
  inputCache: { read: number; total: number; recorded: number };
  providerCostRecords: number;
}

function usageTotals(): UsageTotals {
  return { records: 0, metrics: {
    input: { value: null, recorded: 0 }, output: { value: null, recorded: 0 },
    cacheRead: { value: null, recorded: 0 }, cacheWrite: { value: null, recorded: 0 },
    totalTokens: { value: null, recorded: 0 }, reasoning: { value: null, recorded: 0 },
    cost: { value: null, recorded: 0 },
  }, tokenMix: {
    output: { value: null, recorded: 0 }, reasoning: { value: null, recorded: 0 },
  }, totalInput: { value: null, recorded: 0 }, inputCache: { read: 0, total: 0, recorded: 0 }, providerCostRecords: 0 };
}

type RecordedUsage = Pick<UsageView, "tokens" | "cost">;

function addMetric(metric: Metric, value: number) {
  metric.value = (metric.value ?? 0) + value;
  metric.recorded++;
}

function addUsage(totals: UsageTotals, usage: RecordedUsage | undefined) {
  totals.records++;
  for (const field of usageFields) {
    const value = field === "cost" ? usage?.cost?.total : usage?.tokens[field];
    if (value === undefined) continue;
    addMetric(totals.metrics[field], value);
    if (field === "cost" && usage?.cost?.totalFromProvider) totals.providerCostRecords++;
  }
// @relation(RF-SW-FLOOR-086, scope=range_end)
// @relation(RF-SW-FLOOR-087, scope=range_start, role=Implementation)
  if (!usage) return;
  const { input, cacheRead, cacheWrite, output, reasoning } = usage.tokens;
  if (input !== undefined || cacheRead !== undefined || cacheWrite !== undefined) {
    addMetric(totals.totalInput, (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0));
  }
  // Use only records with a complete input split for both sides of the rate.
  if (input !== undefined && cacheRead !== undefined && cacheWrite !== undefined) {
    totals.inputCache.read += cacheRead;
    totals.inputCache.total += input + cacheRead + cacheWrite;
    totals.inputCache.recorded++;
  }
  if (output !== undefined) {
    // Pi includes reasoning in output. Split per record, so an invalid or
    // unpaired reasoning count cannot subtract from a different response.
    const split = reasoning !== undefined && reasoning <= output;
    addMetric(totals.tokenMix.output, output - (split ? reasoning : 0));
    if (split) addMetric(totals.tokenMix.reasoning, reasoning);
  }
}
// @relation(RF-SW-FLOOR-087, scope=range_end)

// @relation(RF-SW-FLOOR-092, scope=line, role=Implementation)
const attribution = (value: unknown) => typeof value === "string" && value.trim() ? value : null;
// @relation(RF-SW-FLOOR-088, scope=range_start, role=Implementation)
export function time(value: unknown) {
  const ms = typeof value === "string" ? Date.parse(value) : typeof value === "number" ? new Date(value).getTime() : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}
// @relation(RF-SW-FLOOR-088, scope=range_end)

// @relation(RF-SW-FLOOR-092, scope=range_start, role=Implementation)
interface ModelUsage { provider: string | null; model: string | null; usage: UsageTotals }
interface ResponseUsage {
  line: number; timestamp: string | null; provider: string | null; model: string | null;
  usage: RecordedUsage | null;
}
// @relation(RF-SW-FLOOR-092, scope=range_end)

// @relation(RF-SW-FLOOR-089, scope=range_start, role=Implementation)
// @relation(RF-SW-FLOOR-200, scope=range_start, role=Implementation)
class ToolCounts extends Map<string | null, { name: string | null; calls: number; errors: number }> {
  errors = 0;
  add(name: string | null, calls: number, errors: number) {
    const row = this.get(name) ?? { name, calls: 0, errors: 0 };
    row.calls += calls;
    row.errors += errors;
    this.errors += errors;
    this.set(name, row);
  }
  rows() { return [...this.values()].sort((a, b) => b.calls - a.calls); }
}
// @relation(RF-SW-FLOOR-200, scope=range_end)

const activityCounts = () => ({ responses: 0, toolCalls: 0, toolErrors: 0, compactions: 0, subagentSpawns: 0, subagentReturns: 0 });
export type Activity = [timestamp: number | undefined, kind: keyof ReturnType<typeof activityCounts>, count: number];
// @relation(RF-SW-FLOOR-089, scope=range_end)
// @relation(RF-SW-FLOOR-090, scope=range_start, role=Implementation)
interface DelegationSpan { title: string; startMs: number | null; endMs: number | null }

function saveEndpoint(spans: Map<string, DelegationSpan>, agentId: string, title: string,
  endpoint: "startMs" | "endMs", timestamp: number | undefined) {
  if (timestamp === undefined) return;
  let span = spans.get(agentId);
  if (!span) spans.set(agentId, span = { title, startMs: null, endMs: null });
  span[endpoint] ??= timestamp;
}
// @relation(RF-SW-FLOOR-090, scope=range_end)

// @relation(RF-SW-FLOOR-089, scope=range_start, role=Implementation)
export function activityBuckets(first: number | undefined, last: number | undefined, events: Activity[]) {
  const widthMs = first === undefined || last === undefined ? null : Math.max(1000, Math.ceil((last - first + 1) / 20));
  const buckets = widthMs === null || first === undefined || last === undefined ? []
    : Array.from({ length: Math.floor((last - first) / widthMs) + 1 }, activityCounts);
  const undated = activityCounts();
  for (const [timestamp, kind, count] of events) {
    const bucket = timestamp === undefined || first === undefined || widthMs === null
      ? undated : buckets[Math.floor((timestamp - first) / widthMs)];
    bucket[kind] += count;
  }
  return { widthMs, buckets, undated };
}
// @relation(RF-SW-FLOOR-089, scope=range_end)

// @relation(RF-SW-FLOOR-086, RF-SW-FLOOR-088, RF-SW-FLOOR-089, RF-SW-FLOOR-090, RF-SW-FLOOR-091, RF-SW-FLOOR-092, scope=range_start, role=Implementation)
/** Project the saved session, not any one branch or the transcript filters. */
export function sessionStatistics(header: Entry, entries: SessionRecord[], unreadable: number, managed: boolean) {
  let first = time(header.timestamp), last = first;
  let toolCalls = 0;
  const seen = new Set<string>();
  const usage = usageTotals(), assistantUsage = usageTotals(), otherUsage = usageTotals();
  const responses: ResponseUsage[] = [];
  const pricingRecords: BaselineRecord[] = [];
  const events: Activity[] = [];
  const delegations = new Map<string, DelegationSpan>();
  const models = new Map<string, ModelUsage>();
  const tools = new ToolCounts();
// @relation(RF-SW-FLOOR-086, RF-SW-FLOOR-088, RF-SW-FLOOR-089, RF-SW-FLOOR-090, RF-SW-FLOOR-091, RF-SW-FLOOR-092, scope=range_end)
// @relation(RF-SW-FLOOR-088, scope=range_start, role=Implementation)
  for (const { line, entry } of entries) {
    if (typeof entry.id === "string" && entry.id) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
    }
    const message = entry.type === "message" ? object(entry.message) : null;
    const timestamp = time(entry.timestamp) ?? time(message?.timestamp);
    if (timestamp !== undefined) {
      first = first === undefined ? timestamp : Math.min(first, timestamp);
      last = last === undefined ? timestamp : Math.max(last, timestamp);
    }
    const assistant = message?.role === "assistant";
// @relation(RF-SW-FLOOR-088, scope=range_end)
// @relation(RF-SW-FLOOR-091, scope=range_start, role=Implementation)
    let calls = 0;
    if (assistant && Array.isArray(message.content)) {
      for (const item of message.content) {
        const call = object(item);
        if (call?.type !== "toolCall") continue;
        const name = attribution(call.name);
        tools.add(name, 1, 0);
        calls++;
      }
    }
// @relation(RF-SW-FLOOR-091, scope=range_end)
// @relation(RF-SW-FLOOR-088, RF-SW-FLOOR-089, RF-SW-FLOOR-091, scope=range_start, role=Implementation)
    if (assistant) {
      events.push([timestamp, 'responses', 1]);
      if (calls) events.push([timestamp, 'toolCalls', calls]);
      toolCalls += calls;
    }
    if (message?.role === "toolResult" && message.isError === true) {
      events.push([timestamp, 'toolErrors', 1]);
      tools.add(attribution(message.toolName), 0, 1);
    }
    if (entry.type === "compaction" || message?.role === "compactionSummary") events.push([timestamp, 'compactions', 1]);
// @relation(RF-SW-FLOOR-088, RF-SW-FLOOR-089, RF-SW-FLOOR-091, scope=range_end)
// @relation(RF-SW-FLOOR-089, RF-SW-FLOOR-090, scope=range_start, role=Implementation)
    if (managed) {
      const spawn = message && stagedSpawn(message);
      if (spawn) {
        events.push([timestamp, 'subagentSpawns', 1]);
        saveEndpoint(delegations, spawn.agentId, spawn.title, "startMs", timestamp);
      }
      const custom = entry.type === "custom_message" ? entry : message?.role === "custom" ? message : null;
      if (custom) {
        const returned = [...returnedAgents(custom)];
        if (returned.length) events.push([timestamp, 'subagentReturns', returned.length]);
        for (const { agentId, title } of returned) {
          if (agentId) saveEndpoint(delegations, agentId, title, "endMs", timestamp);
        }
      }
    }
// @relation(RF-SW-FLOOR-089, RF-SW-FLOOR-090, scope=range_end)
// @relation(RF-SW-FLOOR-086, RF-SW-FLOOR-087, RF-SW-FLOOR-092, scope=range_start, role=Implementation)
    const source = assistant || (message?.role === "toolResult" && "usage" in message) ? message
      : entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary" ? entry : null;
    if (!source) continue;
    const provider = attribution(source.provider), model = attribution(source.responseModel) ?? attribution(source.model);
    const recorded = readUsage(source);
    if (recorded) pricingRecords.push({ provider, model, tokens: recorded.tokens });
    if (assistant) responses.push({ line, timestamp: timestamp === undefined ? null : new Date(timestamp).toISOString(),
      provider, model, usage: recorded ?? null });
    addUsage(usage, recorded);
    addUsage(assistant ? assistantUsage : otherUsage, recorded);
    const key = JSON.stringify([provider, model]);
    let group = models.get(key);
    if (!group) models.set(key, group = { provider, model, usage: usageTotals() });
    addUsage(group.usage, recorded);
  }
// @relation(RF-SW-FLOOR-086, RF-SW-FLOOR-087, RF-SW-FLOOR-092, scope=range_end)
// @relation(RF-SW-FLOOR-086, RF-SW-FLOOR-087, RF-SW-FLOOR-088, RF-SW-FLOOR-089, RF-SW-FLOOR-090, RF-SW-FLOOR-091, RF-SW-FLOOR-092, scope=range_start, role=Implementation)
  return { responses, events, pricingRecords, summary: {
    firstActivity: first === undefined ? null : new Date(first).toISOString(),
    lastActivity: last === undefined ? null : new Date(last).toISOString(),
    spanMs: first === undefined || last === undefined ? null : last - first,
    assistantResponses: responses.length, toolCalls, unreadable, usage, assistantUsage, otherUsage,
    activity: { ...activityBuckets(first, last, events), delegations: [...delegations.values()] },
    byModel: [...models.values()],
    byTool: tools.rows(), toolErrors: tools.errors,
  } };
}
// @relation(RF-SW-FLOOR-086, RF-SW-FLOOR-087, RF-SW-FLOOR-088, RF-SW-FLOOR-089, RF-SW-FLOOR-090, RF-SW-FLOOR-091, RF-SW-FLOOR-092, scope=range_end)

// @relation(RF-SW-FLOOR-093, scope=range_start, role=Implementation)
type SessionStatistics = ReturnType<typeof sessionStatistics>;

function mergeUsage(target: UsageTotals, source: UsageTotals) {
  target.records += source.records;
  target.providerCostRecords += source.providerCostRecords;
  for (const field of usageFields) mergeMetric(target.metrics[field], source.metrics[field]);
  for (const field of mixFields) mergeMetric(target.tokenMix[field], source.tokenMix[field]);
  mergeMetric(target.totalInput, source.totalInput);
  target.inputCache.read += source.inputCache.read;
  target.inputCache.total += source.inputCache.total;
  target.inputCache.recorded += source.inputCache.recorded;
}

function mergeMetric(target: Metric, source: Metric) {
  if (source.value !== null) target.value = (target.value ?? 0) + source.value;
  target.recorded += source.recorded;
}
// @relation(RF-SW-FLOOR-093, scope=range_end)

// @relation(RF-SW-FLOOR-093, scope=range_start, role=Implementation)
export function combineStatistics(sessions: SessionStatistics[]) {
  let first: number | undefined, last: number | undefined;
  let assistantResponses = 0, toolCalls = 0, unreadable = 0;
  const usage = usageTotals(), assistantUsage = usageTotals(), otherUsage = usageTotals();
  const models = new Map<string, ModelUsage>(), tools = new ToolCounts();
  for (const { summary } of sessions) {
    const start = time(summary.firstActivity), end = time(summary.lastActivity);
    if (start !== undefined) first = Math.min(first ?? start, start);
    if (end !== undefined) last = Math.max(last ?? end, end);
    assistantResponses += summary.assistantResponses;
    toolCalls += summary.toolCalls;
    unreadable += summary.unreadable;
    mergeUsage(usage, summary.usage);
    mergeUsage(assistantUsage, summary.assistantUsage);
    mergeUsage(otherUsage, summary.otherUsage);
    for (const { provider, model, usage } of summary.byModel) {
      const key = JSON.stringify([provider, model]);
      let group = models.get(key);
      if (!group) models.set(key, group = { provider, model, usage: usageTotals() });
      mergeUsage(group.usage, usage);
    }
    for (const { name, calls, errors } of summary.byTool) tools.add(name, calls, errors);
  }
  return {
    firstActivity: first === undefined ? null : new Date(first).toISOString(),
    lastActivity: last === undefined ? null : new Date(last).toISOString(),
    spanMs: first === undefined || last === undefined ? null : last - first,
    assistantResponses, toolCalls, unreadable, usage, assistantUsage, otherUsage,
    activity: { ...activityBuckets(first, last, sessions.flatMap(session => session.events)),
      delegations: sessions.flatMap(session => session.summary.activity.delegations) },
    byModel: [...models.values()],
    byTool: tools.rows(), toolErrors: tools.errors,
  };
}
// @relation(RF-SW-FLOOR-093, scope=range_end)
