import { createHash } from "node:crypto";
import { Store, now, identity, localIdentity, requireText } from "./storage.ts";
import { Journal, changes, digest } from "./journal.ts";
import { readSession, validatePublication, type SessionPublication } from "./sessions.ts";
import { validateAgentCheckpoint } from "./agent-validation.ts";
import type { AgentConfiguration } from "./agent-config.ts";
import type { Inference } from "./pi.ts";
import { notDue, type Goal, type RequestRecord, type OrchestratorSession } from "./workflow.ts";

export interface AgentConversation extends Omit<OrchestratorSession, "stopReason"> {
  stopReason: OrchestratorSession["stopReason"] | "goal-finalized" | "goal-submitted";
}
export interface AgentInstance {
  id: string; agent: string; parentId: string | null; title: string; assignment: string;
  status: "pending" | "running" | "waiting" | "completed" | "interrupted" | "stopped";
  startedAt: string; endedAt: string | null;
  sessions: AgentConversation[];
  /** Read-only compatibility with pre-v11 saved instances. Never created now. */
  plan?: string | null; plans?: string[]; parentPlan?: string | null;
  result: string | null;
  /** v14: assignment outcome, separate from execution status. */
  outcome?: "complete" | "blocked" | "paused" | null;
}
export interface AgentCheckpoint {
  schemaVersion: 3; runId: string; requestId: string; number: number; savedAt: string;
  startedAt: string; endedAt: string | null;
  status: "running" | "completed" | "blocked" | "paused" | "interrupted";
  phase: "created" | "executing" | "dispatching" | "awaiting-review" | "rotating-agent" | "finalizing" | "ended" | "waiting-for-user" | "recovery-required";
  configuration: AgentConfiguration & { id: string; models: { id: string; provider: string; modelId: string; contextWindow: number; compactionReserveTokens?: number; maxOutputTokens?: number }[] };
  goal: Goal; rootAgentId: string; activeAgentId: string | null; agents: AgentInstance[];
  receipts: Record<string, { action: string; argsHash: string; result: unknown }>;
  pendingAction: { kind: "assign"; parentId: string; childId: string } | { kind: "finish"; outcome: string; report?: string } | null;
  failure: string | null; resultSummary: string | null;
}
export const agentSessions = (state: AgentCheckpoint) => state.agents.flatMap(agent => agent.sessions);
export const agentDocuments = (state: AgentCheckpoint) => [...new Set([
  ...state.agents.flatMap(agent => [...(agent.plans ?? []), agent.result, ...agent.sessions.map(session => session.handover)]),
  state.pendingAction?.kind === "finish" ? state.pendingAction.report : null,
].filter((path): path is string => typeof path === "string"))];

