import type { TimelineItem } from "./timeline.ts";
import type { Inference } from "./pi.ts";
import type { FrozenModel } from "./providers.ts";

export const previewCharacters = 1600;
export const previewBlocks = 16;
export function clipped(text: string, limit: number) {
  let value = "", count = 0;
  for (const character of text) {
    if (count++ === limit) return { text: value, truncated: true };
    value += character;
  }
  return { text: value, truncated: false };
}
const short = (text: string, limit = 160) => {
  const result = clipped(text.replace(/\s+/g, " ").trim(), limit);
  return result.text + (result.truncated ? "…" : "");
};
export const searchText = (text: string) => text.normalize("NFC").toLowerCase();

/** Presentation is a projection, never a rewrite of the source record. Mixed
 * messages retain block indexes; filtering cannot turn a tool into agent speech. */
export function summarize(item: TimelineItem) {
  const report = item.kind === "tool-result" && item.blocks.some(block => block.field === "details.report");
  const handoff = report ? "result" : item.blocks.find(block => block.handoff)?.handoff;
  const workflow = report || ["handoff", "return", "lifecycle"].includes(item.kind);
  const conversation = ["agent", "user", "system", "developer", "extension"].includes(item.kind);
  const message = conversation && item.blocks.some(b => b.kind === "image" || (b.kind === "text" && b.text.trim()));
  const calls = item.blocks.flatMap((block, index) => block.kind === "tool-call" ? [index] : []);
  // Tool-only failures are activity, not workflow events. The query's separate
  // override can surface them without changing their intrinsic tier. Keep
  // provider/message failures and run lifecycle errors independently visible.
  const toolError = !!item.isError && (item.kind === "tool-result" || item.kind === "shell" || !message && calls.length > 0);
  const level = report ? 1 : handoff ? 2 : toolError ? 3 : item.isError || workflow ? 1 : message ? 2
    : item.blocks.every(b => b.kind === "reasoning") ? 4 : 3;
  let remaining = previewCharacters;
  const blocks = item.blocks.slice(0, previewBlocks).map((block, index) => {
    const blockLevel = block.handoff ? 2 : toolError && ["text", "notice", "shell"].includes(block.kind) ? 3
      : workflow || item.isError && !toolError && ["text", "notice"].includes(block.kind) ? 1
      : conversation && ["text", "image"].includes(block.kind) ? 2
      : block.kind === "tool-call" ? 3 : 4;
    const narrative = block.kind === "handoff" || ["text", "reasoning", "workflow", "notice"].includes(block.kind) && (item.kind !== "tool-result" || report);
    const visible = (block.handoff || message || workflow || item.isError) && !["tool-call", "fields", "raw"].includes(block.kind);
    // Collapsed tool/configuration rows need summaries, not unused body copies.
    const sample = clipped(visible ? (narrative ? block.text.trimEnd() : block.text) : "", remaining);
    remaining -= [...sample.text].length;
    let summary = short(block.text);
    if (block.kind === "tool-call") {
      const original = (item.payload as any)?.message?.content?.[block.contentIndex!]?.arguments;
      const value = original?.command ?? original?.path ?? original?.filename ?? original?.title ?? original?.agent ?? original?.status;
      summary = typeof value === "string" ? short(value) : short(block.text);
    }
    if (block.kind === "fields") summary = "Inspect saved configuration";
    return { kind: block.kind, title: short(block.title, 120), index, level: blockLevel, handoff: block.handoff,
      contentIndex: block.contentIndex, field: block.field, text: sample.text,
      truncated: sample.truncated || !visible && !!block.text, summary };
  });
  return { kind: item.kind, title: short(item.title, 160), at: item.at,
    isError: !!item.isError, toolError, level, handoff, prominent: !!handoff || !!item.isError || workflow || message,
    singleCall: !message && calls.length === 1 ? calls[0] : null,
    totalBlocks: item.blocks.length, blocks, summary: short(item.blocks.map(b => b.text).join(" · ")),
    recordType: (item.payload as any)?.type ?? "unknown" };
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
export function responseStats(message: any,
  models: readonly Pick<FrozenModel, "provider" | "modelId" | "connection" | "pricing">[] = []) {
  if (message?.role !== "assistant" || message.provider === "refainery") return null;
  // Without an unambiguous inference link, provider-bound sessions cannot turn
  // Pi's required numeric pricing placeholders into an asserted free response.
  const binding = models.find(m => m.provider === message.provider && m.modelId === message.model);
  const providerBound = !!binding?.connection || (binding?.pricing === null && message.usage?.cost?.total === 0);
  const usage: Record<string, number> = {};
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens"]) {
    if (finite(message.usage?.[key])) usage[key] = message.usage[key];
  }
  return { model: typeof message.model === "string" ? short(message.model) : null,
    provider: typeof message.provider === "string" ? short(message.provider) : null,
    stopReason: message.stopReason, usage,
    durationMs: finite(message.durationMs) ? message.durationMs : null,
    timingSource: finite(message.durationMs) ? "pi-elapsed" : null,
    cost: !providerBound && finite(message.usage?.cost?.total) ? { amount: message.usage.cost.total,
      source: message.provider === "faux" ? "faux-estimate" : "pi-estimate" } : null,
    round: null as number | null, inferenceId: null as string | null,
    startedAt: null as string | null, endedAt: null as string | null };
}
export function reportedCost(record: Inference) {
  const value = record.reportedCost as any;
  if (value?.currency !== "USD" || !["number", "string"].includes(typeof value.amount) || value.amount === "") return null;
  const amount = Number(value.amount);
  return finite(amount) ? amount : null;
}
export function attachInference(stats: NonNullable<ReturnType<typeof responseStats>>, record: Inference, round: number) {
  const amount = reportedCost(record);
  const elapsed = Date.parse(record.endedAt ?? "") - Date.parse(record.startedAt);
  return { ...stats, round, inferenceId: record.id, startedAt: record.startedAt, endedAt: record.endedAt,
    ...(stats.durationMs === null && finite(elapsed) ? { durationMs: elapsed, timingSource: "harness-elapsed" } : {}),
    model: record.actualModel ? short(record.actualModel) : stats.model,
    ...(Object.hasOwn(record, "estimatedCost") ? { cost: record.estimatedCost
      ? { amount: record.estimatedCost.amount, source: "frozen-pricing" } : null } : {}),
    ...(amount === null ? {} : { cost: { amount, source: "provider-reported" } }) };
}
