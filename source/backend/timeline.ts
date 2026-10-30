import { Store, safeRead } from "./storage.ts";
import { loadRun, orchestratorSessions, type RunCheckpoint, type RequestRecord } from "./workflow.ts";
import { applyChanges, digest } from "./journal.ts";
import { readSession, parseSession, type SessionPublication } from "./sessions.ts";
import { validateRequest } from "./validation.ts";

export interface TimelineAgent {
  id: string; definition: string; name: string; parentId: string | null;
  depth: number; ancestry: string[]; status: string; title: string;
  instructions: string; sessions: { sessionId: string; sessionPath: string }[];
}
export interface TimelineItem {
  id: string; agentId: string | null; sessionId: string | null;
  kind: string; title: string; text: string; at: string;
  source: { sequence: number; entryId?: string; parentId?: string | null; block?: number; activeBranch?: boolean };
  details?: unknown; image?: { mimeType: string; data: string };
  callId?: string; relatedItemId?: string; isError?: boolean; collapsed?: boolean;
}
export interface TimelineGroup {
  id: string; ordinal: number; agentId: string | null; sessionId: string | null;
  resumed: boolean; items: TimelineItem[];
}

/** The viewer never evaluates extension renderers, Markdown HTML or replay data. */
export function inspectable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inspectable);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(record).map(([key, child]) => [key,
    /^(thinkingSignature|thoughtSignature|textSignature)$/.test(key) ? "[opaque provider metadata omitted]"
      : key === "thinking" && record.redacted === true ? "[redacted]"
      : key === "data" && record.type === "image" ? "[image data omitted from inspector]"
      : inspectable(child)]));
}
const json = (value: unknown) => JSON.stringify(inspectable(value), null, 2) ?? "";
const text = (value: unknown) => typeof value === "string" ? value : json(value);

/** Explicit legacy adapter: old worker attempts remain separate instances. */
export function timelineAgents(state: RunCheckpoint): TimelineAgent[] {
  const agents: TimelineAgent[] = [];
  if (state.schemaVersion === 3) {
    for (const agent of state.agents) {
      const definition = state.configuration.agents.find(item => item.id === agent.agent)!;
      const parent = agents.find(item => item.id === agent.parentId);
      agents.push({ id: agent.id, definition: agent.agent, name: definition.name,
        parentId: agent.parentId, depth: parent ? parent.depth + 1 : 0,
        ancestry: [...(parent?.ancestry ?? []), `${definition.name} · ${agent.id}`],
        status: agent.status, title: agent.title, instructions: definition.instructions,
        sessions: agent.sessions.map(session => ({ sessionId: session.sessionId, sessionPath: session.sessionPath })) });
    }
  } else {
    const root = state.configuration.personalities.find(item => item.role === "orchestrator");
    agents.push({ id: "orchestrator", definition: root?.id ?? "orchestrator", name: root?.name ?? "Orchestrator",
      parentId: null, depth: 0, ancestry: [root?.name ?? "Orchestrator"], status: state.status,
      title: "Request", instructions: root?.instructions ?? "",
      sessions: orchestratorSessions(state).filter(session => session.sessionId).map(session => ({ sessionId: session.sessionId, sessionPath: session.sessionPath })) });
    for (const task of state.tasks) for (const attempt of task.attempts) {
      const definition = state.configuration.personalities.find(item => item.id === attempt.personality);
      const name = definition?.name ?? attempt.personality ?? "Worker";
      agents.push({ id: attempt.id, definition: attempt.personality ?? "worker", name,
        parentId: "orchestrator", depth: 1, ancestry: [agents[0].name, `${name} · ${attempt.id}`],
        status: attempt.status, title: task.title, instructions: definition?.instructions ?? "",
        sessions: [{ sessionId: attempt.sessionId, sessionPath: attempt.sessionPath }] });
    }
  }
  return agents;
}

/** Normalize persisted Pi entries into ordered display items, not an imitation
 * of the provider API. Roles/content remain exactly those stored by Pi.
 */