/** One sequential agent tree. A session rollover never creates an instance. */
export class AgentWorkflow {
  state: AgentCheckpoint;
  readonly store: Store;
  readonly workspace: string;
  readonly journal: Journal;
  readonly publications = new Map<string, SessionPublication>();
  private documents = new Map<string, string>();
  private committed?: AgentCheckpoint;
  private poisoned = false;
  get scopedGoals() { return this.state.configuration.toolCatalogVersion === "refainery-tools-v14"; }
  flushSessions: () => Promise<void> = async () => {};
  publishCheckpoint: () => Promise<void> = async () => {};
  constructor(store: Store, request: RequestRecord, configuration: AgentCheckpoint["configuration"],
    workspace = store.path("workspaces", request.id)) {
    this.store = store;
    this.workspace = workspace;
    const at = now(), id = "agent-001";
    this.state = { schemaVersion: 3, runId: identity("run"), requestId: request.id,
      number: 0, savedAt: at, startedAt: at, endedAt: null, status: "running", phase: "created",
      configuration, goal: { objective: request.prompt, status: "active" },
      rootAgentId: id, activeAgentId: id, agents: [{ id, agent: request.rootAgent!, parentId: null,
        title: "Request", assignment: request.prompt, status: "pending", startedAt: at,
        endedAt: null, sessions: [], result: null,
        ...(configuration.toolCatalogVersion === "refainery-tools-v14" ? { outcome: null } : {}) }],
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
  /** Settle a submitted report only after Pi's successful tool result is durable.
   * Submission is a checkpointed intent; uncertain execution is never replayed.
   */
  async settleSubmission(id: string) {
    const action = this.state.pendingAction, agent = this.instance(id), session = agent.sessions.at(-1);
    if (!this.scopedGoals || this.state.status !== "running" || this.state.activeAgentId !== id ||
        agent.status !== "running" || action?.kind !== "finish" || !action.report ||
        !session || session.endedAt || !this.publications.has(session.sessionPath)) {
      throw new Error("No durable goal submission");
    }
    const report = this.readDocument(action.report);
    session.endedAt = now(); session.stopReason = "goal-submitted";
    session.handover = action.report;
    session.transcript = { state: "saved", path: session.sessionPath, error: null };
    agent.result = action.report; agent.outcome = action.outcome as NonNullable<AgentInstance["outcome"]>;
    agent.status = "completed"; agent.endedAt = session.endedAt;
    this.state.pendingAction = null;
    if (agent.parentId) {
      this.state.activeAgentId = agent.parentId;
      this.instance(agent.parentId).status = "running";
      this.state.phase = "awaiting-review";
    } else {
      this.state.goal.status = agent.outcome;
      this.state.resultSummary = report;
      this.state.status = agent.outcome === "complete" ? "completed" : agent.outcome;
      this.state.phase = this.state.status === "completed" ? "ended" : "waiting-for-user";
      this.state.endedAt = this.state.status === "completed" ? now() : null;
      this.state.activeAgentId = null;
    }
    await this.save();
  }
  /** Data carried by spawnFinished, independent of configurable guidance/tools. */
  childResult(id: string) {
    const child = this.instance(id);
    if (!child.result || !child.outcome || child.status !== "completed") throw new Error("Child has not submitted a result");
    return { agentInstanceId: child.id, agent: child.agent, title: child.title,
      objective: child.assignment, status: child.outcome, report: this.readDocument(child.result) };
  }
  goal(id: string, childOffset = 0, childLimit = 10) {
    const agent = this.instance(id);
    const children = this.state.agents.filter(child => child.parentId === id && child.result).reverse();
    const page = children.slice(childOffset, childOffset + childLimit);
    return { instanceId: id, parentId: agent.parentId, objective: agent.assignment,
      status: agent.outcome ?? "active", originalRequest: this.state.goal.objective,
      completionDestination: agent.parentId ? "parent" : "user",
      childResults: page.map(child => this.childResult(child.id)),
      totalChildResults: children.length,
      nextChildOffset: childOffset + page.length < children.length ? childOffset + page.length : null };
  }
  async settle(id: string, text: string, reason: "context-limit" | "final-response") {
    if (this.scopedGoals) throw new Error("A final response is not a goal submission");
    const agent = this.instance(id), session = agent.sessions.at(-1);
    if (this.state.status !== "running" || this.state.activeAgentId !== id || agent.status !== "running" ||
        !session || session.endedAt || !this.publications.has(session.sessionPath) ||
        (this.state.pendingAction && (reason === "context-limit" || this.state.pendingAction.kind !== "finish"))) {
      throw new Error("Agent result is not durable");
    }
    const finishing = this.state.pendingAction?.kind === "finish";
    if (reason === "final-response" && !agent.parentId && !finishing) {
      throw new Error("Assignment returned without closing the goal and no caller remains");
    }
    const path = `handovers/${id}-${String(agent.sessions.length).padStart(3, "0")}.md`;
    await this.document(path, text);
    session.endedAt = now(); session.stopReason = reason; session.handover = path;
    session.transcript = { state: "saved", path: session.sessionPath, error: null };
    if (reason === "context-limit") {
      this.state.phase = "rotating-agent";
    } else {
      agent.result = path; agent.status = "completed"; agent.endedAt = session.endedAt;
      if (finishing) {
        // Goal authority comes from tools, not tree position. Suspended callers
        // did not finish their assignments; preserve that distinction in history.
        for (const other of this.state.agents) {
          if (other.status === "completed") continue;
          other.status = "stopped"; other.endedAt = session.endedAt;
          const suspended = other.sessions.at(-1);
          if (suspended && !suspended.endedAt) {
            if (!this.publications.has(suspended.sessionPath)) throw new Error("Caller session is not durable");
            suspended.endedAt = session.endedAt; suspended.stopReason = "goal-finalized";
            suspended.transcript = { state: "saved", path: suspended.sessionPath, error: null };
          }
        }
        this.state.resultSummary = text;
        this.state.status = this.state.goal.status === "complete" ? "completed" : this.state.goal.status as "blocked" | "paused";
        this.state.phase = this.state.status === "completed" ? "ended" : "waiting-for-user";
        this.state.endedAt = this.state.status === "completed" ? now() : null;
        this.state.pendingAction = null; this.state.activeAgentId = null;
      } else {
        this.state.activeAgentId = agent.parentId;
        this.instance(agent.parentId!).status = "running";
        this.state.phase = "awaiting-review";
      }
    }
    await this.save();
  }
  context(id: string) {
    const agent = this.instance(id);
    return { instanceId: id, parentId: agent.parentId, root: agent.parentId === null,
      workspace: this.workspace, goal: this.state.goal,
      assignment: agent.assignment,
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
  async action(id: string, sessionId: string, callId: string, name: string, args: Record<string, unknown>, injected = false) {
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
        (!injected && (this.state.pendingAction || !definition.availableTools.includes(name)))) throw new Error("Agent tool not authorized");
    if (name === "get_goal" && this.scopedGoals) {
      const { childOffset = 0, childLimit = 10 } = args;
      if (Object.keys(args).some(key => !["childOffset", "childLimit"].includes(key)) ||
          !Number.isSafeInteger(childOffset) || (childOffset as number) < 0 ||
          !Number.isSafeInteger(childLimit) || (childLimit as number) < 1 || (childLimit as number) > 50) {
        throw new Error("Invalid child result page");
      }
      return this.goal(id, childOffset as number, childLimit as number);
    }
    if (["get_goal", "agent_type_list"].includes(name)) {
      if (Object.keys(args).length) throw new Error(`${name} takes no arguments`);
      if (name === "get_goal") return structuredClone(this.state.goal);
      return definition.allowedAgents.map(id => {
        const allowed = this.state.configuration.agents.find(candidate => candidate.id === id)!;
        return { id: allowed.id, name: allowed.name };
      });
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
        status: "pending", startedAt: now(), endedAt: null, sessions: [], result: null,
        ...(this.scopedGoals ? { outcome: null } : {}) });
      agent.status = "waiting";
      this.state.pendingAction = { kind: "assign", parentId: id, childId };
      this.state.phase = "dispatching";
      result = { agentID: childId, title };
    } else if (name === "update_goal") {
      if (this.state.configuration.schemaVersion === 2 && agent.parentId !== null) throw new Error("Only the root can update the goal");
      const keys = this.scopedGoals ? ["status", "report"] : ["status"];
      if (Object.keys(args).length !== keys.length || Object.keys(args).some(key => !keys.includes(key)) ||
          !["complete", "blocked", "paused"].includes(String(args.status))) throw new Error("Invalid goal submission");
      if (this.scopedGoals) {
        const report = requireText(args.report, Number.MAX_SAFE_INTEGER);
        const path = `handovers/${id}-${String(agent.sessions.length).padStart(3, "0")}.md`;
        await this.document(path, report);
        this.state.pendingAction = { kind: "finish", outcome: String(args.status), report: path };
        result = { saved: true, instanceId: id, status: args.status, report,
          completionDestination: agent.parentId ? "parent" : "user" };
      } else {
        this.state.goal.status = args.status as Goal["status"];
        this.state.pendingAction = { kind: "finish", outcome: String(args.status) };
        result = { saved: true, goal: structuredClone(this.state.goal), next: "Return your final customer-facing summary." };
      }
      this.state.phase = "finalizing";
    } else throw new Error("Unknown workflow tool");
    this.state.receipts[key] = { action: name, argsHash, result };
    await this.save();
    return result;
  }
}
