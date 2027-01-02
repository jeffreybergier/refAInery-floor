import { managedEntryType, type ManagedSession } from "../pi-session-marker.ts";
import { renderSessionMarkdown } from "./session-markdown.ts";
import { documentPage, documentResponseLimit, prepareDocument, type DocumentLocator, type DocumentPiece } from "./session-documents.ts";

export type Entry = Record<string, unknown>;
export type SessionRecord = { line: number; entry: Entry };
export const object = (value: unknown): Entry | null => value && typeof value === "object" && !Array.isArray(value) ? value as Entry : null;
export interface TranscriptFilters {
  tier: 1 | 2 | 3 | 4;
  order: "asc" | "desc";
  errors: boolean;
  defaultErrors?: boolean; // Legacy ordinary Pi links default to showing failures.
  usage: boolean;
  plainText?: boolean;
  documents?: boolean;
}

const string = (value: unknown) => typeof value === "string" ? value : undefined;
const array = (value: unknown) => Array.isArray(value) ? value as unknown[] : [];
const failedStatus = (value: unknown) => value === "failed" || value === "blocked" || value === "timed_out" || value === "interrupted";
const reportStatus = (value: unknown) => value === "complete" || failedStatus(value);
const imageKind = /^image\/(?:png|jpeg|gif|webp)$/;
const pageSize = 50;
const modelLabel = (provider: unknown, model: unknown) => [string(provider), string(model)].filter(Boolean).join(" / ");
const textBlock = (block: Entry | null): block is Entry & { text: string } =>
  block?.type === "text" && typeof block.text === "string" && !!block.text.trim();
const imageBlock = (block: Entry | null): block is Entry & { mimeType: string; data: string } =>
  block?.type === "image" && typeof block.mimeType === "string" && imageKind.test(block.mimeType) && typeof block.data === "string";

type Piece = { format: "markdown" | "plain"; text: string } | { format: "image"; mimeType: string; data: string }
  | { format: "json"; value: unknown };
export const tokenKeys = ["input", "cacheRead", "cacheWrite", "output", "totalTokens", "reasoning", "imageOutput", "cacheWrite1h"] as const;
const costKeys = ["input", "cacheRead", "cacheWrite", "output", "total"] as const;
type Numbers<Key extends string> = Partial<Record<Key, number>>;
export interface UsageView {
  tokens: Numbers<typeof tokenKeys[number]>;
  cost?: Numbers<typeof costKeys[number]> & { totalFromProvider: boolean };
  durationMs?: number;
  stopReason?: string;
}

type Kind = "goal" | "agent-activity" | "report" | "spawn" | "prompt" | "answer" | "thinking" | "call" | "result" | "activity" | "error" | "usage" | "steering";
interface Card {
  kind: Kind;
  title: string;
  context?: string;
  failed?: boolean;
  usage?: UsageView;
  cacheMiss?: CacheMissView;
  delegationId?: string;
  returnedBy?: string;
  actor?: 'harness' | 'user' | 'agent';
  characters?: number;
  partKey?: string;
  body: Piece[];
}

const plain = (text: string): Piece => ({ format: "plain", text });
const md = (text: string): Piece => ({ format: "markdown", text });
const json = (value: unknown): Piece[] => value === undefined ? [] : [{ format: "json", value }];

function visibleBlock(block: Entry | null, markdown: boolean): Piece[] {
  if (textBlock(block)) return [(markdown ? md : plain)(block.text)];
  if (imageBlock(block)) {
    return [{ format: "image", mimeType: block.mimeType, data: block.data }];
  }
  return [];
}

function visibleContent(value: unknown, markdown: boolean): Piece[] {
  return typeof value === "string" ? (value.trim() ? [(markdown ? md : plain)(value)] : [])
    : array(value).flatMap(block => visibleBlock(object(block), markdown));
}

const nonnegative = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
function pickNumbers<Key extends string>(record: Entry, keys: readonly Key[]): Numbers<Key> {
  const values: Numbers<Key> = {};
  for (const key of keys) {
    const value = nonnegative(record[key]);
    if (value !== undefined) values[key] = value;
  }
  return values;
}

export function readUsage(source: Entry): Pick<UsageView, "tokens" | "cost"> | undefined {
  const raw = object(source.usage);
  if (!raw) return;
  const tokens = pickNumbers(raw, tokenKeys), rawCost = object(raw.cost);
  const costs = rawCost ? pickNumbers(rawCost, costKeys) : undefined;
  const cost = costs && Object.keys(costs).length ? { ...costs, totalFromProvider: rawCost?.totalFromProvider === true } : undefined;
  if (cost || Object.keys(tokens).length) return { tokens, cost };
}

