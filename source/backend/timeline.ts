import { createHash } from "node:crypto";
import { Store, safeRead } from "./storage.ts";
import { loadRun, orchestratorSessions, type RunCheckpoint, type RequestRecord } from "./workflow.ts";
import { applyChanges, digest } from "./journal.ts";
import { readSession, type SessionPublication } from "./sessions.ts";
import { validateRequest } from "./validation.ts";
import { nativeItem, type RecordPreview, type TimelineBlock } from "./timeline-record.ts";
export { nativeItem } from "./timeline-record.ts";

export interface TimelineAgent {
  id: string; definition: string; name: string; parentId: string | null;
  depth: number; ancestry: string[]; status: string; title: string;
  instructions: string; sessions: { sessionId: string; sessionPath: string }[];
}
export interface TimelineItem extends RecordPreview {
  id: string; agentId: string | null; sessionId: string | null;
  source: { sequence: number; entryId?: string; parentId?: string | null;
    path: string; line?: number; activeBranch?: boolean; annotation?: boolean };
}
export interface TimelineGroup {
  id: string; ordinal: number; agentId: string | null; sessionId: string | null;
  resumed: boolean; items: TimelineItem[];
}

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

/** Publication order is the causal backbone. Each native JSONL line is emitted
 * once, intact, on its first publication. Records are never split across pages.
 * Workflow annotations are explicitly distinct from native session records.
 */