export function nativeItems(entry: any): Omit<TimelineItem, "id" | "agentId" | "sessionId" | "source">[] {
  const at = entry.timestamp;
  const items: ReturnType<typeof nativeItems> = [];
  const add = (kind: string, title: string, body: unknown, extra: Partial<TimelineItem> = {}) =>
    items.push({ kind, title, text: text(body), at, ...extra });
  if (entry.type === "message" || entry.type === "custom_message") {
    const message = entry.type === "custom_message" ? { ...entry, role: "custom" } : entry.message;
    const role = message.role;
    const names: Record<string, string> = { user: "User-role input", system: "System instructions",
      developer: "Developer instructions (recorded role)", assistant: "Agent message",
      toolResult: `Tool result · ${message.toolName ?? "unknown"}`, custom: `Extension message · ${message.customType ?? "custom"}` };
    const kinds: Record<string, string> = { user: "user", system: "system", developer: "developer", assistant: "agent", toolResult: "tool-result", custom: "extension" };
    const meta = { ...message }; delete meta.content;
    if (role === "bashExecution") {
      const state = message.cancelled ? "cancelled" : typeof message.exitCode === "number" ? `exit ${message.exitCode}` : "exit status not recorded";
      add("shell", `Direct shell execution · ${state}`, `$ ${message.command ?? ""}\n${message.output ?? ""}`,
        { isError: message.cancelled || (typeof message.exitCode === "number" && message.exitCode !== 0), collapsed: true });
      if (message.truncated) add("notice", "Shell output truncated", "The stored output was truncated by Pi. Any full-output path is metadata, not a web-served file.");
      if (message.excludeFromContext) add("notice", "Excluded from model context", "This direct shell execution remains in saved history.");
    } else if (["branchSummary", "compactionSummary"].includes(role)) {
      add("context", role === "branchSummary" ? "Branch summary" : "Compaction summary", message.summary, { collapsed: true });
    } else {
      const content = typeof message.content === "string" ? [{ type: "text", text: message.content }]
        : Array.isArray(message.content) ? message.content : [];
      for (const block of content) {
        if (block?.type === "text") {
          if (block.text === "" && (message.sections || message.toolsAdded || message.toolsRemoved)) continue;
          add(kinds[role] ?? "unknown", names[role] ?? `Recorded role · ${role}`, block.text,
            { collapsed: ["system", "developer", "toolResult"].includes(role) || message.display === false,
              isError: role === "toolResult" && message.isError === true,
              ...(role === "toolResult" ? { callId: message.toolCallId } : {}) });
        } else if (block?.type === "thinking") {
          add("reasoning", block.redacted ? "Reasoning · redacted" : "Reasoning · recorded",
            block.redacted ? "The provider did not expose this reasoning. Opaque replay data is not displayed."
              : block.thinking || "No visible reasoning text was recorded.", { collapsed: true });
        } else if (block?.type === "toolCall") {
          add("tool-call", `Tool call · ${block.namespace ? `${block.namespace}.` : ""}${block.name}`,
            json(block.arguments), { callId: block.id, collapsed: true });
        } else if (block?.type === "image") {
          const valid = /^(image\/(png|jpeg|gif|webp))$/.test(block.mimeType) &&
            typeof block.data === "string" && block.data.length > 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(block.data);
          add("image", `Image · ${names[role] ?? role}`, valid ? block.mimeType : "Image format is not safe to preview. See the stored metadata.",
            { collapsed: true, details: inspectable(block), ...(valid ? { image: { mimeType: block.mimeType, data: block.data } } : {}),
              ...(role === "toolResult" ? { callId: message.toolCallId } : {}) });
        } else {
          add("unknown", `Unrecognized content · ${block?.type ?? "unknown"}`, json(block), { collapsed: true });
        }
      }
      if (message.sections || message.toolsAdded || message.toolsRemoved) {
        add("system", "Prompt / tool loadout change", json({ sections: message.sections,
          toolsAdded: message.toolsAdded, toolsRemoved: message.toolsRemoved }), { collapsed: true });
      }
      if (!items.length) add(kinds[role] ?? "unknown", names[role] ?? `Recorded role · ${role}`, "No text content recorded.", { collapsed: true });
      if (["error", "aborted", "length", "deferred"].includes(message.stopReason)) {
        const labels: Record<string, string> = { error: "Agent error", aborted: "Agent response interrupted",
          length: "Response reached its length limit", deferred: "Response deferred by provider" };
        add("notice", labels[message.stopReason], message.errorMessage ?? `Recorded stop reason: ${message.stopReason}`,
          { isError: message.stopReason === "error" || message.stopReason === "aborted" });
      }
      if (message.display === false) add("notice", "Hidden in Pi's terminal", "This extension message is retained here as saved history.");
      if (message.nestedCalls) {
        add("nested-tool", "Nested tool calls · recorded metadata", json(message.nestedCalls), { collapsed: true });
      }
      if (message.diagnostics?.length) add("notice", "Provider diagnostics", json(message.diagnostics), { collapsed: true });
    }
    if (items[0]) items[0].details = inspectable({ ...entry, message: undefined, content: undefined,
      ...(items[0].details ? { contentMetadata: items[0].details } : {}), metadata: meta });
  } else {
    const labels: Record<string, string> = {
      model_change: "Model changed", thinking_level_change: "Reasoning level changed", usage: "Recorded usage",
      compaction: "Context compacted", context_edit: "Context edited (original history retained)",
      branch_summary: "Branch summary", custom: "Extension state", label: "Bookmark changed", session_info: "Session information",
    };
    const kind = entry.type === "usage" ? "usage" : ["compaction", "context_edit", "branch_summary"].includes(entry.type)
      ? "context" : entry.type === "custom" ? "extension" : labels[entry.type] ? "session" : "unknown";
    add(kind, labels[entry.type] ?? `Unrecognized session entry · ${entry.type}`,
      entry.summary ?? json(entry), { collapsed: true, details: inspectable(entry) });
  }
  return items;
}

