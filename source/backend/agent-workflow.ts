import { createHash } from "node:crypto";
import { Store, now, identity, localIdentity, requireText } from "./storage.ts";
import { Journal, changes, digest } from "./journal.ts";
import { readSession, validatePublication, type SessionPublication } from "./sessions.ts";
import { validateAgentCheckpoint } from "./agent-validation.ts";
import type { AgentConfiguration } from "./agent-config.ts";
import type { Inference } from "./pi.ts";
import { notDue, type Goal, type RequestRecord, type OrchestratorSession } from "./workflow.ts";

export interface AgentInstance {
  id: string; agent: string; parentId: string | null; title: string; assignment: string;
  status: "pending" | "running" | "waiting" | "completed" | "interrupted";
  startedAt: string; endedAt: string | null;
  sessions: OrchestratorSession[];
  plan: string | null; plans: string[]; parentPlan: string | null;
  result: string | null;
}
export interface AgentCheckpoint {
  schemaVersion: 3; runId: string; requestId: string; number: number; savedAt: string;
  startedAt: string; endedAt: string | null;
  status: "running" | "completed" | "blocked" | "paused" | "interrupted";
  phase: "created" | "executing" | "dispatching" | "awaiting-review" | "rotating-agent" | "finalizing" | "ended" | "waiting-for-user" | "recovery-required";
  configuration: AgentConfiguration & { id: string; models: { id: string; provider: string; modelId: string; contextWindow: number; compactionReserveTokens?: number }[] };
  goal: Goal; rootAgentId: string; activeAgentId: string | null; agents: AgentInstance[];
  receipts: Record<string, { action: string; argsHash: string; result: unknown }>;
  pendingAction: { kind: "assign"; parentId: string; childId: string } | { kind: "finish"; outcome: string } | null;
  failure: string | null; resultSummary: string | null;
}
export const agentSessions = (state: AgentCheckpoint) => state.agents.flatMap(agent => agent.sessions);
export const agentDocuments = (state: AgentCheckpoint) => state.agents.flatMap(agent =>
  [...agent.plans, agent.result, ...agent.sessions.map(session => session.handover)]).filter((path): path is string => path !== null);

