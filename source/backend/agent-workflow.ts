import { createHash } from "node:crypto";
import { identity, localIdentity, requireText } from "./storage.ts";
import type { CommandKey, CommandReceipts, CoordinatorState, RequestRecord } from "./coordinator-state.ts";

export type SteeringKind = "steer" | "wrap-up";
export const steeringLimit = 16;
const wrapUpMessage = "Wrap up now. Do not expand your assignment or start new delegation. Summarize what you accomplished and what remains. Call update_goal on its own with an honest status and report; do not claim completion for unfinished work.";
const skipReport = "Skipped by Wrap up before the assignment started.";
type Delivery = "pending" | "delivered" | "not-delivered";
interface Steering {
  operationId: string; kind: SteeringKind; message: string; targets: Record<string, Delivery>;
}
import type { AgentConfiguration } from "./agent-config.ts";

export const coordinatorShutdown = Symbol("coordinator shutdown");

type Outcome = "complete" | "failed" | "blocked";
interface AgentInstance {
  id: string; agent: string; parentId: string | null; title: string; assignment: string;
  status: "staged" | "ready" | "running" | "waiting" | "completed" | "interrupted" | "skipped";
  waitingFor?: string[];
  sessionFile?: string;
  inferenceStarted?: true;
  handoff?: string;
  sessionId: string | null; result: { status: Outcome; report: string } | null;
}
interface Receipt { action: "spawn_agent" | "update_goal"; argsHash: string; result: unknown }
type Pending = { kind: "assign"; children: { childId: string; callId: string }[] } |
  { kind: "finish"; status: Outcome; report: string; callId: string };
export interface WorkflowCheckpoint {
  runId: string; requestId: string; objective: string;
  status: "running" | "completed" | "failed" | "blocked" | "interrupted";
  agents: AgentInstance[]; pending: Record<string, Pending>;
  receipts: Record<string, Receipt>;
  steering?: Steering[];
  recovery?: { version: 1; cwd: string; configuration: AgentConfiguration };
}
export interface PersistedMessage {
  role?: string; toolName?: string; toolCallId?: string; isError?: boolean; details?: unknown; stopReason?: string;
}

/** Intent is durable before it is returned to Pi;
 * only the matching result in the synced Pi session can advance the workflow. */
export class AgentWorkflow {
  readonly state: WorkflowCheckpoint;
  readonly configuration: AgentConfiguration;
  private db: CoordinatorState;

  constructor(db: CoordinatorState, request: RequestRecord, configuration: AgentConfiguration, cwd?: string,
    checkpoint?: WorkflowCheckpoint) {
    this.db = db; this.configuration = configuration;
    if (checkpoint) {
      this.state = checkpoint;
      return;
    }
    this.state = { runId: identity("run"), requestId: request.id, objective: request.prompt,
      status: "running", pending: {}, receipts: {},
      ...(cwd === undefined ? {} : { recovery: { version: 1, cwd, configuration } }),
      agents: [{ id: "agent-001", agent: request.rootAgent, parentId: null, title: "Request",
        assignment: request.prompt, status: "ready", sessionId: null, result: null }] };
    db.checkpoint(this.state, true);
  }

  get requiresRecovery() { return this.db.degraded; }
  get workerLock() { return this.db.workerLock; }
  private save() { this.db.checkpoint(this.state, false); }

  get wrappingUp() { return this.state.steering?.some(item => item.kind === "wrap-up") ?? false; }

  steer(kind: SteeringKind, message: string | undefined, key: CommandKey): CommandReceipts["steer"] | undefined {
    const previous = this.state.steering ?? [];
    if (this.state.status !== "running" || this.wrappingUp || (kind === "steer" && previous.length >= steeringLimit)) return;
    const targets: Steering["targets"] = {};
    for (const agent of this.state.agents) {
      if (agent.status === "completed" || agent.status === "skipped" || agent.status === "interrupted") continue;
      if (kind === "wrap-up" && agent.parentId && !agent.inferenceStarted) {
        agent.status = "skipped";
        this.endDelivery(agent.id);
        targets[agent.id] = "not-delivered";
      } else targets[agent.id] = "pending";
    }
    this.state.steering = [...previous, { operationId: key.id, kind, message: message ?? wrapUpMessage, targets }];
    const receipt = { requestId: this.state.requestId, operationId: key.id, kind, steeringAccepted: true as const };
    this.db.checkpoint(this.state, false, { key, receipt });
    return receipt;
  }

  instructions(id: string) {
    return (this.state.steering ?? []).filter(item => item.targets[id] === "pending" || item.targets[id] === "delivered")
      .map(({ operationId, kind, message }) => ({ operationId, kind, message }));
  }

  confirmSteering(id: string, operations: string[]) {
    let changed = false;
    for (const item of this.state.steering ?? []) {
      if (item.targets[id] === "pending" && operations.includes(item.operationId)) {
        item.targets[id] = "delivered";
        changed = true;
      }
    }
    if (changed) this.save();
  }

