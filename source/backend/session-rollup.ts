// @relation(RF-SW-FLOOR-085, RF-SW-FLOOR-094, RF-SW-FLOOR-095, scope=range_start, role=Implementation)
import { createHash } from "node:crypto";
import type { ManagedSession } from "../pi-session-marker.ts";
import type { rosterStatus, WorkflowCheckpoint } from "./agent-workflow.ts";
import type { SessionSummary } from "./pi-session-index.ts";
import { sessionExcerpt } from "./session-preview.ts";
// @relation(RF-SW-FLOOR-085, RF-SW-FLOOR-094, RF-SW-FLOOR-095, scope=range_end)

// @relation(RF-SW-FLOOR-085, RF-SW-FLOOR-094, scope=range_start, role=Implementation)
type RosterStatus = ReturnType<typeof rosterStatus>;
export type ReaderWorkflow = WorkflowCheckpoint & { roster?: Record<string, RosterStatus> };
export type WorkflowLookup = (runId: string) => ReaderWorkflow | undefined;
export type ManagedTranscript = Pick<SessionSummary, "key" | "revision" | "managed">;
type Agent = WorkflowCheckpoint["agents"][number];
// @relation(RF-SW-FLOOR-085, RF-SW-FLOOR-094, scope=range_end)
// @relation(RF-SW-FLOOR-094, scope=range_start, role=Implementation)

export interface Delegation {
  id: string;
  parentId: string;
  callId: string;
  agent: string;
  title: string;
  status: Agent["status"] | NonNullable<Agent["result"]>["status"];
  rosterStatus?: RosterStatus;
  depth: number;
  transcript: { key: string; revision: string } | null;
  sessionId: string | null;
}

function matchesAgent(managed: ManagedSession | null, run: WorkflowCheckpoint, agent: Agent) {
  return !!managed && managed.runId === run.runId && managed.requestId === run.requestId &&
    managed.agentId === agent.id && managed.sessionId === agent.sessionId;
}

/** Resolve only coordinator-owned relationships, with a matching native marker on each saved session. */
export function workflowTree(run: ReaderWorkflow, transcripts: Iterable<ManagedTranscript>) {
  const agents = new Map(run.agents.map(agent => [agent.id, agent]));
  const saved = new Map<string, ManagedTranscript | null>();
  for (const transcript of transcripts) {
    const agent = agents.get(transcript.managed?.agentId ?? "");
    if (agent && matchesAgent(transcript.managed, run, agent)) {
      // Multiple copies of a native session are ambiguous, not multiple agents.
      saved.set(agent.id, saved.has(agent.id) ? null : transcript);
    }
  }
  const statusOf = (agent: Agent) => agent.result?.status ??
    (run.status !== "running" && !["skipped", "completed"].includes(agent.status) ? "interrupted" : agent.status);
  const children = new Map<string, { agent: Agent; callId: string }[]>();
  for (const [key, receipt] of Object.entries(run.receipts)) {
    if (receipt.action !== "spawn_agent") continue;
    const child = agents.get((receipt.result as { agentID?: string } | null)?.agentID ?? "");
    const parent = child?.parentId ? agents.get(child.parentId) : undefined;
    if (!child || !parent?.sessionId) continue;
    const prefix = `${parent.sessionId}:`;
    let callId: unknown;
    if (key.startsWith(prefix)) callId = key.slice(prefix.length);
    else if (key.startsWith('[')) {
      try {
        const [, sessionId, call] = JSON.parse(key);
        if (sessionId === parent.sessionId) callId = call;
      } catch { /* Unrecognized receipt cannot bind a child. */ }
    }
    if (typeof callId !== 'string') continue;
    const siblings = children.get(parent.id) ?? [];
    siblings.push({ agent: child, callId });
    children.set(parent.id, siblings);
  }

  return (managed: ManagedSession | null) => {
    const root = agents.get(managed?.agentId ?? "");
    if (!root || !matchesAgent(managed, run, root) || !children.has(root.id)) return;
    const seen = new Set([root.id]);
    const delegations: Delegation[] = [];
    const stack = (children.get(root.id) ?? []).map(link => ({ ...link, depth: 1 })).reverse();
    while (stack.length) {
      const { agent, callId, depth } = stack.pop()!;
      if (seen.has(agent.id)) continue;
      seen.add(agent.id);
      const transcript = saved.get(agent.id);
      delegations.push({ id: agent.id, parentId: agent.parentId!, callId, title: agent.title, agent: agent.agent, status: statusOf(agent),
        ...(run.roster && { rosterStatus: run.roster[agent.id] }),
        depth, transcript: transcript ? { key: transcript.key, revision: transcript.revision } : null,
        sessionId: agent.sessionId });
      const nested = children.get(agent.id) ?? [];
      for (let i = nested.length - 1; i >= 0; i--) stack.push({ ...nested[i], depth: depth + 1 });
    }
    return { root, rootStatus: statusOf(root), delegations };
  };
}
// @relation(RF-SW-FLOOR-094, scope=range_end)

