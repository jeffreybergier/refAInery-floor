import { createHash } from "node:crypto";
import { identity, localIdentity, requireText } from "./storage.ts";
import type { CoordinatorState, RequestRecord } from "./coordinator-state.ts";
import type { AgentConfiguration } from "./agent-config.ts";

type Outcome = "complete" | "failed" | "blocked";
interface AgentInstance {
  id: string; agent: string; parentId: string | null; title: string; assignment: string;
  status: "pending" | "running" | "waiting" | "completed" | "interrupted";
  sessionId: string | null; result: { status: Outcome; report: string } | null;
}
interface Receipt { action: "spawn_agent" | "update_goal"; argsHash: string; result: unknown }
type Pending = { kind: "assign"; childId: string; callId: string } |
  { kind: "finish"; status: Outcome; report: string; callId: string };
interface Checkpoint {
  runId: string; requestId: string; objective: string;
  status: "running" | "completed" | "failed" | "blocked" | "interrupted";
  activeAgentId: string | null; agents: AgentInstance[]; pending: Pending | null;
  receipts: Record<string, Receipt>;
}
export interface PersistedMessage {
  role?: string; toolName?: string; toolCallId?: string; isError?: boolean; details?: unknown; stopReason?: string;
}

/** One sequential agent tree. Intent is durable before it is returned to Pi;
 * only the matching result in the synced Pi session can advance the workflow. */
export class AgentWorkflow {
  readonly state: Checkpoint;
  readonly configuration: AgentConfiguration;
  private db: CoordinatorState;

  constructor(db: CoordinatorState, request: RequestRecord, configuration: AgentConfiguration) {
    this.db = db; this.configuration = configuration;
    this.state = { runId: identity("run"), requestId: request.id, objective: request.prompt,
      status: "running", activeAgentId: "agent-001", pending: null, receipts: {},
      agents: [{ id: "agent-001", agent: request.rootAgent, parentId: null, title: "Request",
        assignment: request.prompt, status: "pending", sessionId: null, result: null }] };
    db.checkpoint(this.state, true);
  }

  get requiresRecovery() { return this.db.degraded; }
  private save() { this.db.checkpoint(this.state, false); }
  instance(id: string) {
    const agent = this.state.agents.find(agent => agent.id === id);
    if (!agent) throw new Error("Unknown agent instance");
    return agent;
  }
  startSession(id: string, sessionId: string) {
    const agent = this.instance(id);
    if (this.state.status !== "running" || this.state.activeAgentId !== id || this.state.pending || agent.sessionId ||
        this.state.agents.some(candidate => candidate.sessionId === sessionId)) throw new Error("Agent cannot start a conversation");
    agent.sessionId = sessionId;
    agent.status = "running";
    this.save();
  }

  settle(id: string, message: PersistedMessage | undefined) {
    const agent = this.instance(id), pending = this.state.pending;
    // @relation(RF-SW-FLOOR-017, scope=line, role=Implementation)
    if (!agent.sessionId || !pending || this.state.activeAgentId !== id || this.state.status !== "running") {
      throw new Error("No pending action for the active agent");
    }
    // @relation(RF-SW-FLOOR-034, scope=range_start, role=Implementation)
    const receipt = this.state.receipts[`${agent.sessionId}:${pending.callId}`];
    if (message?.role !== "toolResult" || message.toolCallId !== pending.callId || message.isError ||
        !receipt || message.toolName !== receipt.action || JSON.stringify(message.details) !== JSON.stringify(receipt.result)) {
      throw new Error("Workflow action was not acknowledged by its durable Pi tool result");
    }
    // @relation(RF-SW-FLOOR-034, scope=range_end)
    this.state.pending = null;
    if (pending.kind === "assign") {
      this.state.activeAgentId = pending.childId;
    } else {
      // @relation(RF-SW-FLOOR-018, scope=range_start, role=Implementation)
      agent.result = { status: pending.status, report: pending.report };
      agent.status = "completed";
      this.state.activeAgentId = agent.parentId;
      if (agent.parentId) this.instance(agent.parentId).status = "running";
      else this.state.status = pending.status === "complete" ? "completed" : pending.status;
      // @relation(RF-SW-FLOOR-018, scope=range_end)
    }
    this.save();
    return pending.kind;
  }

  childResult(id: string) {
    const child = this.instance(id);
    if (!child.result || child.status !== "completed") throw new Error("Child has not submitted a result");
    return { agentInstanceId: child.id, agent: child.agent, title: child.title, objective: child.assignment, ...child.result };
  }
  goal(id: string, offset: number, limit: number) {
    const agent = this.instance(id);
    const children = this.state.agents.filter(child => child.parentId === id && child.result).reverse();
    const page = children.slice(offset, offset + limit);
    return { instanceId: id, parentId: agent.parentId, objective: agent.assignment,
      status: agent.result?.status ?? "active", originalRequest: this.state.objective,
      completionDestination: agent.parentId ? "parent" : "user", childResults: page.map(child => this.childResult(child.id)),
      totalChildResults: children.length, nextChildOffset: offset + page.length < children.length ? offset + page.length : null };
  }

  interrupt() {
    if (this.state.status !== "running") return;
    this.state.status = "interrupted"; this.state.activeAgentId = null;
    for (const agent of this.state.agents) if (agent.status !== "completed") agent.status = "interrupted";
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
    if (this.state.status !== "running" || this.state.activeAgentId !== id || agent.status !== "running" || this.state.pending ||
        (injected ? !["get_goal", "agent_type_list"].includes(name) : !definition.availableTools.includes(name))) {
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
      // @relation(RF-SW-FLOOR-015, scope=range_start, role=Implementation)
      if (Object.keys(args).some(key => !["kind", "title", "goal"].includes(key)) ||
          typeof args.kind !== "string" || !definition.allowedAgents.includes(args.kind)) throw new Error("Selection outside frozen agent allowlist");
      // @relation(RF-SW-FLOOR-015, scope=range_end)
      if (typeof args.title !== "string" || [...args.title].length > 128) throw new Error("Invalid title");
      const title = requireText(args.title), assignment = requireText(args.goal);
      const childId = localIdentity("agent", this.state.agents.length + 1);
      this.state.agents.push({ id: childId, agent: args.kind, parentId: id, title, assignment,
        status: "pending", sessionId: null, result: null });
      // @relation(RF-SW-FLOOR-013, scope=line, role=Implementation)
      agent.status = "waiting";
      this.state.pending = { kind: "assign", childId, callId };
      result = { agentID: childId, title };
    } else if (name === "update_goal") {
      // @relation(RF-SW-FLOOR-018, scope=range_start, role=Implementation)
      const status = args.status;
      if (Object.keys(args).length !== 2 || (status !== "complete" && status !== "failed" && status !== "blocked")) {
        throw new Error("Invalid goal submission");
      }
      const report = requireText(args.report, Number.MAX_SAFE_INTEGER);
      this.state.pending = { kind: "finish", status, report, callId };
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
