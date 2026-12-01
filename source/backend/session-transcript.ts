import { managedEntryType, type ManagedSession } from "../pi-session-marker.ts";
import { renderSessionMarkdown } from "./session-markdown.ts";

export type Entry = Record<string, unknown>;
export type SessionRecord = { line: number; entry: Entry };
export const object = (value: unknown): Entry | null => value && typeof value === "object" && !Array.isArray(value) ? value as Entry : null;
export interface TranscriptFilters {
  tier: 1 | 2 | 3 | 4;
  order: "asc" | "desc";
  errors: boolean;
}

const string = (value: unknown) => typeof value === "string" ? value : undefined;
const array = (value: unknown) => Array.isArray(value) ? value as unknown[] : [];
const failedStatus = (value: unknown) => value === "failed" || value === "blocked";
const imageKind = /^image\/(?:png|jpeg|gif|webp)$/;
const pageSize = 50;
const modelLabel = (provider: unknown, model: unknown) => [string(provider), string(model)].filter(Boolean).join(" / ");

type Piece = { format: "markdown" | "plain"; text: string } | { format: "image"; mimeType: string; data: string }
  | { format: "json"; value: unknown };
type Kind = "goal" | "report" | "prompt" | "answer" | "thinking" | "call" | "result" | "activity" | "error";
interface Card {
  kind: Kind;
  title: string;
  context?: string;
  failed?: boolean;
  body: Piece[];
}

const plain = (text: string): Piece => ({ format: "plain", text });
const md = (text: string): Piece => ({ format: "markdown", text });
const json = (value: unknown): Piece[] => value === undefined ? [] : [{ format: "json", value }];

function visibleBlock(block: Entry | null, markdown: boolean): Piece[] {
  if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) return [(markdown ? md : plain)(block.text)];
  if (block?.type === "image" && typeof block.mimeType === "string" && imageKind.test(block.mimeType) && typeof block.data === "string") {
    return [{ format: "image", mimeType: block.mimeType, data: block.data }];
  }
  return [];
}

function visibleContent(value: unknown, markdown: boolean): Piece[] {
  return typeof value === "string" ? (value.trim() ? [(markdown ? md : plain)(value)] : [])
    : array(value).flatMap(block => visibleBlock(object(block), markdown));
}

// A report is a saved receipt, not prose or an attempted, rejected or off-branch tool call.
function savedReports(branch: SessionRecord[], managed: ManagedSession | null) {
  const reports = new Map<number, Card>();
  if (!managed) return reports;
  const calls = new Set<string>();
  for (const { line, entry } of branch) {
    if (entry.type !== "message") continue;
    const message = object(entry.message);
    if (message?.role === "assistant") {
      for (const value of array(message.content)) {
        const block = object(value);
        if (block?.type === "toolCall" && block.name === "update_goal" && typeof block.id === "string") calls.add(block.id);
      }
    }
    if (message?.role !== "toolResult" || message.toolName !== "update_goal" || message.isError ||
        typeof message.toolCallId !== "string" || !calls.delete(message.toolCallId)) continue;
    const saved = object(message.details);
    if (saved?.saved !== true || saved.instanceId !== managed.agentId || typeof saved.report !== "string" || !saved.report.trim()) continue;
    const status = saved.status;
    if (status !== "complete" && status !== "failed" && status !== "blocked") continue;
    reports.set(line, { kind: "report", title: "Goal report", context: status, failed: failedStatus(status), body: [md(saved.report)] });
  }
  return reports;
}

function* assistant(message: Entry, { tier, errors }: TranscriptFilters): Generator<Card> {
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
  const reason = string(message.stopReason);
  if (message.errorMessage || reason === "error" || reason === "aborted" || reason === "length") {
    const title = reason === "aborted" ? "Response aborted" : reason === "length" ? "Response limit reached" : "Response failed";
    yield { kind: "error", title, context: model, failed: true, body: [plain(string(message.errorMessage) || title + ".")] };
  }
  for (const value of array(message.diagnostics)) {
    const diagnostic = object(value), error = object(diagnostic?.error);
    if (error) yield { kind: "error", title: "Provider error", context: string(diagnostic?.type), failed: true,
      body: [plain(string(error.message) || "Pi recorded a provider error.")] };
  }
}

function harnessErrors(details: Entry | null): Piece[] {
  if (!details) return [];
  const lifecycle = object(details.lifecycle) ?? details;
  const result = object(lifecycle.result);
  return [
    ...array(lifecycle.injected).flatMap(value => {
      const call = object(value);
      return call?.isError === true ? [plain(`Configured ${string(call.name) ?? "tool"} call failed.`), ...json(call.result ?? undefined)] : [];
    }),
    ...(failedStatus(result?.status) ? [plain(`Delegated assignment ${result?.status}: ${string(result?.title) || "untitled"}`),
      ...visibleContent(result?.report, true)] : []),
    ...(details.isError === true ? [plain(string(details.error) || "Pi recorded an extension error.")] : []),
  ];
}

function* cards(record: SessionRecord, filters: TranscriptFilters, goal: number | undefined, report?: Card): Generator<Card> {
  const { entry, line } = record, { tier, errors } = filters;
  const message = entry.type === "message" ? object(entry.message) : null;
  if (message?.role === "user") {
    if (line === goal || tier >= 2) {
      const body = visibleContent(message.content, true);
      if (body.length) yield line === goal ? { kind: "goal", title: "Submitted goal", body } : { kind: "prompt", title: "User prompt", body };
    }
    return;
  }
  if (message?.role === "assistant") { yield* assistant(message, filters); return; }
  if (report) yield report;
  if (message?.role === "toolResult") {
    if (tier < 3 && !errors) return;
    const context = string(message.toolName);
    const failed = message.isError === true;
    if (failed || tier >= 3) {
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
    const custom = message ?? entry, context = string(custom.customType);
    if (tier >= 3) yield { kind: "activity", title: "Harness message", context, body: visibleContent(custom.content, true) };
    if (tier >= 3 || errors) {
      const body = harnessErrors(object(custom.details));
      if (body.length) yield { kind: "error", title: "Harness failure", context, failed: true, body };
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
  } else if (entry.type === "custom" && entry.customType === managedEntryType) {
    // Provenance is already represented by the session header.
  } else {
    yield { kind: "activity", title: string(entry.type) ?? "Pi activity", context: string(entry.customType), body: json(entry) };
  }
}

function cardBody(piece: Piece) {
  if (piece.format === "markdown") return { format: "html" as const, html: renderSessionMarkdown(piece.text) };
  if (piece.format === "json") return { format: "plain" as const, text: JSON.stringify(piece.value, null, 2) };
  return piece;
}

/** Walk persisted records in the chosen order before slicing. Only render bodies on this page. */
export function transcriptPage(branch: SessionRecord[], managed: ManagedSession | null, goal: number | undefined, filters: TranscriptFilters, offset: number) {
  const reports = savedReports(branch, managed);
  const entries = [];
  let seen = 0;
  for (let step = 0; step < branch.length; step++) {
    const index = filters.order === "asc" ? step : branch.length - 1 - step;
    const record = branch[index];
    for (const card of cards(record, filters, goal, reports.get(record.line))) {
      if (seen++ < offset) continue;
      if (entries.length === pageSize) return { entries, nextOffset: offset + entries.length };
      entries.push({ ...card, line: record.line, timestamp: string(record.entry.timestamp), body: card.body.map(cardBody) });
    }
  }
  return { entries, nextOffset: null };
}