/** Publication order is the causal backbone. Never merge independent sessions
 * just by wall clock, and never concatenate a parent's pre/post-child history.
 * loadRun supplies one validated journal snapshot; only its published native
 * prefixes may contribute items, including entries off the active Pi branch.
 */
export async function loadTimeline(store: Store, runId: string) {
  const run = await loadRun(store, runId);
  const request = JSON.parse(await safeRead(store.root, `requests/${run.state.requestId}.json`)) as RequestRecord;
  validateRequest(request);
  if (request.id !== run.state.requestId || (run.state.goal && request.prompt !== run.state.goal.objective)) throw new Error("Invalid request linkage");
  const agents = timelineAgents(run.state);
  const bySession = new Map(agents.flatMap(agent => agent.sessions.map(session => [session.sessionId, agent] as const)));
  const sessions = new Map<string, Awaited<ReturnType<typeof readSession>>>();
  const activeBranches = new Map<string, Set<string>>();
  const nativeEntries = new Map<string, Map<string, any>>();
  for (const publication of run.sessions) {
    const session = await readSession(store, `runs/${runId}`, publication);
    sessions.set(publication.sessionId, session);
    const entries = new Map(session.entries.map((entry: any) => [entry.id, entry]));
    nativeEntries.set(publication.sessionId, entries);
    const active = new Set<string>();
    let id = publication.leafId;
    while (id) { active.add(id); id = entries.get(id)?.parentId ?? null; }
    activeBranches.set(publication.sessionId, active);
  }
  const items: TimelineItem[] = [];
  const append = (item: Omit<TimelineItem, "id">) => {
    const full = { ...item, id: `item-${items.length + 1}` }; items.push(full); return full;
  };
  const counts = new Map<string, number>();
  const calls = new Map<string, TimelineItem[]>();
  let projection: any = null;
  let priorActive: string | null = null;
  for (const journal of run.journalEntries) {
    if (journal.type === "session") {
      const publication = journal.data as SessionPublication;
      const session = sessions.get(publication.sessionId), agent = bySession.get(publication.sessionId);
      if (!session || !agent) throw new Error("Unlinked published session");
      // Validate historical prefixes as well as the latest publication.
      const prefix = session.content.subarray(0, publication.bytes);
      if (prefix.length !== publication.bytes || digest(prefix) !== publication.sha256) throw new Error("Changed historical session prefix");
      const published = parseSession(prefix.toString("utf8"), publication);
      const count = counts.get(publication.sessionId) ?? 0;
      if (count > published.entries.length) throw new Error("Session publication regressed");
      if (!counts.has(publication.sessionId)) {
        const number = agent.sessions.findIndex(item => item.sessionId === publication.sessionId) + 1;
        append({ agentId: agent.id, sessionId: publication.sessionId, kind: number > 1 ? "rollover" : "session",
          title: number > 1 ? `Conversation ${number} · same agent continues` : "Conversation started",
          text: number > 1 ? "Context rollover does not create a new agent instance." : "Published Pi session header",
          at: session.header.timestamp, source: { sequence: journal.sequence }, details: inspectable(session.header) });
      }
      for (const entry of published.entries.slice(count)) {
        const normalized = nativeItems(entry);
        for (const [block, item] of normalized.entries()) {
          const result = append({ ...item, agentId: agent.id, sessionId: publication.sessionId,
            source: { sequence: journal.sequence, entryId: entry.id, parentId: entry.parentId,
              block, activeBranch: activeBranches.get(publication.sessionId)!.has(entry.id) } });
          if (result.callId) {
            const key = `${publication.sessionId}:${result.callId}`;
            if (result.kind === "tool-call") calls.set(key, [...(calls.get(key) ?? []), result]);
            else {
              // A call ID can be reused on another Pi branch. Only link a call
              // on this result's recorded ancestry, never an abandoned sibling.
              const ancestry = new Set<string>();
              let parent = entry.parentId;
              while (parent) { ancestry.add(parent); parent = nativeEntries.get(publication.sessionId)!.get(parent)?.parentId; }
              const call = calls.get(key)?.slice().reverse().find(call => ancestry.has(call.source.entryId!));
              if (call) { result.relatedItemId = call.id; call.relatedItemId ??= result.id; }
            }
          }
        }
      }
      counts.set(publication.sessionId, published.entries.length);
    } else if (journal.type === "checkpoint") {
      const previous = projection;
      projection = applyChanges(projection, (journal.data as { changes: unknown }).changes);
      const active = projection.schemaVersion === 3 ? projection.activeAgentId : null;
      if (active && priorActive && active !== priorActive) {
        const from = agents.find(agent => agent.id === priorActive)!;
        const to = agents.find(agent => agent.id === active)!;
        const returning = from.parentId === active;
        append({ agentId: active, sessionId: to.sessions.filter(session => counts.has(session.sessionId)).at(-1)?.sessionId ?? null,
          kind: returning ? "return" : "handoff", title: returning ? `Returned from ${from.name} · ${from.id}` : `Delegated by ${from.name} · ${from.id}`,
          text: returning ? `${to.name} resumes.` : to.title, at: journal.at, source: { sequence: journal.sequence } });
      }
      priorActive = active ?? priorActive;
      if (!previous || previous.status !== projection.status) append({ agentId: null, sessionId: null,
        kind: "lifecycle", title: `Job ${projection.status}`, text: projection.failure ?? projection.resultSummary ?? "Saved workflow checkpoint",
        at: journal.at, source: { sequence: journal.sequence }, isError: ["interrupted", "failed"].includes(projection.status) });
    }
  }
  const groups: TimelineGroup[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    let group = groups.at(-1);
    // A handoff marker may precede the first publication of its new session.
    if (!group || group.agentId !== item.agentId ||
        (group.sessionId && item.sessionId && group.sessionId !== item.sessionId)) {
      group = { id: `group-${groups.length + 1}`, ordinal: groups.length, agentId: item.agentId,
        sessionId: item.sessionId, resumed: !!item.agentId && seen.has(item.agentId), items: [] };
      groups.push(group);
      if (item.agentId) seen.add(item.agentId);
    }
    group.sessionId ??= item.sessionId;
    group.items.push(item);
  }
  return { schemaVersion: 1, runId, request, status: run.state.status, phase: run.state.phase,
    startedAt: run.state.startedAt, endedAt: run.state.endedAt, savedAt: run.state.savedAt,
    archived: run.metadata.isArchived, incomplete: run.journal.incomplete, revision: run.journal.hash,
    agents, groups, totalItems: items.length, legacy: run.state.schemaVersion === 2,
    sessions: run.sessions.map(publication => ({ sessionId: publication.sessionId,
      url: `/api/v2/sessions/${runId}/${publication.sessionId}/download?revision=${publication.sha256}` })) };
}

export function timelinePage(timeline: Awaited<ReturnType<typeof loadTimeline>>, offset: number, limit: number) {
  let position = 0;
  const groups = timeline.groups.flatMap(group => {
    const start = position; position += group.items.length;
    const items = group.items.slice(Math.max(0, offset - start), Math.max(0, Math.min(group.items.length, offset + limit - start)));
    return items.length ? [{ ...group, items }] : [];
  });
  const end = Math.min(offset + limit, timeline.totalItems);
  return { ...timeline, groups, offset, nextOffset: end < timeline.totalItems ? end : null };
}
