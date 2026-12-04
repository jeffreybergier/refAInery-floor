import { createHash } from "node:crypto";
import type { ManagedSession } from "../pi-session-marker.ts";
import type { WorkflowCheckpoint } from "./agent-workflow.ts";
import type { SessionSummary } from "./pi-session-index.ts";

export type WorkflowLookup = (runId: string) => WorkflowCheckpoint | undefined;
export type ManagedTranscript = Pick<SessionSummary, "key" | "revision" | "managed">;
type Agent = WorkflowCheckpoint["agents"][number];

export interface Delegation {
  id: string;
  parentId: string;
  callId: string;
  agent: string;
  title: string;
  status: Agent["status"] | NonNullable<Agent["result"]>["status"];
  depth: number;
  transcript: { key: string; revision: string } | null;
  sessionId: string | null;
}

function matchesAgent(managed: ManagedSession | null, run: WorkflowCheckpoint, agent: Agent) {
  return !!managed && managed.runId === run.runId && managed.requestId === run.requestId &&
    managed.agentId === agent.id && managed.sessionId === agent.sessionId;
}

/** Resolve only coordinator-owned relationships, with a matching native marker on each saved session. */
export function workflowTree(run: WorkflowCheckpoint, transcripts: Iterable<ManagedTranscript>) {
  const agents = new Map(run.agents.map(agent => [agent.id, agent]));
  const saved = new Map<string, ManagedTranscript | null>();
  for (const transcript of transcripts) {
    const agent = agents.get(transcript.managed?.agentId ?? "");
    if (agent && matchesAgent(transcript.managed, run, agent)) {
      // Multiple copies of a native session are ambiguous, not multiple agents.
      saved.set(agent.id, saved.has(agent.id) ? null : transcript);
    }
  }
  const statusOf = (agent: Agent) => agent.result?.status ?? (run.status === "interrupted" ? "interrupted" : agent.status);
  const children = new Map<string, { agent: Agent; callId: string }[]>();
  for (const [key, receipt] of Object.entries(run.receipts)) {
    if (receipt.action !== "spawn_agent") continue;
    const child = agents.get((receipt.result as { agentID?: string } | null)?.agentID ?? "");
    const parent = child?.parentId && agents.get(child.parentId);
    if (!child || !parent || !parent.sessionId || !key.startsWith(`${parent.sessionId}:`)) continue;
    const callId = key.slice(parent.sessionId.length + 1);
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
        depth, transcript: transcript ? { key: transcript.key, revision: transcript.revision } : null,
        sessionId: agent.sessionId });
      const nested = children.get(agent.id) ?? [];
      for (let i = nested.length - 1; i >= 0; i--) stack.push({ ...nested[i], depth: depth + 1 });
    }
    return { root, rootStatus: statusOf(root), delegations };
  };
}

export function rollupRevision(delegations: Delegation[], rootStatus?: string) {
  return createHash("sha256").update(JSON.stringify([rootStatus, delegations])).digest("base64url");
}