// @relation(RF-SW-FLOOR-024, scope=range_start, role=Implementation)
/** Tier at which a response's model usage becomes visible. Model usage is tier 3
 * information, like tool usage and every other recorded usage; only a response
 * whose content is exclusively thinking keeps its usage at tier 4, with the
 * thinking it belongs to. */
function usageTier(content: unknown): 3 | 4 {
  let tier: 3 | 4 | undefined;
  for (const value of array(content)) {
    const block = object(value);
    if (textBlock(block) || imageBlock(block) || block?.type === "toolCall") tier = 3;
    else if (block?.type === "thinking" && (block.redacted || string(block.thinking)?.trim())) tier ??= 4;
  }
  // Empty, failed, or deferred responses can still carry usage; treat them as activity.
  return tier ?? 3;
}

// Cache miss projection mirrors the Pi interactive-mode notice (core/cache-stats.js and
// interactive-mode.js): the same previous-request tracking, noise floor, and display
// threshold, so RPC-driven runs surface the notice the TUI would have shown. Pi only
// detects this in interactive mode; the setting flag alone does nothing over RPC.
const MISS_NOISE_FLOOR_TOKENS = 1024;
const NOTICE_MIN_MISSED_TOKENS = 20_000;
const NOTICE_MIN_MISSED_COST = 0.1;
export interface CacheMissView { missedTokens: number; missedCost: number; idleMs: number; modelChanged: boolean }

type PreviousRequest = { promptTokens: number; modelKey: string; timestamp: number; reportedCache: boolean };

/** Prompt-billing tokens of one request, or undefined when the record carries no usable usage. */
function promptUsage(source: Entry | null | undefined) {
  const usage = source && readUsage(source);
  if (!usage) return;
  const { input = 0, cacheRead = 0, cacheWrite = 0 } = usage.tokens;
  return input + cacheRead + cacheWrite > 0 ? { input, cacheRead, cacheWrite, cost: usage.cost } : undefined;
}

function detectCacheMiss(prev: PreviousRequest | undefined,
  request: { input: number; cacheRead: number; cacheWrite: number; cost: UsageView["cost"] },
  timestamp: number, modelKey: string): CacheMissView | undefined {
  if (!prev) return;
  // A zero-cache turn only counts when cache activity was reported before: on a
  // provider that never reports caching it means nothing (Pi's semantics).
  if (request.cacheRead + request.cacheWrite === 0 && !prev.reportedCache) return;
  const missedTokens = Math.min(prev.promptTokens, request.input + request.cacheRead + request.cacheWrite) - request.cacheRead;
  if (missedTokens <= MISS_NOISE_FLOOR_TOKENS) return;
  const paidTokens = request.input + request.cacheWrite;
  const paidPerToken = paidTokens > 0 ? ((request.cost?.input ?? 0) + (request.cost?.cacheWrite ?? 0)) / paidTokens : 0;
  const readPerToken = request.cacheRead > 0 ? (request.cost?.cacheRead ?? 0) / request.cacheRead : 0;
  return { missedTokens, missedCost: missedTokens * Math.max(0, paidPerToken - readPerToken),
    idleMs: Math.max(0, timestamp - prev.timestamp), modelChanged: modelKey !== prev.modelKey };
}

/** Cache miss notices for the assistant messages that paid for them, keyed by record line. */
export function cacheMissNotices(branch: readonly SessionRecord[]): Map<number, CacheMissView> {
  const notices = new Map<number, CacheMissView>();
  let prev: PreviousRequest | undefined;
  for (const { line, entry } of branch) {
    if (entry.type === "compaction" || entry.type === "branch_summary") { prev = undefined; continue; }
    if (entry.type === "usage") {
      if (entry.kind !== "cache_warm") continue;
      const warm = promptUsage(entry);
      if (!warm) continue;
      prev = { promptTokens: warm.input + warm.cacheRead + warm.cacheWrite,
        modelKey: [string(entry.provider), string(entry.model)].filter(Boolean).join("/"),
        timestamp: Date.parse(string(entry.timestamp) ?? "") || 0, reportedCache: true };
      continue;
    }
    if (entry.type !== "message") continue;
    const message = object(entry.message);
    if (message?.role !== "assistant") continue;
    const request = promptUsage(message);
    if (!request) continue;
    const promptTokens = request.input + request.cacheRead + request.cacheWrite;
    const modelKey = [string(message.provider), string(message.model)].filter(Boolean).join("/");
    const timestamp = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp
      : Date.parse(string(entry.timestamp) ?? "") || 0;
    const miss = detectCacheMiss(prev, request, timestamp, modelKey);
    // Display threshold matches the TUI notice: skip misses that are neither large nor costly.
    if (miss && (miss.missedTokens >= NOTICE_MIN_MISSED_TOKENS || miss.missedCost >= NOTICE_MIN_MISSED_COST)) notices.set(line, miss);
    prev = { promptTokens, modelKey, timestamp, reportedCache: prev?.reportedCache === true || request.cacheRead + request.cacheWrite > 0 };
  }
  return notices;
}