/** One sequential agent tree. A session rollover never creates an instance. */
export class AgentWorkflow {
  state: AgentCheckpoint;
  readonly store: Store;
  readonly journal: Journal;
  readonly publications = new Map<string, SessionPublication>();
  private documents = new Map<string, string>();
  private committed?: AgentCheckpoint;
  private poisoned = false;
  flushSessions: () => Promise<void> = async () => {};
  publishCheckpoint: () => Promise<void> = async () => {};
  constructor(store: Store, request: RequestRecord, configuration: AgentCheckpoint["configuration"]) {
    this.store = store;
    const at = now(), id = "agent-001";
    this.state = { schemaVersion: 3, runId: identity("run"), requestId: request.id,
      number: 0, savedAt: at, startedAt: at, endedAt: null, status: "running", phase: "created",
      configuration, goal: { objective: request.prompt, status: "active" },
      rootAgentId: id, activeAgentId: id, agents: [{ id, agent: request.rootAgent!, parentId: null,
        title: "Request", assignment: request.prompt, status: "pending", startedAt: at,
        endedAt: null, sessions: [], plan: null, plans: [], parentPlan: null, result: null }],
      receipts: {}, pendingAction: null, failure: null, resultSummary: null };
    this.journal = new Journal(store, this.prefix);
  }
  get prefix() { return `runs/${this.state.runId}`; }
  get requiresRecovery() { return this.poisoned || this.journal.degraded; }
  instance(id: string) {
    const agent = this.state.agents.find(agent => agent.id === id);
    if (!agent) throw new Error("Unknown agent instance");
    return agent;
  }
  async save() {
    if (this.poisoned) throw new Error("Storage degraded; dispatch forbidden");
    const next = { ...structuredClone(this.state), number: this.state.number + 1, savedAt: now() };
    const projection = ({ configuration: _, ...state }: AgentCheckpoint) => state;
    try {
      validateAgentCheckpoint(next, this.committed);
      if (!this.committed) await this.store.save(`${this.prefix}/config/frozen.json`, next.configuration);
      await this.flushSessions();
      await this.journal.append("checkpoint", { configurationHash: digest(JSON.stringify(next.configuration)),
        changes: changes(this.committed ? projection(this.committed) : null, projection(next)) });
      this.state = next; this.committed = structuredClone(next);
      await this.publishCheckpoint();
    } catch (error) { this.poisoned = true; throw error; }
  }
  async recordSession(publication: SessionPublication) {
    validatePublication(publication);
    const previous = this.publications.get(publication.path);
    if (JSON.stringify(previous) === JSON.stringify(publication)) return;
    if (previous && (previous.sessionId !== publication.sessionId || previous.bytes > publication.bytes)) throw new Error("Session history changed");
    if (previous) await readSession(this.store, this.prefix, previous);
    await this.journal.append("session", publication);
    this.publications.set(publication.path, publication);
  }
  async recordInference(record: Inference) { await this.journal.append("inference", record); }
  async document(path: string, text: string) {
    if (!/^(plans|handovers)\/[a-zA-Z0-9_-]+\.md$/.test(path) || this.documents.has(path)) throw new Error("Invalid or duplicate document");
    const content = requireText(text, Number.MAX_SAFE_INTEGER);
    try { await this.journal.append("document", { path, text: content }); }
    catch (error) { this.poisoned = true; throw error; }
    this.documents.set(path, content);
  }
  readDocument(path: string) {
    const value = this.documents.get(path);
    if (value === undefined) throw new Error("Missing accepted document");
    return value;
  }
  async startSession(id: string, sessionId: string, sessionPath: string) {
    const agent = this.instance(id), previous = agent.sessions.at(-1);
    if (this.state.status !== "running" || this.state.activeAgentId !== id || this.state.pendingAction ||
        (previous && (!previous.endedAt || previous.stopReason !== "context-limit" || previous.transcript.state !== "saved"))) {
      throw new Error("Agent predecessor is not durable");
    }
    agent.sessions.push({ sessionId, sessionPath, transcript: notDue(), startedAt: now(),
      endedAt: null, stopReason: null, handover: null });
    agent.status = "running"; this.state.phase = "executing";
    await this.save();
  }
  /** Called only after the parent's tool result has been published. */
  async dispatch() {
    const action = this.state.pendingAction;
    if (action?.kind !== "assign") throw new Error("No pending delegation");
    const parent = this.instance(action.parentId), session = parent.sessions.at(-1)!;
    if (!this.publications.has(session.sessionPath)) throw new Error("Parent dispatch is not durable");
    this.state.activeAgentId = action.childId; this.state.pendingAction = null;
    this.state.phase = "dispatching";
    await this.save();
    return action.childId;
  }
  async settle(id: string, text: string, reason: "context-limit" | "final-response") {
    const agent = this.instance(id), session = agent.sessions.at(-1);
    if (this.state.status !== "running" || this.state.activeAgentId !== id || agent.status !== "running" ||
        !session || session.endedAt || !this.publications.has(session.sessionPath) ||
        (this.state.pendingAction && (reason === "context-limit" || this.state.pendingAction.kind !== "finish"))) {
      throw new Error("Agent result is not durable");
    }
    const path = `handovers/${id}-${String(agent.sessions.length).padStart(3, "0")}.md`;
    await this.document(path, text);
    session.endedAt = now(); session.stopReason = reason; session.handover = path;
    session.transcript = { state: "saved", path: session.sessionPath, error: null };
    if (reason === "context-limit") {
      this.state.phase = "rotating-agent";
    } else {
      agent.result = path; agent.status = "completed"; agent.endedAt = session.endedAt;
      if (agent.parentId) {
        this.state.activeAgentId = agent.parentId;
        this.instance(agent.parentId).status = "running";
        this.state.phase = "awaiting-review";
      } else {
        if (this.state.pendingAction?.kind !== "finish") throw new Error("Root has not updated the goal");
        this.state.resultSummary = text;
        this.state.status = this.state.goal.status === "complete" ? "completed" : this.state.goal.status as "blocked" | "paused";
        this.state.phase = this.state.status === "completed" ? "ended" : "waiting-for-user";
        this.state.endedAt = this.state.status === "completed" ? now() : null;
        this.state.pendingAction = null; this.state.activeAgentId = null;
      }
    }
    await this.save();
  }
  context(id: string) {
    const agent = this.instance(id);
    return { instanceId: id, parentId: agent.parentId, goal: this.state.goal,
      assignment: agent.assignment,
      parentPlan: agent.parentPlan ? this.readDocument(agent.parentPlan) : null,
      plan: agent.plan ? this.readDocument(agent.plan) : null,
      children: this.state.agents.filter(child => child.parentId === id).map(child => ({
        id: child.id, agent: child.agent, assignment: child.assignment, status: child.status,
        result: child.result ? this.readDocument(child.result) : null })) };
  }
  async interrupt(message: string) {
    this.state.status = "interrupted"; this.state.phase = "recovery-required";
    this.state.failure = message; this.state.activeAgentId = null;
    for (const agent of this.state.agents) {
      if (agent.status === "completed") continue;
      agent.status = "interrupted"; agent.endedAt = now();
      const session = agent.sessions.at(-1);
      if (session && !session.endedAt) { session.endedAt = now(); session.stopReason = "interrupted"; }
    }
    await this.save();
  }
  /** Identity comes from the bound session, never from model arguments. */
  async action(id: string, sessionId: string, callId: string, name: string, args: Record<string, unknown>) {
    if (this.poisoned) throw new Error("Storage degraded");
    const agent = this.instance(id);
    const definition = this.state.configuration.agents.find(definition => definition.id === agent.agent)!;
    if (agent.sessions.at(-1)?.sessionId !== sessionId) throw new Error("Agent session not authorized");
    const key = `${sessionId}:${callId}`;
    const argsHash = createHash("sha256").update(JSON.stringify(args)).digest("hex");
    const previous = this.state.receipts[key];
    if (previous) {
      if (previous.action !== name || previous.argsHash !== argsHash) throw new Error("Call identity reused");
      return previous.result;
    }
    if (this.state.status !== "running" || this.state.activeAgentId !== id || agent.status !== "running" ||
        agent.sessions.at(-1)?.sessionId !== sessionId || agent.sessions.at(-1)?.endedAt ||
        this.state.pendingAction || !definition.availableTools.includes(name)) throw new Error("Agent tool not authorized");
    if (name === "get_goal") {
      if (Object.keys(args).length) throw new Error("get_goal takes no arguments");
      return structuredClone(this.state.goal);
    }
    let result: unknown;
    if (name === "spawn_agent") {
      if (Object.keys(args).some(key => !["agent", "title", "task"].includes(key)) ||
          typeof args.agent !== "string" || !definition.allowedAgents.includes(args.agent)) {
        throw new Error("Selection outside frozen agent allowlist");
      }
      // JSON Schema counts Unicode code points, not UTF-16 code units.
      if (typeof args.title !== "string" || [...args.title].length > 128) throw new Error("Invalid title");
      const title = requireText(args.title), assignment = requireText(args.task);
      const childId = localIdentity("agent", this.state.agents.length + 1);
      this.state.agents.push({ id: childId, agent: args.agent, parentId: id, title, assignment,
        status: "pending", startedAt: now(), endedAt: null, sessions: [], plan: null,
        plans: [], parentPlan: agent.plan, result: null });
      agent.status = "waiting";
      this.state.pendingAction = { kind: "assign", parentId: id, childId };
      this.state.phase = "dispatching";
      result = { saved: true, childId, yield: true };
    } else if (name === "update_goal") {
      if (agent.parentId !== null || Object.keys(args).length !== 1 ||
          !["complete", "blocked", "paused"].includes(String(args.status))) throw new Error("Only the root can update the goal");
      this.state.goal.status = args.status as Goal["status"];
      this.state.pendingAction = { kind: "finish", outcome: String(args.status) };
      this.state.phase = "finalizing";
      result = { saved: true, goal: structuredClone(this.state.goal), next: "Return your final customer-facing summary." };
    } else if (name === "update_plan") {
      if (Object.keys(args).some(key => !["plan", "explanation"].includes(key)) || !Array.isArray(args.plan)) throw new Error("Invalid plan");
      let inProgress = 0;
      const steps = args.plan.map((step: unknown) => {
        if (!step || typeof step !== "object" || Array.isArray(step)) throw new Error("Invalid plan step");
        const item = step as Record<string, unknown>;
        if (Object.keys(item).some(key => !["step", "status"].includes(key)) ||
            !["pending", "in_progress", "completed"].includes(String(item.status))) throw new Error("Invalid plan status");
        if (item.status === "in_progress") inProgress++;
        return `- [${item.status}] ${requireText(item.step)}`;
      });
      if (inProgress > 1) throw new Error("At most one plan step may be in_progress");
      const explanation = args.explanation === undefined ? "" : requireText(args.explanation);
      const path = `plans/${id}-${String(agent.plans.length + 1).padStart(3, "0")}.md`;
      await this.document(path, ["# Plan", explanation, ...steps].filter(Boolean).join("\n\n"));
      agent.plans.push(path); agent.plan = path;
      result = { saved: true, agentId: id, planRevision: path };
    } else throw new Error("Unknown workflow tool");
    this.state.receipts[key] = { action: name, argsHash, result };
    await this.save();
    return result;
  }
}