  private endDelivery(id: string) {
    for (const item of this.state.steering ?? []) if (item.targets[id] === "pending") item.targets[id] = "not-delivered";
  }
  instance(id: string) {
    const agent = this.state.agents.find(agent => agent.id === id);
    if (!agent) throw new Error("Unknown agent instance");
    return agent;
  }
  startSession(id: string, sessionId: string, sessionFile?: string) {
    const agent = this.instance(id);
    if (this.state.status !== "running" || agent.status !== "ready" || agent.sessionId ||
        this.state.agents.some(candidate => candidate.sessionId === sessionId)) throw new Error("Agent cannot start a conversation");
    agent.sessionId = sessionId;
    agent.sessionFile = sessionFile;
    agent.status = "running";
    this.save();
  }

  rebindUnstartedSession(id: string, sessionFile: string) {
    const agent = this.instance(id);
    if (agent.status !== "running" || agent.inferenceStarted || this.state.pending[id]) throw new Error("Cannot replace a started session");
    agent.sessionFile = sessionFile;
    this.save();
  }

  recordInference(id: string) {
    const agent = this.instance(id);
    if (agent.status !== "running") throw new Error("Agent cannot start a phase");
    if (agent.inferenceStarted) return;
    agent.inferenceStarted = true;
    this.save();
  }

  recordHandoff(id: string, assistantEntryId: string) {
    const agent = this.instance(id);
    if (this.state.pending[id]?.kind !== "assign" || agent.handoff) throw new Error("Unexpected Pi handoff checkpoint");
    agent.handoff = assistantEntryId;
    this.save();
  }

  settle(id: string, messages: readonly PersistedMessage[]) {
    const agent = this.instance(id), pending = this.state.pending[id];
    // @relation(RF-SW-FLOOR-017, scope=line, role=Implementation)
    if (!agent.sessionId || !pending || agent.status !== "running" || this.state.status !== "running") {
      throw new Error("No pending action for the active agent");
    }
    // @relation(RF-SW-FLOOR-034, scope=range_start, role=Implementation)
    const callIds = pending.kind === "assign" ? pending.children.map(child => child.callId) : [pending.callId];
    for (const callId of callIds) {
      const receipt = this.state.receipts[`${agent.sessionId}:${callId}`];
      const matches = messages.filter(message => message.role === "toolResult" && message.toolCallId === callId);
      if (matches.length !== 1 || matches[0].isError || !receipt || matches[0].toolName !== receipt.action ||
          JSON.stringify(matches[0].details) !== JSON.stringify(receipt.result)) {
        throw new Error("Workflow action was not acknowledged by its durable Pi tool result");
      }
    }
    // @relation(RF-SW-FLOOR-034, scope=range_end)
    delete this.state.pending[id];
    delete agent.handoff;
    delete agent.waitingFor;
    if (pending.kind === "assign") {
      // @relation(RF-SW-FLOOR-013, scope=line, role=Implementation)
      agent.status = "waiting";
      agent.waitingFor = pending.children.map(({ childId }) => childId);
      for (const childId of agent.waitingFor) {
        const child = this.instance(childId);
        if (child.status !== "skipped") child.status = "ready";
      }
      this.save();
      return agent.waitingFor;
    }
    // @relation(RF-SW-FLOOR-018, scope=range_start, role=Implementation)
    agent.result = { status: pending.status, report: pending.report };
    agent.status = "completed";
    this.endDelivery(id);
    if (!agent.parentId) this.state.status = pending.status === "complete" ? "completed" : pending.status;
    // @relation(RF-SW-FLOOR-018, scope=range_end)
    this.save();
    return [];
  }

  resume(id: string) {
    const parent = this.instance(id);
    if (this.state.status !== "running" || parent.status !== "waiting" || !parent.waitingFor?.length) {
      throw new Error("No pending child reports for parent");
    }
    const results = parent.waitingFor.map(childId => this.childResult(childId));
    parent.status = "running";
    // Keep delivery reconstructible until the parent settles its next action.
    this.save();
    return results;
  }

  childResult(id: string) {
    const child = this.instance(id);
    const result = child.status === "skipped" ? { status: "skipped" as const, report: skipReport } : child.result;
    if (!result || !["completed", "skipped"].includes(child.status)) throw new Error("Child has not submitted a result");
    return { agentInstanceId: child.id, agent: child.agent, title: child.title, objective: child.assignment, ...result };
  }
  goal(id: string, offset: number, limit: number) {
    const agent = this.instance(id);
    const children = this.state.agents.filter(child => child.parentId === id && (child.result || child.status === "skipped")).reverse();
    const page = children.slice(offset, offset + limit);
    return { instanceId: id, parentId: agent.parentId, objective: agent.assignment,
      status: agent.result?.status ?? "active", originalRequest: this.state.objective,
      completionDestination: agent.parentId ? "parent" : "user", childResults: page.map(child => this.childResult(child.id)),
      totalChildResults: children.length, nextChildOffset: offset + page.length < children.length ? offset + page.length : null };
  }