function usageCard({ entry }: SessionRecord, { tier, usage: alwaysShow }: TranscriptFilters, miss?: CacheMissView): Card | undefined {
  if (tier === 1 && !alwaysShow) return;
  const source = entry.type === "message" ? object(entry.message) : entry;
  if (!source) return;
  const isAssistant = source.role === "assistant" && entry.type === "message";
  const isTool = source.role === "toolResult" && entry.type === "message";
  const background = entry.type === "usage";
  if (!isAssistant && !isTool && !background && entry.type !== "compaction" && entry.type !== "branch_summary") return;
  if (!alwaysShow && tier < (isAssistant ? usageTier(source.content) : 3)) return;
  const usage = readUsage(source);
  if (!usage) return;
  const operation = background ? string(entry.kind) : undefined;
  const title = isAssistant ? "Model usage" : isTool ? "Tool usage" : entry.type === "compaction" ? "Compaction usage"
    : entry.type === "branch_summary" ? "Branch summary usage" : operation === "cache_warm" ? "Cache warming usage" : "Background usage";
  const model = modelLabel(source.provider, string(source.responseModel) || source.model);
  const context = isTool ? string(source.toolName) : [model, operation === "cache_warm" ? undefined : operation].filter(Boolean).join(" · ");
  return { kind: "usage", title, context, body: [], usage: { ...usage, durationMs: nonnegative(source.durationMs),
    stopReason: isAssistant ? string(source.stopReason) : undefined }, ...(miss ? { cacheMiss: miss } : {}) };
}

// @relation(RF-SW-FLOOR-024, scope=range_end)

export function stagedSpawn(message: Entry) {
  const saved = object(message.details);
  const agentId = string(saved?.agentID), title = string(saved?.title);
  if (message.role === "toolResult" && message.toolName === "spawn_agent" && !message.isError &&
      saved?.status === "staged" && agentId?.trim() && title?.trim()) return { agentId, title };
}

class WorkflowReceipts extends Map<number, Card> {
  readonly delegated = new Set<string>();
  activity?: { line: number; context: string };
}