export async function loadTimeline(store: Store, runId: string) {
  const sessions = new Map<string, Awaited<ReturnType<typeof readSession>>>();
  const run = await loadRun(store, runId, async publication => {
    sessions.set(publication.sessionId, await readSession(store, `runs/${runId}`, publication));
  });
  const request = JSON.parse(await safeRead(store.root, `requests/${run.state.requestId}.json`)) as RequestRecord;
  validateRequest(request);
  if (request.id !== run.state.requestId || (run.state.goal && request.prompt !== run.state.goal.objective)) throw new Error("Invalid request linkage");
  const agents = timelineAgents(run.state);
  const bySession = new Map(agents.flatMap(agent => agent.sessions.map(session => [session.sessionId, agent] as const)));
  const prefixChecks = new Map<string, { hash: ReturnType<typeof createHash>; bytes: number; ends: number[]; ids: Map<string, number> }>();
  const activeBranches = new Map<string, Set<string>>();
  const nativeEntries = new Map<string, Map<string, any>>();
  for (const publication of run.sessions) {
    const session = sessions.get(publication.sessionId)!;
    const ends: number[] = [];
    for (let offset = 0; offset < session.content.length; offset++) if (session.content[offset] === 10) ends.push(offset + 1);
    prefixChecks.set(publication.sessionId, { hash: createHash("sha256"), bytes: 0, ends,
      ids: new Map(session.entries.map((entry: any, index: number) => [entry.id, index + 1])) });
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
  const calls = new Map<string, { item: TimelineItem; block: TimelineBlock; index: number }[]>();
  let projection: any = null;
  let priorActive: string | null = null;
  for (const journal of run.journalEntries) {
    if (journal.type === "session") {
      const publication = journal.data as SessionPublication;
      const session = sessions.get(publication.sessionId), agent = bySession.get(publication.sessionId);
      if (!session || !agent) throw new Error("Unlinked published session");
      // Hash each byte once across publication boundaries. Native records were
      // parsed/validated once above, never once per overlapping prefix.
      const check = prefixChecks.get(publication.sessionId)!;
      if (publication.bytes < check.bytes || check.ends[publication.entries] !== publication.bytes ||
          (publication.leafId !== null && (check.ids.get(publication.leafId) ?? Infinity) > publication.entries)) {
        throw new Error("Invalid historical session prefix");
      }
      check.hash.update(session.content.subarray(check.bytes, publication.bytes));
      check.bytes = publication.bytes;
      if (check.hash.copy().digest("hex") !== publication.sha256) throw new Error("Changed historical session prefix");
      const count = counts.get(publication.sessionId) ?? 0;
      if (count > publication.entries) throw new Error("Session publication regressed");
      if (!counts.has(publication.sessionId)) {
        const number = agent.sessions.findIndex(item => item.sessionId === publication.sessionId) + 1;
        append({ agentId: agent.id, sessionId: publication.sessionId, kind: number > 1 ? "rollover" : "session",
          title: number > 1 ? `Conversation ${number} · Same Agent Continues` : "Conversation Started",
          blocks: [{ kind: "session", title: "Session Header", text: `Session ${session.header.id}\nWorking directory: ${session.header.cwd}` }],
          at: session.header.timestamp, source: { sequence: journal.sequence, path: publication.path, line: 1 }, payload: session.header });
      }
      for (const [index, entry] of session.entries.slice(count, publication.entries).entries()) {
        const item = append({ ...nativeItem(entry), agentId: agent.id, sessionId: publication.sessionId,
          source: { sequence: journal.sequence, path: publication.path, line: count + index + 2,
            entryId: entry.id, parentId: entry.parentId, activeBranch: activeBranches.get(publication.sessionId)!.has(entry.id) } });
        for (const [blockIndex, block] of item.blocks.entries()) {
          if (block.kind !== "tool-call" || !block.callId) continue;
          const key = `${publication.sessionId}:${block.callId}`;
          calls.set(key, [...(calls.get(key) ?? []), { item, block, index: blockIndex }]);
        }
        if (item.kind === "tool-result" && item.callId) {
          const ancestry = new Set<string>();
          let parent = entry.parentId;
          while (parent) { ancestry.add(parent); parent = nativeEntries.get(publication.sessionId)!.get(parent)?.parentId; }
          const call = calls.get(`${publication.sessionId}:${item.callId}`)?.slice().reverse()
            .find(call => ancestry.has(call.item.source.entryId!));
          if (call) {
            item.relatedItemId = `${call.item.id}-block-${call.index}`;
            call.block.relatedItemId ??= item.id;
          }
        }
      }
      counts.set(publication.sessionId, publication.entries);
    } else if (journal.type === "checkpoint") {
      const previous = projection;
      projection = applyChanges(projection, (journal.data as { changes: unknown }).changes);
      const active = projection.schemaVersion === 3 ? projection.activeAgentId : null;
      const source = { sequence: journal.sequence, path: "workflow.jsonl", line: journal.sequence * 2 - 1, annotation: true };
      if (active && priorActive && active !== priorActive) {
        const from = agents.find(agent => agent.id === priorActive)!;
        const to = agents.find(agent => agent.id === active)!;
        const returning = from.parentId === active;
        append({ agentId: active, sessionId: to.sessions.filter(session => counts.has(session.sessionId)).at(-1)?.sessionId ?? null,
          kind: returning ? "return" : "handoff", title: returning ? `Returned from ${from.name} · ${from.id}` : `Delegated by ${from.name} · ${from.id}`,
          blocks: [{ kind: "workflow", title: "Workflow Annotation", text: returning ? `${to.name} resumes.` : to.title }],
          at: journal.at, source, payload: journal });
      }
      priorActive = active ?? priorActive;
      if (!previous || previous.status !== projection.status) append({ agentId: null, sessionId: null,
        kind: "lifecycle", title: `Job ${projection.status[0].toUpperCase()}${projection.status.slice(1)}`,
        blocks: [{ kind: "workflow", title: "Workflow Annotation", text: projection.failure ?? projection.resultSummary ?? "Saved workflow checkpoint" }],
        at: journal.at, source, payload: journal, isError: ["interrupted", "failed"].includes(projection.status) });
    }
  }
  const groups: TimelineGroup[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    let group = groups.at(-1);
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
  return { schemaVersion: 2, runId, request, status: run.state.status, phase: run.state.phase,
    startedAt: run.state.startedAt, endedAt: run.state.endedAt, savedAt: run.state.savedAt,
    archived: run.metadata.isArchived, incomplete: run.journal.incomplete,
    revision: digest(`timeline-records-v2:${run.journal.hash}`),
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
