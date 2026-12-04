import { object, readUsage, type Entry, type SessionRecord, type UsageView } from "./session-transcript.ts";

const tokenFields = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "reasoning"] as const;
const usageFields = [...tokenFields, "cost"] as const;
type UsageField = typeof usageFields[number];

export interface UsageTotals {
  /** Number of eligible saved records, including ones without usage. */
  records: number;
  metrics: Record<UsageField, { value: number | null; recorded: number }>;
  providerCostRecords: number;
}

function usageTotals(): UsageTotals {
  return { records: 0, metrics: {
    input: { value: null, recorded: 0 }, output: { value: null, recorded: 0 },
    cacheRead: { value: null, recorded: 0 }, cacheWrite: { value: null, recorded: 0 },
    totalTokens: { value: null, recorded: 0 }, reasoning: { value: null, recorded: 0 },
    cost: { value: null, recorded: 0 },
  }, providerCostRecords: 0 };
}

type RecordedUsage = Pick<UsageView, "tokens" | "cost">;

function addUsage(totals: UsageTotals, usage: RecordedUsage | undefined) {
  totals.records++;
  for (const field of usageFields) {
    const value = field === "cost" ? usage?.cost?.total : usage?.tokens[field];
    if (value === undefined) continue;
    const metric = totals.metrics[field];
    metric.value = (metric.value ?? 0) + value;
    metric.recorded++;
    if (field === "cost" && usage?.cost?.totalFromProvider) totals.providerCostRecords++;
  }
  // totalTokens is Pi's recorded total, not a sum of categories: reasoning may
  // already be in output, and Pi can record additional provider-specific fields.
}

const attribution = (value: unknown) => typeof value === "string" && value.trim() ? value : null;
function time(value: unknown) {
  const ms = typeof value === "string" ? Date.parse(value) : typeof value === "number" ? new Date(value).getTime() : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

interface ModelUsage { provider: string | null; model: string | null; usage: UsageTotals }
interface ResponseUsage {
  line: number; timestamp: string | null; provider: string | null; model: string | null;
  usage: RecordedUsage | null;
}

/** Project the saved session, not any one branch or the transcript filters. */
export function sessionStatistics(header: Entry, entries: SessionRecord[], unreadable: number) {
  let first = time(header.timestamp), last = first;
  let toolCalls = 0;
  const seen = new Set<string>();
  const usage = usageTotals(), assistantUsage = usageTotals(), otherUsage = usageTotals();
  const responses: ResponseUsage[] = [];
  const models = new Map<string, ModelUsage>();
  const tools = new Map<string | null, number>();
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
    if (assistant && Array.isArray(message.content)) {
      for (const item of message.content) {
        const call = object(item);
        if (call?.type !== "toolCall") continue;
        const name = attribution(call.name);
        tools.set(name, (tools.get(name) ?? 0) + 1);
        toolCalls++;
      }
    }
    const source = assistant || (message?.role === "toolResult" && "usage" in message) ? message
      : entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary" ? entry : null;
    if (!source) continue;
    const provider = attribution(source.provider), model = attribution(source.responseModel) ?? attribution(source.model);
    const recorded = readUsage(source);
    if (assistant) responses.push({ line, timestamp: timestamp === undefined ? null : new Date(timestamp).toISOString(),
      provider, model, usage: recorded ?? null });
    addUsage(usage, recorded);
    addUsage(assistant ? assistantUsage : otherUsage, recorded);
    const key = JSON.stringify([provider, model]);
    let group = models.get(key);
    if (!group) models.set(key, group = { provider, model, usage: usageTotals() });
    addUsage(group.usage, recorded);
  }
  return { responses, summary: {
    firstActivity: first === undefined ? null : new Date(first).toISOString(),
    lastActivity: last === undefined ? null : new Date(last).toISOString(),
    spanMs: first === undefined || last === undefined ? null : last - first,
    assistantResponses: responses.length, toolCalls, unreadable, usage, assistantUsage, otherUsage,
    byModel: [...models.values()],
    byTool: [...tools].map(([name, calls]) => ({ name, calls })).sort((a, b) => b.calls - a.calls),
  } };
}