  interrupt() {
    if (this.state.status !== "running") return;
    this.state.status = "interrupted"; this.state.pending = {};
    for (const agent of this.state.agents) {
      if (agent.status !== "completed" && agent.status !== "skipped") agent.status = "interrupted";
      this.endDelivery(agent.id);
    }
    this.save();
  }

  /** Identity is bound by the coordinator, never supplied by model arguments. */
  async action(id: string, sessionId: string, callId: string, name: string, args: Record<string, unknown>, injected = false) {
    if (this.requiresRecovery) throw new Error("Coordinator state is degraded");
    const agent = this.instance(id);
    // @relation(RF-SW-FLOOR-015, scope=line, role=Implementation)
    if (agent.sessionId !== sessionId) throw new Error("Agent session not authorized");
    const definition = this.configuration.agents.find(definition => definition.id === agent.agent)!;
    const key = `${sessionId}:${callId}`;
    const argsHash = createHash("sha256").update(JSON.stringify(args)).digest("hex");
    const previous = this.state.receipts[key];
    if (previous) {
      if (previous.action !== name || previous.argsHash !== argsHash) throw new Error("Call identity reused");
      return previous.result;
    }
    // @relation(RF-SW-FLOOR-015, scope=range_start, role=Implementation)
    const pending = this.state.pending[id];
    if (this.state.status !== "running" || agent.status !== "running" || pending?.kind === "finish" ||
        (pending && name === "update_goal") || (injected ? !["get_goal", "agent_type_list"].includes(name) : !definition.availableTools.includes(name))) {
      throw new Error("Agent tool not authorized");
    }
    // @relation(RF-SW-FLOOR-015, scope=range_end)
    if (name === "get_goal") {
      const { childOffset = 0, childLimit = 10 } = args;
      if (Object.keys(args).some(key => !["childOffset", "childLimit"].includes(key)) ||
          !Number.isSafeInteger(childOffset) || (childOffset as number) < 0 ||
          !Number.isSafeInteger(childLimit) || (childLimit as number) < 1 || (childLimit as number) > 50) {
        throw new Error("Invalid child result page");
      }
      return this.goal(id, childOffset as number, childLimit as number);
    }
    if (name === "agent_type_list") {
      if (Object.keys(args).length) throw new Error(`${name} takes no arguments`);
      return definition.allowedAgents.map(id => {
        const allowed = this.configuration.agents.find(candidate => candidate.id === id)!;
        return { id: allowed.id, name: allowed.name };
      });
    }
    let result: unknown;
    if (name === "spawn_agent") {
      if (this.wrappingUp) throw new Error("Wrap up is active; new delegation is disabled.");
      // @relation(RF-SW-FLOOR-015, scope=range_start, role=Implementation)
      if (Object.keys(args).some(key => !["kind", "title", "goal"].includes(key)) ||
          typeof args.kind !== "string" || !definition.allowedAgents.includes(args.kind)) throw new Error("Selection outside frozen agent allowlist");
      // @relation(RF-SW-FLOOR-015, scope=range_end)
      if (typeof args.title !== "string" || [...args.title].length > 128) throw new Error("Invalid title");
      const title = requireText(args.title), assignment = requireText(args.goal);
      const childId = localIdentity("agent", this.state.agents.length + 1);
      this.state.agents.push({ id: childId, agent: args.kind, parentId: id, title, assignment,
        status: "staged", sessionId: null, result: null });
      const batch = pending ?? { kind: "assign", children: [] };
      batch.children.push({ childId, callId });
      this.state.pending[id] = batch;
      result = { agentID: childId, title, status: "staged" };
    } else if (name === "update_goal") {
      // @relation(RF-SW-FLOOR-018, scope=range_start, role=Implementation)
      const status = args.status;
      if (Object.keys(args).length !== 2 || (status !== "complete" && status !== "failed" && status !== "blocked")) {
        throw new Error("Invalid goal submission");
      }
      const report = requireText(args.report, Number.MAX_SAFE_INTEGER);
      this.state.pending[id] = { kind: "finish", status, report, callId };
      // @relation(RF-SW-FLOOR-018, scope=range_end)
      result = { saved: true, instanceId: id, status, report, completionDestination: agent.parentId ? "parent" : "user" };
    } else throw new Error("Unknown workflow tool");
    // @relation(RF-SW-FLOOR-034, scope=range_start, role=Implementation)
    this.state.receipts[key] = { action: name, argsHash, result };
    this.save();
    return result;
    // @relation(RF-SW-FLOOR-034, scope=range_end)
  }
}