// Group the selected parent's recorded spawns, not every descendant in the run.
// The first receipt supplies the same stable line in Goal and Chat, in either order.
function activitySummary(children: Map<string, number>, outcomes: ReadonlyMap<string, string>) {
  const line = children.values().next().value;
  if (line === undefined) return;
  const counts = new Map<string, number>();
  for (const id of children.keys()) {
    const status = outcomes.get(id);
    if (!status) continue;
    const label = status === 'complete' ? 'Completed' : status === 'failed' ? 'Failed' :
      status === 'blocked' ? 'Blocked' : status === 'skipped' || status === 'cancelled' ? 'Cancelled' :
      status === 'interrupted' || status === 'timed_out' ? 'Interrupted' :
      status === 'running' ? 'Running' : status === 'waiting' ? 'Waiting' :
      ['staged', 'ready', 'queued'].includes(status) ? 'Queued' : undefined;
    if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const labels = [`${children.size} Delegated`];
  for (const label of ['Completed', 'Failed', 'Blocked', 'Interrupted', 'Cancelled', 'Queued', 'Running', 'Waiting']) {
    if (counts.has(label)) labels.push(`${counts.get(label)} ${label}`);
  }
  const lines = [];
  while (labels.length) lines.push(labels.splice(0, 2).join(' · '));
  return { line, context: lines.join('\n') };
}

// Project successful workflow receipts, not attempted, rejected or off-branch tool calls.
export function workflowReceipts(branch: SessionRecord[], managed: ManagedSession | null,
  delegations?: ReadonlyMap<string, string>, statuses?: ReadonlyMap<string, string>) {
  const receipts = new WorkflowReceipts();
  if (!managed) return receipts;
  let answering: string | undefined;
  let childAnswer: number | undefined;
  const children = new Map<string, number>(), outcomes = new Map(statuses);
  const calls = new Map<string, Entry>();
  for (const { line, entry } of branch) {
    const message = entry.type === 'message' ? object(entry.message) : null;
    const custom = entry.type === 'custom_message' ? entry : message?.role === 'custom' ? message : null;
    if (custom) {
      for (const child of returnedAgents(custom)) if (child.agentId) outcomes.set(child.agentId, child.status);
    }
    if (!message) continue;
    if (message?.role === 'user') answering = undefined;
    if (message?.role === 'assistant') {
      // Until the child stops, text before a later delegation is not its report.
      if (childAnswer !== undefined) receipts.delete(childAnswer);
      childAnswer = undefined;
      if (message.stopReason === 'stop' && (answering || managed.agentId !== 'agent-001')) {
        const body = visibleContent(message.content, true);
        if (body.length) {
          const status = answering ?? 'complete';
          receipts.set(line, { kind: 'report', title: 'Goal report', context: status, failed: failedStatus(status), body });
          if (!answering) childAnswer = line;
          answering = undefined;
        }
      }
      for (const value of array(message.content)) {
        const block = object(value);
        if (block?.type === "toolCall" && typeof block.id === "string" &&
            (block.name === "update_goal" || block.name === "spawn_agent")) calls.set(block.id, block);
      }
    }
    if (message?.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
    const call = calls.get(message.toolCallId);
    if (!call || call.name !== message.toolName) continue;
    calls.delete(message.toolCallId);
    const saved = object(message.details);
    if (message.isError || !saved) continue;
    if (call.name === "update_goal") {
      const report = string(saved.report), status = string(saved.status);
      if (saved.saved !== true || saved.instanceId !== managed.agentId || !reportStatus(status)) continue;
      if (saved.report === undefined) { answering = status; continue; }
      if (!report?.trim()) continue;
      receipts.set(line, { kind: "report", title: "Goal report", context: status, failed: failedStatus(status), body: [md(report)] });
    } else {
      const args = object(call.arguments), goal = string(args?.message ?? args?.goal), kind = string(args?.agent_type ?? args?.kind);
      const spawn = stagedSpawn(message);
      if (!spawn || !goal?.trim() || !kind?.trim()) continue;
      const { agentId, title } = spawn;
      const delegationId = delegations?.get(message.toolCallId) === agentId ? agentId : undefined;
      receipts.delegated.add(message.toolCallId);
      if (!children.has(agentId)) children.set(agentId, line);
      receipts.set(line, { kind: "spawn", title: "Agent spawned", context: `${title} · ${kind}`, body: [md(goal)], delegationId });
    }
  }
  receipts.activity = activitySummary(children, outcomes);
  return receipts;
}

/** Per-child reports reach the transcript as `agent_returned`. History written
 * before that rename still carries `spawnFinished`, so both are accepted. */
const childResultEvents = new Set(["agent_returned", "spawnFinished"]);
function childResults(customType: string | undefined, details: Entry | null) {
  if (customType !== "refainery-child-result" || details?.source !== "harness-event" ||
      typeof details.event !== "string" || !childResultEvents.has(details.event)) return [];
  const result = object(details.result);
  if (typeof result?.event !== "string" || !childResultEvents.has(result.event)) return [];
  return Array.isArray(result.children) ? result.children.map(object) : [result];
}

export function delegationReports(branch: SessionRecord[], linked: ReadonlySet<string>) {
  const previews = new Map<string, string>();
  for (const { entry } of branch) {
    const message = entry.type === "message" ? object(entry.message) : null;
    const custom = entry.type === "custom_message" ? entry : message?.role === "custom" ? message : null;
    if (!custom) continue;
    const details = object(custom.details);
    for (const child of childResults(string(custom.customType), object(details?.lifecycle) ?? details)) {
      const id = string(child?.agentInstanceId), report = string(child?.report)?.trim();
      if (!id || !linked.has(id) || !report || !reportStatus(child?.status)) continue;
      previews.set(id, report.slice(0, 160).replace(/\s+/g, " ") + (report.length > 160 ? "…" : ""));
    }
  }
  return previews;
}

export function* returnedAgents(custom: Entry) {
  const details = object(custom.details);
  for (const child of childResults(string(custom.customType), object(details?.lifecycle) ?? details)) {
    const report = string(child?.report), status = string(child?.status);
    const title = string(child?.title), agent = string(child?.agent);
    if (!report?.trim() || !reportStatus(status) || !title?.trim() || !agent?.trim()) continue;
    yield { agentId: string(child?.agentInstanceId), report, status, title, agent };
  }
}

function rosterCard(value: unknown): Card | undefined {
  const event = object(value), caller = string(event?.caller);
  if (event?.event !== "list_agents" || !caller || !Array.isArray(event.children) ||
      !event.children.every(id => typeof id === "string")) return;
  return { kind: "activity", title: "Agent roster read", context: "Harness", body: [plain(
    `${caller} checked ${event.children.length ? event.children.join(", ") : "its empty roster"}.`)] };
}

function* childReports(custom: Entry): Generator<Card> {
  for (const { report, status, title, agent, agentId } of returnedAgents(custom)) {
    yield { kind: "report", returnedBy: agentId, title: "Agent returned", context: `${title} · ${agent} · ${status}`,
      failed: failedStatus(status), body: [md(report)] };
  }
}

function savedResponseStop(message: Entry, preserveWhitespace = false) {
  const reason = string(message.stopReason), raw = string(message.errorMessage);
  const detail = preserveWhitespace && raw?.trim() ? raw : raw?.trim();
  if (!detail && reason !== "error" && reason !== "aborted" && reason !== "length") return;
  const title = reason === "aborted" ? "Response aborted" : reason === "length" ? "Response limit reached" : "Response failed";
  return { title, detail };
}

// @relation(RF-SW-NOC-028, scope=range_start, role=Implementation)
/** A failed response is the selected branch's stopping point only if no later
 * conversation supersedes it. A provider diagnostic alone isn't a stop. */
export function terminalResponseStop(branch: readonly SessionRecord[]) {
  for (let i = branch.length - 1; i >= 0; i--) {
    const { entry } = branch[i]!;
    if (entry.type !== "message") continue;
    const message = object(entry.message);
    if (message?.role === "user") return;
    if (message?.role !== "assistant") continue;
    const stop = savedResponseStop(message);
    if (!stop || stop.detail) return stop;
    for (const diagnostic of array(message.diagnostics).slice().reverse()) {
      const detail = string(object(object(diagnostic)?.error)?.message)?.trim();
      if (detail) return { ...stop, detail };
    }
    return stop;
  }
}

// @relation(RF-SW-NOC-028, scope=range_end)

// @relation(RF-SW-FLOOR-023, scope=range_start, role=Implementation)
function* assistant(message: Entry, { tier, errors, documents }: TranscriptFilters, delegated?: ReadonlySet<string>): Generator<Card> {
  const model = modelLabel(message.provider, message.model);
  const answer = (body: Piece[]): Card => ({ kind: "answer", title: "Agent reply", context: model, body });
  if (tier >= 2 && typeof message.content === "string" && message.content.trim()) yield answer([md(message.content)]);
  if (tier >= 2) {
    let pending: Card | undefined;
    for (const value of array(message.content)) {
      const block = object(value);
      let card: Card | undefined;
      if (block?.type === "thinking" && tier >= 4) {
        const text = string(block.thinking);
        const body = block.redacted ? [plain("Thinking was redacted by the provider.")] : text?.trim() ? [md(text)] : [];
        if (body.length) card = { kind: "thinking", title: "Thinking", context: model, body };
      } else if (block?.type === "toolCall" && tier >= 3) {
        if (block.name === 'spawn_agent' && typeof block.id === 'string' && delegated?.has(block.id)) continue;
        card = { kind: "call", title: "Tool call", context: string(block.name), body: json(block.arguments) };
      } else {
        const body = visibleBlock(block, true);
        if (body.length) card = answer(body);
      }
      if (!card) continue;
      if (pending?.kind === card.kind && (card.kind === "answer" || card.kind === "thinking")) pending.body.push(...card.body);
      else { if (pending) yield pending; pending = card; }
    }
    if (pending) yield pending;
  }
  if (!errors && tier < 3) return;
  const stop = savedResponseStop(message, documents);
  if (stop) yield { kind: "error", title: stop.title, context: model, failed: true,
    body: [plain(stop.detail || stop.title + ".")] };
  for (const value of array(message.diagnostics)) {
    const diagnostic = object(value), error = object(diagnostic?.error);
    if (error) yield { kind: "error", title: "Provider error", context: string(diagnostic?.type), failed: true,
      body: [plain(string(error.message) || "Pi recorded a provider error.")] };
  }
}

// @relation(RF-SW-FLOOR-023, scope=range_end)

function harnessErrors(details: Entry | null, showResult: boolean): Piece[] {
  if (!details) return [];
  const lifecycle = object(details.lifecycle) ?? details;
  const result = object(lifecycle.result);
  return [
    ...array(lifecycle.injected).flatMap(value => {
      const call = object(value);
      return call?.isError === true ? [plain(`Configured ${string(call.name) ?? "tool"} call failed.`), ...json(call.result ?? undefined)] : [];
    }),
    ...(showResult && failedStatus(result?.status) ? [plain(`Delegated assignment ${result?.status}: ${string(result?.title) || "untitled"}`),
      ...visibleContent(result?.report, true)] : []),
    ...(details.isError === true ? [plain(string(details.error) || "Pi recorded an extension error.")] : []),
  ];
}

// @relation(RF-SW-FLOOR-023, scope=range_start, role=Implementation)
function* cards(record: SessionRecord, filters: TranscriptFilters, goal: number | undefined, managed: boolean, receipt?: Card, delegated?: ReadonlySet<string>): Generator<Card> {
  const { entry, line } = record, { tier, errors } = filters;
  const message = entry.type === "message" ? object(entry.message) : null;
  const goalView = managed && filters.documents && tier === 1;
  if (message?.role === "user") {
    if (line === goal || tier >= 2 || goalView) {
      const body = visibleContent(message.content, true);
      if (body.length) yield line === goal ? { kind: "goal", title: "Submitted goal", body } : { kind: "prompt", title: "User prompt", body };
    }
    return;
  }
  if (receipt && !(goalView && receipt.kind === 'spawn')) yield receipt;
  if (message?.role === 'assistant') {
    for (const card of assistant(message, filters, delegated)) if (!receipt || card.kind !== 'answer') yield card;
    return;
  }
  if (message?.role === "toolResult") {
    if (tier < 3 && !errors) return;
    const context = string(message.toolName);
    const failed = message.isError === true;
    if (failed || (tier >= 3 && !(filters.documents && receipt?.kind === 'spawn'))) {
      const body = visibleContent(message.content, false);
      yield { kind: "result", title: failed ? "Tool failed" : "Tool result", context, failed,
        body: body.length ? body : json(message.details) };
    }
    const nested = array(object(message.nestedCalls)?.calls);
    for (const value of nested) {
      const call = object(value);
      if (call?.status === "error" || call?.status === "unfinished") {
        yield { kind: "error", title: call.status === "error" ? "Nested tool failed" : "Nested tool unfinished",
          context: [context, string(call.name)].filter(Boolean).join(" / "), failed: true, body: visibleContent(call.error, false) };
      }
    }
    return;
  }
  if (message?.role === "bashExecution") {
    const failed = message.cancelled === true || (typeof message.exitCode === "number" && message.exitCode !== 0);
    if (tier >= 3 || (errors && failed)) yield { kind: "result", title: failed ? "Shell command failed" : "Shell command",
      context: message.cancelled ? "Cancelled" : typeof message.exitCode === "number" ? `Exit ${message.exitCode}` : undefined,
      failed, body: [...(tier >= 3 ? visibleContent(message.command, false) : []), ...visibleContent(message.output, false)] };
    return;
  }
  if (entry.type === "custom_message" || message?.role === "custom") {
    const custom = message ?? entry, context = string(custom.customType), details = object(custom.details);
    const results = managed ? [...childReports(custom)] : [];
    // Still recognize failed returns so the errors override cannot re-emit their bodies.
    if (!goalView) yield* results;
    if (managed && tier >= 2) {
      for (const input of array((object(details?.lifecycle) ?? details)?.injected)) {
        const card = rosterCard(object(input)?.roster);
        if (card) yield card;
      }
    }
    const lifecycle = object(details?.lifecycle) ?? details;
    const harnessPrompt = managed && lifecycle?.source === "harness-event" ? string(lifecycle.harnessPrompt) : undefined;
    // The child-result content is a transport copy, not a new authored message.
    const delivery = managed && filters.documents && context === 'refainery-child-result';
    const raw = tier >= 3 && !delivery;
    if (raw || (tier >= 2 && harnessPrompt?.trim())) yield { kind: "activity", actor: 'harness', title: "Harness message", context,
      body: visibleContent(raw ? custom.content : harnessPrompt, true) };
    if (tier >= 3 || errors) {
      const body = harnessErrors(details, !results.length);
      if (body.length) yield { kind: "error", title: "Harness failure", context, failed: true, body };
    }
    return;
  }
  if (managed && entry.type === "custom" && entry.customType === "refainery-roster") {
    const card = rosterCard(entry.data);
    if (tier >= 2 && card) yield card;
    return;
  }
  // Operator instructions belong with the goal; budget notices start at Chat.
  if (entry.type === "custom" && (entry.customType === "refainery-steering" || entry.customType === "refainery-budget")) {
    if (tier >= 2 || (goalView && entry.customType === 'refainery-steering')) {
      const data = object(entry.data);
      const kind = string(data?.kind);
      const text = string(data?.text) ?? string(data?.message);
      if (text?.trim()) yield entry.customType === "refainery-budget"
        ? { kind: "steering", actor: 'harness', title: "Time budget notice", context: "Harness", body: [plain(text)] }
        : { kind: "steering", title: kind === "wrap-up" ? "GOAL Desk wrap-up" : "Operator steering",
            context: "Harness", body: [(filters.documents ? md : plain)(text)] };
    }
    return;
  }
  if (tier < 3) return;
  if (message?.role === "system" || message?.role === "developer") {
    const names = (value: unknown) => array(value).map(tool => string(object(tool)?.name)).filter(Boolean).join(", ");
    const added = names(message.toolsAdded), removed = names(message.toolsRemoved);
    yield { kind: "activity", title: message.role === "system" ? "System message" : "Developer message",
      body: [...visibleContent(message.content, true), ...json(object(message.sections) ?? undefined),
        ...(added ? [plain(`Tools added: ${added}`)] : []), ...(removed ? [plain(`Tools removed: ${removed}`)] : [])] };
  } else if (entry.type === "compaction" || entry.type === "branch_summary" || message?.role === "compactionSummary" || message?.role === "branchSummary") {
    yield { kind: "activity", title: entry.type === "compaction" || message?.role === "compactionSummary" ? "Context compaction" : "Branch summary",
      body: visibleContent((message ?? entry).summary, true) };
  } else if (entry.type === "context_edit") {
    // Replacement content can contain a mix of tiers; show the operation, not a raw copy.
    yield { kind: "activity", title: "Context edit", context: string(entry.targetId),
      body: [plain(entry.replacement === null ? "Removed from model context." : "Replaced in model context.")] };
  } else if (entry.type === "model_change") {
    yield { kind: "activity", title: "Model changed", context: modelLabel(entry.provider, entry.modelId), body: [] };
  } else if (entry.type === "thinking_level_change") {
    yield { kind: "activity", title: "Thinking level changed", context: string(entry.thinkingLevel), body: [] };
  } else if (entry.type === "session_info") {
    yield { kind: "activity", title: typeof entry.name === "string" ? "Session named" : "Session name cleared",
      body: visibleContent(entry.name, false) };
  } else if (entry.type === "usage" || (entry.type === "custom" && entry.customType === managedEntryType)) {
    // Standalone usage is projected once by usageCard; provenance lives in the header.
  } else {
    yield { kind: "activity", title: string(entry.type) ?? "Pi activity", context: string(entry.customType), body: json(entry) };
  }
}

// @relation(RF-SW-FLOOR-023, scope=range_end)

function cardBody(piece: Piece, plainText: boolean | undefined) {
  if (piece.format === "json") return { format: "plain" as const, text: JSON.stringify(piece.value, null, 2) };
  if (plainText) return { format: "plain" as const, text: piece.format === "image" ? "[Image]" : piece.text };
  if (piece.format === "markdown") return { format: "html" as const, html: renderSessionMarkdown(piece.text) };
  return piece;
}

const preparePiece = (piece: Exclude<Piece, { format: 'image' }>) => prepareDocument(
  piece.format === 'json' ? JSON.stringify(piece.value, null, 2) : piece.text, piece.format === 'markdown');

// @relation(RF-SW-FLOOR-DOC-003, scope=range_start, role=Implementation)
function scopedCards(record: SessionRecord, managed: ManagedSession | null, goal: number | undefined,
  filters: TranscriptFilters, receipts: ReadonlyMap<number, Card>, miss?: CacheMissView) {
  // List and continuation must use the same gates and the same within-line order.
  // @relation(RF-SW-FLOOR-042, scope=line, role=Implementation)
  const delegated = filters.documents && receipts instanceof WorkflowReceipts ? receipts.delegated : undefined;
  const scoped = [...cards(record, filters, goal, managed !== null, receipts.get(record.line), delegated)];
  if (filters.documents && filters.tier === 1 && receipts instanceof WorkflowReceipts && receipts.activity?.line === record.line) {
    scoped.unshift({ kind: 'agent-activity', title: 'Agent Activity', context: receipts.activity.context, body: [] });
  }
  // @relation(RF-SW-FLOOR-024, scope=range_start, role=Implementation)
  const usage = usageCard(record, filters, miss);
  if (usage) {
    if (filters.order === 'asc') scoped.push(usage);
    else scoped.unshift(usage);
  }
  // @relation(RF-SW-FLOOR-024, scope=range_end)
  if (managed && filters.documents) {
    const parts = new Map<Kind, number>();
    for (const card of scoped) {
      // Within-line position changes when usage and previously hidden parts appear.
      const index = parts.get(card.kind) ?? 0;
      parts.set(card.kind, index + 1);
      card.partKey = `${card.kind}:${index}`;
      card.actor ??= card.kind === 'goal' && managed.agentId !== 'agent-001' ? 'agent' :
        ['goal', 'prompt', 'steering'].includes(card.kind) ? 'user' : 'agent';
      if (card.kind === 'thinking') {
        const count = card.body.reduce((n, p) => n + (p.format === 'markdown' ? p.text.length : 0), 0);
        if (count) card.characters = count;
        card.body = [plain(count ? `${count} characters · text omitted` : 'No visible text')];
      }
    }
  }
  // Assign stable part keys before filtering; document reads use this same projection.
  return managed && !filters.errors ? scoped.filter(card => !card.failed || card.kind === 'report') : scoped;
}

export function transcriptDocument(branch: SessionRecord[], managed: ManagedSession | null, goal: number | undefined,
  filters: TranscriptFilters, receipts: ReadonlyMap<number, Card>, { line, card, piece }: DocumentLocator) {
  const record = branch.find(current => current.line === line);
  const selected = record && scopedCards(record, managed, goal, filters, receipts)[card]?.body[piece];
  if (selected && selected.format !== 'image') return preparePiece(selected);
}
// @relation(RF-SW-FLOOR-DOC-003, scope=range_end)

/** Walk persisted records in the chosen order before slicing. Only render bodies on this page. */
export function transcriptPage(branch: SessionRecord[], managed: ManagedSession | null, goal: number | undefined,
  filters: TranscriptFilters, offset: number, receipts: ReadonlyMap<number, Card>, afterLine?: number) {
  const entries = [];
  const misses = cacheMissNotices(branch);
  let seen = 0, nextOffset: number | null = null, inlineBudget = documentResponseLimit;
  // @relation(RF-SW-FLOOR-DOC-001, RF-SW-FLOOR-DOC-002, RF-SW-FLOOR-DOC-005, scope=range_start, role=Implementation)
  const project = (piece: Piece): DocumentPiece | ReturnType<typeof cardBody> => {
    if (!filters.documents) return cardBody(piece, filters.plainText);
    if (piece.format === 'image') return { format: 'image', alt: '[Image]' };
    const prepared = preparePiece(piece);
    const first = documentPage(prepared, 0)!;
    const size = Buffer.byteLength(JSON.stringify(first));
    if (size > inlineBudget) return { format: 'document', document: prepared.descriptor };
    inlineBudget -= size;
    return { format: 'document', document: first };
  };
  // @relation(RF-SW-FLOOR-DOC-001, RF-SW-FLOOR-DOC-002, RF-SW-FLOOR-DOC-005, scope=range_end)
  // Catch up oldest-first across batches; each batch still displays in the
  // chosen order so it can be prepended to a newest-first view.
  const live = afterLine !== undefined;
  for (let step = 0; step < branch.length; step++) {
    // @relation(RF-SW-FLOOR-025, scope=line, role=Implementation)
    const index = live || filters.order === "asc" ? step : branch.length - 1 - step;
    const record = branch[index];
    if (live && record.line <= afterLine) continue;
    const scoped = scopedCards(record, managed, goal, filters, receipts, misses.get(record.line));
    // @relation(RF-SW-FLOOR-025, scope=range_start, role=Implementation)
    if (!scoped.length) continue;
    if (seen < offset) { seen += scoped.length; continue; }
    // Keep source records (including their usage) together across page boundaries.
    if (entries.length && entries.length + scoped.length > pageSize) { nextOffset = seen; break; }
    seen += scoped.length;
    // @relation(RF-SW-FLOOR-025, scope=range_end)
    // @relation(RF-SW-FLOOR-042, scope=line, role=Implementation)
    for (const card of scoped) entries.push({ ...card, line: record.line, timestamp: string(record.entry.timestamp), body: card.body.map(project) });
  }
  if (live && filters.order === "desc") entries.sort((a, b) => b.line - a.line);
  return { entries, nextOffset };
}