// @relation(RF-SW-FLOOR-085, scope=range_start, role=Implementation)
export interface ManagedRunView {
  parentKey: string | null;
  isRoot: boolean;
  /** Orchestrator nesting depth: 0 for the root agent, 1+ for spawned transcripts. */
  depth: number;
  /** Coordinator-reported agent state, when a checkpoint describes this session's agent. */
  status?: string;
  /** Live agent label, separate from the assignment outcome above. */
  rosterStatus?: RosterStatus;
  /** Spawned task title and agent kind authored by the parent orchestrator. */
  title?: string;
  kind?: string;
  /** Truncated outcome report, when the agent finished with one. */
  report?: string;
  /** Run summary carried by the orchestrator row: goal text and subagent tallies. */
  run?: { objective: string; agent: string; spawned: number; done: number; failed: number; blocked: number;
    interrupted: number; skipped?: number; active: number };
}

/** Grouping hints for session lists: each managed session names its parent row inside the
 * same run so spawned transcripts can nest under their orchestrator. Coordinator checkpoints
 * provide exact relationships; older or checkpoint-less runs fall back to the root agent
 * convention, keeping spawned rows flat when no root row exists. */
export function managedRunViews(sessions: ManagedTranscript[], workflow?: WorkflowLookup) {
  const groups = new Map<string, ManagedTranscript[]>();
  for (const session of sessions) if (session.managed) {
    const id = `${session.managed.runId}\u0000${session.managed.requestId ?? ""}`;
    (groups.get(id) ?? groups.set(id, []).get(id)!).push(session);
  }
  const views = new Map<string, ManagedRunView>();
  for (const group of groups.values()) {
    const run = workflow?.(group[0]!.managed!.runId);
    const agentOf = (managed: ManagedSession) =>
      run && managed.requestId === run.requestId ? run.agents.find(agent => agent.id === managed.agentId) : undefined;
    const byAgent = new Map(group.flatMap(session => {
      const managed = session.managed!;
      return agentOf(managed) ? [[managed.agentId, session.key] as const] : [];
    }));
    const fallbackRoot = group.find(session => session.managed!.agentId === "agent-001")?.key;
    for (const session of group) {
      const managed = session.managed!;
      const agent = agentOf(managed);
      const isRoot = agent ? !agent.parentId : managed.agentId === "agent-001";
      let parentKey: string | null = null;
      if (!isRoot) {
        if (agent?.parentId) parentKey = byAgent.get(agent.parentId) ?? null;
        else if (!agent) parentKey = fallbackRoot ?? null;
      }
      const seen = new Set<string>();
      let depth = 0;
      for (let parent = agent?.parentId; parent && !seen.has(parent); depth++) {
        seen.add(parent);
        parent = run?.agents.find(candidate => candidate.id === parent)?.parentId;
      }
      const view: ManagedRunView = { parentKey, isRoot, depth: isRoot ? 0 : Math.max(depth, 1),
        ...(agent && { status: agent.result?.status ?? (run!.status !== "running" && !["skipped", "completed"].includes(agent.status) ? "interrupted" : agent.status),
          ...(!isRoot && run?.roster && { rosterStatus: run.roster[agent.id] }),
          kind: agent.agent, ...(agent.title && !isRoot && { title: sessionExcerpt(agent.title, 160) }),
          ...(agent.result && { report: sessionExcerpt(agent.result.report, 320) }) }) };
      if (isRoot && run) {
        const rootAgent = agent ?? run.agents.find(candidate => !candidate.parentId);
        const siblings = run.agents.filter(candidate => candidate.id !== rootAgent?.id);
        const count = (outcome: string) => siblings.filter(candidate => candidate.result?.status === outcome).length;
        const done = count("complete"), failed = count("failed"), blocked = count("blocked");
        const skipped = siblings.filter(child => child.status === "skipped").length;
        const interrupted = count("interrupted") + count("timed_out") + siblings.filter(child =>
          !child.result && child.status !== "skipped" &&
          (child.status === "interrupted" || run.status === "interrupted")).length;
        view.run = { objective: sessionExcerpt(run.objective, 240), agent: rootAgent?.agent ?? "",
          spawned: siblings.length, done, failed, blocked, interrupted, ...(skipped ? { skipped } : {}),
          active: siblings.length - done - failed - blocked - interrupted - skipped };
      }
      views.set(session.key, view);
    }
  }
  return views;
}
// @relation(RF-SW-FLOOR-085, scope=range_end)

// @relation(RF-SW-FLOOR-095, scope=range_start, role=Implementation)
export function rollupRevision(delegations: Delegation[], rootStatus?: string) {
  return createHash("sha256").update(JSON.stringify([rootStatus, delegations])).digest("base64url");
// @relation(RF-SW-FLOOR-095, scope=range_end)
}