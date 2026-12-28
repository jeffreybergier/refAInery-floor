import { createHash } from "node:crypto";
import { identity, localIdentity, requireText } from "./storage.ts";
// @relation(RF-SW-FLOOR-178, scope=line, role=Implementation)
import { budgetCheckIntervalMs, budgetElapsedMs, budgetNoticeIntervalMs, budgetWarningMs, defaultTimeBound, expireBudget,
  timeBoundMs, type RunBudget } from "./time-bound.ts";
import type { CommandKey, CommandReceipts, CoordinatorState, RequestRecord } from "./coordinator-state.ts";

export type SteeringKind = "steer" | "wrap-up";
// @relation(RF-SW-FLOOR-179, scope=line, role=Implementation)
export const steeringLimit = 16;
// @relation(RF-SW-FLOOR-180, scope=line, role=Implementation)
const wrapUpMessage = "Wrap up now. Do not expand your assignment or start new delegation. Summarize what you accomplished and what remains. If you own the goal, call update_goal with an honest status before answering.";
const skipReport = "Skipped by Wrap up before the assignment started.";
type Delivery = "pending" | "delivered" | "not-delivered";
interface Steering {
  operationId: string; kind: SteeringKind; message: string; targets: Record<string, Delivery>;
  /** Set only when the RF-SW-FLOOR-178 bound clock started the wrap-up, never by the GOAL Desk. */
  trigger?: "time-bound";
}
import type { AgentConfiguration } from "./agent-config.ts";

export const coordinatorShutdown = Symbol("coordinator shutdown");

type Outcome = "complete" | "failed" | "blocked";
export type ChildOutcome = Outcome | "timed_out" | "interrupted";
interface AgentInstance {
  id: string; agent: string; parentId: string | null; title: string; assignment: string;
  status: "staged" | "ready" | "running" | "waiting" | "completed" | "interrupted" | "skipped";
  /** Child reports owed to this parent, in spawn order. Delivery is always
   * incremental: a child leaves this queue as soon as its report is handed over. */
  waitingFor?: string[];
  /** Report IDs selected for a prompt, until its native history is verified. */
  delivering?: string[];
  budget?: BranchBudget;
  sessionFile?: string;
  inferenceStarted?: true;
  abortRecovery?: "recovering" | "recovered";
  handoff?: string;
  sessionId: string | null; result: { status: ChildOutcome; report: string } | null;
}
interface Receipt { action: "spawn_agent" | "wait_agent" | "update_goal"; argsHash: string; result: unknown }
// Checkpoints saved before per-child delivery may still carry `resumeOnCompletion`
// on an assign batch and `earlyDelivery` on an instance. Both are ignored now;
// they are never read and are dropped on the next checkpoint write.
type Pending = { kind: 'wait'; callId: string } | { kind: "assign"; children: { childId: string; callId: string }[] } |
  { kind: "finish"; status: Outcome; report?: string; callId: string };

/** Optional per-branch wall-clock budget. Admission to the conversation starts
 * the clock, so queue waits do not count; recovery keeps the persisted deadline
 * and never resets it. Expiry ends only this branch with a timed_out result. */
export interface BranchBudget {
  limitMs: number;
  /** Wall-clock deadline, absent until the Pi session starts. */
  limitAt?: string;
  warned?: true;
  expired?: true;
}
export interface WorkflowCheckpoint {
  runId: string; requestId: string; objective: string;
  status: "running" | "completed" | "failed" | "blocked" | "interrupted";
  agents: AgentInstance[]; pending: Record<string, Pending>;
  receipts: Record<string, Receipt>;
  steering?: Steering[];
  /** Absent for unbound goals and for checkpoints saved before RF-SW-FLOOR-178. */
  budget?: RunBudget;
  recovery?: { version: 1; cwd: string; configuration: AgentConfiguration };
  reply?: { operationId: string; agentId: string; message: string };
  priorOutcomes?: { status: string; agentId: string; result: AgentInstance['result'] }[];
}

export function replyCheckpoint(previous: WorkflowCheckpoint, request: RequestRecord, configuration: AgentConfiguration,
  agentId: string, operationId: string, message: string, previousStatus: string): WorkflowCheckpoint {
  const next = structuredClone(previous);
  const target = next.agents.find(agent => agent.id === agentId)!;
  const priorAgentId = previous.reply?.agentId ?? 'agent-001';
  next.priorOutcomes = [...(next.priorOutcomes ?? []), { status: previousStatus,
    agentId: priorAgentId, result: next.agents.find(a => a.id === priorAgentId)?.result ?? null }];
  next.reply = { operationId, agentId, message };
  next.status = 'running';
  next.pending = {};
  delete next.steering;
  const limitMs = timeBoundMs(request.timeBound);
  next.budget = limitMs === null ? undefined : { limitMs, accumulatedMs: 0, activeSince: null };
  next.recovery = { version: 1, cwd: previous.recovery!.cwd, configuration: structuredClone(configuration) };
  for (const agent of next.agents) {
    if (!['completed', 'interrupted', 'skipped'].includes(agent.status)) agent.status = 'interrupted';
    delete agent.handoff;
    delete agent.waitingFor;
    delete agent.delivering;
  }
  target.status = 'running';
  target.result = null;
  delete target.inferenceStarted;
  delete target.abortRecovery;
  delete target.budget; // The addressed agent now owns this turn's request budget.
  return next;
}
export function finalAnswer(message?: PersistedMessage) {
  if (message?.role !== 'assistant' || message.stopReason !== 'stop' || !Array.isArray(message.content) ||
      message.content.some(block => block.type === 'toolCall')) return;
  const text = message.content.filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('');
  return text.trim() ? text : undefined;
}

export interface PersistedMessage {
  content?: { type: string; text?: string }[];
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
      // Older checkpoints stored a spawn timestamp as the deadline before admission.
      // Drop it (and any premature warning/expiry), but keep terminal results intact.
      for (const agent of this.state.agents) {
        if (agent.budget && !agent.sessionId && (agent.status === "staged" || agent.status === "ready")) {
          agent.budget = { limitMs: agent.budget.limitMs };
        }
      }
      this.recoverBudget();
      return;
    }
    // @relation(RF-SW-FLOOR-178, scope=range_start, role=Implementation)
    const limitMs = timeBoundMs(request.timeBound ?? defaultTimeBound);
    this.state = { runId: identity("run"), requestId: request.id, objective: request.prompt,
      status: "running", pending: {}, receipts: {},
      ...(limitMs === null ? {} : { budget: { limitMs, accumulatedMs: 0, activeSince: null } }),
      ...(cwd === undefined ? {} : { recovery: { version: 1, cwd, configuration } }),
      agents: [{ id: "agent-001", agent: request.rootAgent, parentId: null, title: "Request",
        assignment: request.prompt, status: "ready", sessionId: null, result: null }] };
    // @relation(RF-SW-FLOOR-178, scope=range_end)
    db.checkpoint(this.state, true);
  }

  // A managed reply may temporarily drive a child without promoting it to goal owner.
  ownsGoal(id: string) { return id === this.rootId && this.instance(id).parentId === null; }
  get rootId() { return this.state.reply?.agentId ?? 'agent-001'; }
  private receiptKey(sessionId: string, callId: string) {
    return this.state.reply ? JSON.stringify([this.state.reply.operationId, sessionId, callId]) : `${sessionId}:${callId}`;
  }

  get requiresRecovery() { return this.db.degraded; }
  get workerLock() { return this.db.workerLock; }
  private save() { this.db.checkpoint(this.state, false); }

  // @relation(RF-SW-FLOOR-180, scope=line, role=Implementation)
  get wrappingUp() { return this.state.steering?.some(item => item.kind === "wrap-up") ?? false; }

  // @relation(RF-SW-FLOOR-178, scope=line, role=Implementation)
  // @relation(RF-SW-FLOOR-179, RF-SW-FLOOR-180, scope=range_start, role=Implementation)
  /** Whole-tree Wrap up (RF-SW-FLOOR-180). Kind "steer" no longer exists here:
   * steering is per-agent and entered through steerAgent(). */
  steer(kind: "wrap-up", message: string | undefined, key: CommandKey): CommandReceipts["steer"] | undefined {
    return this.applySteering(kind, message, key.id, key);
  }

  /** Per-agent steering. The instruction targets exactly one unfinished agent
   * instance of this request; nothing else in the tree receives it. */
  // @relation(RF-SW-FLOOR-179, scope=line, role=Implementation)
  steerAgent(agentInstanceId: string, message: string, key: CommandKey): CommandReceipts["steer"] | undefined {
    const agent = this.state.agents.find(candidate => candidate.id === agentInstanceId);
    if (!agent) throw new Error("Unknown agent instance");
    if (["completed", "skipped", "interrupted"].includes(agent.status)) throw new Error("Agent is no longer steerable");
    return this.applySteering("steer", message, key.id, key, undefined, agentInstanceId);
  }

  private applySteering(kind: SteeringKind, message: string | undefined, operationId: string,
    key?: CommandKey, trigger?: "time-bound", agentInstanceId?: string): CommandReceipts["steer"] | undefined {
    const previous = this.state.steering ?? [];
    if (this.state.status !== "running" || this.wrappingUp || (kind === "steer" && previous.length >= steeringLimit)) return;
    const targets: Steering["targets"] = {};
    if (kind === "steer") {
      // steerAgent() validated the target; a steer entry never fans out to the tree.
      targets[agentInstanceId!] = "pending";
    } else for (const agent of this.state.agents) {
      if (agent.status === "completed" || agent.status === "skipped" || agent.status === "interrupted") continue;
      if (kind === "wrap-up" && agent.id !== this.rootId && agent.parentId && !agent.inferenceStarted) {
        agent.status = "skipped";
        this.endDelivery(agent.id);
        this.notifyDelivery(agent.parentId);
        targets[agent.id] = "not-delivered";
      } else targets[agent.id] = "pending";
    }
    // @relation(RF-SW-FLOOR-178, scope=line, role=Implementation)
    this.state.steering = [...previous, { operationId, kind, message: message ?? wrapUpMessage, targets,
      ...(trigger === undefined ? {} : { trigger }) }];
    const receipt = { requestId: this.state.requestId, operationId, kind, steeringAccepted: true as const,
      ...(kind === "steer" ? { agentInstanceId } : {}) };
    this.db.checkpoint(this.state, false, key && { key, receipt });
    return receipt;
  }
  // @relation(RF-SW-FLOOR-179, RF-SW-FLOOR-180, scope=range_end)

  // @relation(RF-SW-FLOOR-179, scope=range_start, role=Implementation)
  instructions(id: string) {
    return (this.state.steering ?? []).filter(item => item.targets[id] === "pending" || item.targets[id] === "delivered")
      .map(({ operationId, kind, message }) => ({ operationId, kind, message }));
  }

  // @relation(RF-SW-FLOOR-179, scope=line, role=Implementation)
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

  // @relation(RF-SW-FLOOR-179, scope=line, role=Implementation)
  private endDelivery(id: string) {
    for (const item of this.state.steering ?? []) if (item.targets[id] === "pending") item.targets[id] = "not-delivered";
  }
  // @relation(RF-SW-FLOOR-179, scope=range_end)
  instance(id: string) {
    const agent = this.state.agents.find(agent => agent.id === id);
    if (!agent) throw new Error("Unknown agent instance");
    return agent;
  }
  startSession(id: string, sessionId: string, sessionFile?: string, at = Date.now()) {
    const agent = this.instance(id);
    if (this.state.status !== "running" || agent.status !== "ready" || agent.sessionId ||
        this.state.agents.some(candidate => candidate.sessionId === sessionId)) throw new Error("Agent cannot start a conversation");
    agent.sessionId = sessionId;
    agent.sessionFile = sessionFile;
    agent.status = "running";
    // The branch clock starts at admission, so queue waits do not spend the budget.
    if (agent.budget) agent.budget.limitAt = new Date(at + agent.budget.limitMs).toISOString();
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

  // @relation(RF-SW-FLOOR-178, scope=range_start, role=Implementation)
  /** In-memory count of prompted phases currently holding a provider seat.
   * The wall-clock budget runs only while this count is positive, so queue and
   * seat waits never consume it and the clock starts at the first prompted phase. */
  private budgetHolders = 0;
  private recoverBudget() {
    const budget = this.state.budget;
    if (!budget || this.state.status !== "running") return;
    // No worker holds a seat on recovery. Preserve the last confirmed interval,
    // not the whole outage. Old checkpoints fall back to legacy accounting.
    if (budget.activeSince) {
      this.closeBudgetInterval(budget, budget.observedAt ?? Date.now());
    }
  }
  budgetPhaseBegin(at = Date.now()) {
    const budget = this.state.budget;
    if (!budget || budget.expiredAt !== undefined || this.state.status !== "running" || this.requiresRecovery) return;
    if (++this.budgetHolders === 1) {
      budget.activeSince = new Date(at).toISOString();
      budget.observedAt = at;
      this.save();
    }
  }
  budgetPhaseEnd(at = Date.now()) {
    const budget = this.state.budget;
    if (!budget || this.budgetHolders === 0) return;
    if (--this.budgetHolders === 0 && budget.activeSince && this.state.status === "running" && !this.requiresRecovery) {
      this.closeBudgetInterval(budget, at);
    }
  }
  private closeBudgetInterval(budget: RunBudget, at: number, save = true) {
    budget.accumulatedMs = budgetElapsedMs(budget, at);
    // A graceful shutdown can close the final seat before the dispatcher
    // handles expiry. Keep the crossing so recovery does not reset grace.
    if (budget.accumulatedMs >= budget.limitMs) budget.crossedAt = at - (budget.accumulatedMs - budget.limitMs);
    budget.activeSince = null;
    delete budget.observedAt;
    if (save) this.save();
  }
  advanceBudget(at: number) {
    const budget = this.state.budget;
    if (!budget || this.state.status !== "running") return;
    // A pre-escalation automatic Wrap up has no expiry timestamp. Give that
    // already-wrapping job one full grace period from its first reconciliation.
    if (budget.expiredAt === undefined && this.state.steering?.some(item => item.trigger === "time-bound")) {
      budget.accumulatedMs = budget.limitMs;
    }
    if (expireBudget(budget, at)) {
      // With automatic Wrap up, the deadline and skipped work commit together.
      if (this.applySteering("wrap-up", undefined, `time-bound:${this.state.runId}`, undefined, "time-bound")) return true;
      this.save(); // Preserve the existing manual Wrap up; still arm the cutoff.
    } else if (budget.activeSince && at - (budget.observedAt ?? Date.parse(budget.activeSince)) >= budgetCheckIntervalMs) {
      budget.observedAt = at;
      this.save();
    }
  }
  cancelExpiredBudget(at: number) {
    const budget = this.state.budget;
    if (this.state.status !== "running" || budget?.cancelAt === undefined || at < budget.cancelAt) return false;
    budget.cancelledAt = at;
    this.interrupt();
    return true;
  }
  budgetNotice(at = Date.now()) {
    const budget = this.state.budget;
    if (!budget || this.state.status !== "running") return null;
    if (budget.cancelAt !== undefined) {
      const minutes = Math.max(0, Math.ceil((budget.cancelAt - at) / 60_000));
      return { sequence: `grace:${minutes}`, text: `FLOOR time budget exhausted. Forced cancellation in ${minutes} min. Report what actually finished now.` };
    }
    const elapsed = budgetElapsedMs(budget, at);
    const remaining = Math.max(0, budget.limitMs - elapsed);
    const warning = remaining <= budgetWarningMs && !this.wrappingUp;
    return { sequence: `${warning ? "warning" : "running"}:${Math.floor(elapsed / budgetNoticeIntervalMs)}`,
      text: `FLOOR goal time budget: ${Math.ceil(remaining / 60_000)} min of shared execution time remaining.` +
        (warning ? " Soft Wrap up: finish what you are working on within the remaining budget, avoid expanding scope, and report what remains." : "") };
  }
  // @relation(RF-SW-FLOOR-178, scope=range_end)

  // Wall-clock branch budgets, independent of the root's prompted-phase clock.
  branchRemaining(id: string, at = Date.now()) {
    const limitAt = this.instance(id).budget?.limitAt;
    return limitAt === undefined ? null : Math.max(0, Date.parse(limitAt) - at);
  }
  /** Mark warned and expired branches. Called by the dispatcher poll and at tool actions. */
  advanceBranchBudgets(at = Date.now()) {
    if (this.state.status !== "running") return;
    let changed = false;
    for (const agent of this.state.agents) {
      const { budget } = agent;
      if (budget?.limitAt === undefined || !["running", "waiting"].includes(agent.status)) continue;
      const remaining = Date.parse(budget.limitAt) - at;
      if (remaining <= 0) {
        if (!budget.expired) { budget.expired = true; changed = true; }
      } else if (!budget.warned && remaining <= Math.min(5 * 60_000, budget.limitMs / 10)) {
        budget.warned = true; changed = true;
      }
    }
    // The dispatcher polls this every few seconds per active run; only a real
    // flag transition may write the checkpoint.
    if (changed) this.save();
  }
  branchNotice(id: string, at = Date.now()): { sequence: string; text: string } | null {
    const { budget } = this.instance(id);
    if (!budget || this.state.status !== "running") return null;
    const remaining = this.branchRemaining(id, at);
    if (remaining === null) return null;
    if (budget.expired || remaining === 0) return { sequence: "branch:exhausted",
      text: "Branch budget exhausted. Call update_goal now with an honest status and report of what finished; do not start new work." };
    if (!budget.warned) return null;
    const minutes = Math.ceil(remaining / 60_000);
    return { sequence: `branch:wrap-up:${minutes}`, text: `Branch wrap-up: ${minutes} min of the branch wall-clock budget remain. Stop starting new work or delegation; verify, commit and report what is finished.` };
  }
  /** Settle an expired branch as timed_out. Returns true when the branch ended. */
  settleExpiredBranch(id: string) {
    const agent = this.instance(id), budget = agent.budget;
    if (!budget?.expired || this.state.status !== "running" || !["running", "waiting"].includes(agent.status)) return false;
    agent.result = { status: "timed_out", report: "Branch wall-clock budget expired before a report was saved. The assignment is unfinished; edits may remain in the working tree and were not verified, committed or rolled back." };
    agent.status = "completed";
    delete this.state.pending[id];
    delete agent.waitingFor;
    delete agent.delivering;
    delete agent.handoff;
    this.endDelivery(id);
    this.retireDescendants(id);
    this.notifyDelivery(agent.parentId);
    this.save();
    return true;
  }

  // In-process delivery notifications for early-delivery parents; never persisted.
  private deliveryWaiters = new Map<string, Set<() => void>>();
  private notifyDelivery(parentId: string | null | undefined) {
    if (!parentId) return;
    const waiters = this.deliveryWaiters.get(parentId);
    if (!waiters) return;
    this.deliveryWaiters.delete(parentId);
    for (const resolve of [...waiters]) resolve();
  }
  /** Resolves when a child of parentId settles or the signal aborts.
   * Callers must register before re-checking deliverable state to avoid a
   * missed-notification race; cancel() detaches an unused waiter. */
  waitDelivery(parentId: string, signal: AbortSignal): Promise<void> & { cancel: () => void } {
    let detach = () => {};
    const promise = new Promise<void>(resolve => {
      let waiters = this.deliveryWaiters.get(parentId);
      if (!waiters) { waiters = new Set(); this.deliveryWaiters.set(parentId, waiters); }
      const done = () => { detach(); resolve(); };
      detach = () => { waiters.delete(done); signal.removeEventListener("abort", done); };
      waiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    }) as Promise<void> & { cancel: () => void };
    promise.cancel = () => detach();
    return promise;
  }

  recordAbortRecovery(id: string) {
    const agent = this.instance(id);
    if (agent.abortRecovery) throw new Error("Pi abort recovery already attempted");
    agent.abortRecovery = "recovering";
    this.save();
  }

  recordHandoff(id: string, assistantEntryId: string) {
    const agent = this.instance(id);
    const pending = this.state.pending[id];
    if (!pending || pending.kind === 'finish' || agent.handoff) throw new Error("Unexpected Pi handoff checkpoint");
    agent.handoff = assistantEntryId;
    this.save();
  }

  verifyReceipt(id: string, callId: string, messages: readonly PersistedMessage[]) {
    const receipt = this.state.receipts[this.receiptKey(this.instance(id).sessionId!, callId)];
    const matches = messages.filter(message => message.role === 'toolResult' && message.toolCallId === callId);
    if (matches.length !== 1 || matches[0].isError || !receipt || matches[0].toolName !== receipt.action ||
        JSON.stringify(matches[0].details) !== JSON.stringify(receipt.result)) {
      throw new Error('Workflow action was not acknowledged by its durable Pi tool result');
    }
  }

  settle(id: string, messages: readonly PersistedMessage[]) {
    const agent = this.instance(id);
    const answer = finalAnswer(messages.at(-1));
    // Ordinary children finish with their native Pi answer. A parent with
    // outstanding work parks instead. Never infer root success from prose.
    const pending = this.state.pending[id] ?? (!this.ownsGoal(id) && !agent.waitingFor?.length && answer
      ? { kind: 'finish' as const, status: 'complete' as const, report: answer, callId: undefined } : undefined);
    // @relation(RF-SW-FLOOR-017, scope=line, role=Implementation)
    if (!agent.sessionId || !pending || agent.status !== "running" || this.state.status !== "running") {
      throw new Error("No pending action for the active agent");
    }
    // @relation(RF-SW-FLOOR-034, scope=range_start, role=Implementation)
    const callIds = pending.kind === "assign" ? pending.children.map(child => child.callId) : pending.callId === undefined ? [] : [pending.callId];
    for (const callId of callIds) this.verifyReceipt(id, callId, messages);
    // @relation(RF-SW-FLOOR-034, scope=range_end)
    if (pending.kind === 'finish' && pending.report === undefined && !answer) throw new Error('Missing final answer');
    if (agent.abortRecovery === "recovering") agent.abortRecovery = "recovered";
    const outstanding = agent.waitingFor;
    delete this.state.pending[id];
    delete agent.handoff;
    delete agent.waitingFor;
    delete agent.delivering;
    if (pending.kind === 'wait') {
      agent.waitingFor = outstanding;
      return this.parkForChildren(id);
    }
    if (pending.kind === "assign") {
      // @relation(RF-SW-FLOOR-013, scope=line, role=Implementation)
      // Frozen catalogs without wait_agent retain their implicit handoff.
      const canWait = this.configuration.agents.find(role => role.id === agent.agent)?.availableTools.includes('wait_agent');
      agent.status = canWait ? 'running' : 'waiting';
      const spawned = pending.children.map(({ childId }) => childId);
      // A parent may still owe reports from an earlier round; keep them queued
      // instead of dropping them, and keep the whole queue in spawn order.
      agent.waitingFor = [...new Set([...(outstanding ?? []), ...spawned])];
      for (const childId of spawned) {
        const child = this.instance(childId);
        if (child.status !== "skipped") child.status = "ready";
      }
      this.save();
      return agent.waitingFor;
    }
    // @relation(RF-SW-FLOOR-018, scope=range_start, role=Implementation)
    agent.result = { status: pending.status, report: pending.report ?? answer! };
    agent.status = "completed";
    this.endDelivery(id);
    this.notifyDelivery(agent.parentId);
    if (id === this.rootId) {
      this.state.status = pending.status === "complete" ? "completed" : pending.status;
      const budget = this.state.budget;
      if (budget?.activeSince) this.closeBudgetInterval(budget, Date.now(), false);
    }
    this.retireDescendants(id);
    // @relation(RF-SW-FLOOR-018, scope=range_end)
    this.save();
    return [];
  }

  /** Recovery: a parent that crashed between deliveries is still "running"
   * with an outstanding queue; put it back into "waiting" so delivery resumes. */
  resumeDelivery(id: string) {
    const parent = this.instance(id);
    if (this.state.status !== "running" || parent.status !== "running" || !parent.waitingFor?.length) return;
    this.parkForChildren(id);
  }

  parkForChildren(id: string) {
    const parent = this.instance(id);
    if (this.state.status !== "running" || parent.status !== "running" || !parent.waitingFor?.length || this.state.pending[id]) {
      throw new Error("No outstanding child reports to wait for");
    }
    parent.status = "waiting";
    delete parent.delivering;
    this.save();
    return parent.waitingFor;
  }

  /** Hand the parent every child that has already reported in this wake-up,
   * keeping the rest queued for a later one. Reports already delivered stay out
   * of the queue, so a coalesced wake-up never repeats a report. Returns null
   * when nothing is ready yet, so the runner waits for the next completion. */
  // @relation(RF-SW-FLOOR-013, scope=line, role=Implementation)
  hasReadyDelivery(id: string) { return this.readyDeliveries(id).length > 0; }

  private readyDeliveries(id: string) {
    const parent = this.instance(id);
    if (this.state.status !== 'running' || !['waiting', 'running'].includes(parent.status) || this.state.pending[id]) return [];
    // Wrap-up skips are visible in the roster immediately, but should not wake
    // a parent before a running branch can return its actual work.
    const owed = parent.waitingFor ?? [];
    const done = owed.filter(childId => this.instance(childId).status === "completed");
    if (!done.length && owed.some(childId => this.instance(childId).status !== "skipped")) return [];
    return owed.filter(childId => ["completed", "skipped"].includes(this.instance(childId).status));
  }

  recoverDelivery(id: string, recorded: boolean) {
    const agent = this.instance(id);
    if (!agent.delivering?.length) return;
    if (!recorded) {
      const owed = new Set([...agent.delivering, ...(agent.waitingFor ?? [])]);
      agent.waitingFor = this.state.agents.filter(child => owed.has(child.id)).map(child => child.id);
    }
    delete agent.delivering;
    this.save();
  }

  deliverReady(id: string) {
    const parent = this.instance(id);
    const ready = this.readyDeliveries(id);
    if (!ready.length) return null;
    const results = ready.map(childId => this.childResult(childId));
    parent.waitingFor = parent.waitingFor!.filter(childId => !ready.includes(childId));
    if (!parent.waitingFor.length) delete parent.waitingFor;
    parent.status = "running";
    parent.delivering = ready;
    this.save();
    return results;
  }

  /** The caller's own direct children, in spawn order. `reported` is true once
   * that child's report left the delivery queue for this caller. */
  roster(id: string, at = Date.now()) {
    const outstanding = new Set(this.instance(id).waitingFor ?? []);
    return this.state.agents.filter(child => child.parentId === id).map(child => ({
      instanceId: child.id, agent: child.agent, title: child.title, status: child.status,
      reported: !outstanding.has(child.id) && ["completed", "skipped"].includes(child.status),
      budgetRemainingMs: child.budget?.limitAt === undefined ? null : this.branchRemaining(child.id, at),
      objective: child.assignment,
    }));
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
    const reply = this.state.reply?.agentId === id ? this.state.reply.message : undefined;
    return { instanceId: id, parentId: id === this.rootId ? null : agent.parentId, objective: reply ?? agent.assignment,
      status: agent.result?.status ?? "active", originalRequest: this.state.objective,
      completionDestination: id === this.rootId ? "user" : "parent", childResults: page.map(child => this.childResult(child.id)),
      totalChildResults: children.length, nextChildOffset: offset + page.length < children.length ? offset + page.length : null };
  }

  /** Pending reports and actions of abandoned descendants must not survive their parent. */
  private retireDescendants(id: string) {
    const subtree = new Set([id]);
    // Instances are appended after their parents.
    for (const agent of this.state.agents) {
      if (!agent.parentId || !subtree.has(agent.parentId)) continue;
      subtree.add(agent.id);
      if (!["completed", "skipped", "interrupted"].includes(agent.status)) {
        agent.status = agent.inferenceStarted ? "interrupted" : "skipped";
      }
      delete this.state.pending[agent.id];
      delete agent.waitingFor;
      delete agent.delivering;
      delete agent.handoff;
      this.endDelivery(agent.id);
    }
  }

  failBranch(id: string) {
    const agent = this.instance(id);
    agent.status = "completed";
    agent.result = { status: "interrupted", report: "Worker stopped before an acknowledged goal report was saved." };
    delete this.state.pending[id];
    delete agent.waitingFor;
    delete agent.delivering;
    delete agent.handoff;
    this.endDelivery(id);
    this.retireDescendants(id);
    this.notifyDelivery(agent.parentId);
    this.save();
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
  /** Model-facing vocabulary is independent of historical checkpoint fields. */
  async modelAction(id: string, sessionId: string, callId: string, name: string, args: Record<string, unknown>) {
    if (name === 'spawn_agent') {
      if (Object.keys(args).some(key => !['agent_type', 'task_name', 'message'].includes(key))) throw new Error('Invalid assignment');
      return this.action(id, sessionId, callId, name, { kind: args.agent_type, title: args.task_name, goal: args.message });
    }
    if (name === 'list_agents' || name === 'wait_agent') return this.action(id, sessionId, callId, name, args);
    if (!this.ownsGoal(id) || !['get_goal', 'update_goal'].includes(name)) throw new Error('Agent tool not authorized');
    if (name === 'get_goal') {
      if (Object.keys(args).length) throw new Error('get_goal takes no arguments');
      const { objective, status } = await this.action(id, sessionId, callId, name, args) as ReturnType<AgentWorkflow['goal']>;
      return { objective, status };
    }
    if (Object.keys(args).length !== 1 || !('status' in args)) throw new Error('Expected only status');
    return this.action(id, sessionId, callId, name, args, 'status');
  }

  async action(id: string, sessionId: string, callId: string, name: string, args: Record<string, unknown>, format: 'legacy' | 'status' = 'legacy') {
    if (this.requiresRecovery) throw new Error("Coordinator state is degraded");
    const agent = this.instance(id);
    // @relation(RF-SW-FLOOR-015, scope=line, role=Implementation)
    if (agent.sessionId !== sessionId) throw new Error("Agent session not authorized");
    const definition = this.configuration.agents.find(definition => definition.id === agent.agent)!;
    const key = this.receiptKey(sessionId, callId);
    const argsHash = createHash("sha256").update(JSON.stringify(args)).digest("hex");
    const previous = this.state.receipts[key];
    if (previous) {
      if (previous.action !== name || previous.argsHash !== argsHash) throw new Error("Call identity reused");
      return previous.result;
    }
    // @relation(RF-SW-FLOOR-015, scope=range_start, role=Implementation)
    const pending = this.state.pending[id];
    if (this.state.status !== "running" || agent.status !== "running" || pending?.kind === "finish" || pending?.kind === 'wait' ||
        (pending && (name === "update_goal" || name === 'wait_agent')) || !definition.availableTools.includes(name)) {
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
    // @relation(RF-SW-FLOOR-013, scope=line, role=Implementation)
    // Read-only roster of the caller's own direct children. Ownership comes from
    // the bound instance, so no argument can select another branch's agents.
    if (name === "list_agents") {
      if (Object.keys(args).length) throw new Error(`${name} takes no arguments`);
      return this.roster(id);
    }
    let result: unknown;
    if (name === 'wait_agent') {
      if (Object.keys(args).length) throw new Error('wait_agent takes no arguments');
      if (!agent.waitingFor?.length) throw new Error('No outstanding child reports to wait for');
      this.state.pending[id] = { kind: 'wait', callId };
      result = { status: 'waiting', notify: 'agent_returned' };
    } else if (name === "spawn_agent") {
      this.advanceBranchBudgets();
      if (this.wrappingUp) throw new Error("Wrap up is active; new delegation is disabled.");
      if (agent.budget?.warned) throw new Error("Branch budget is in wrap-up; new delegation is disabled.");
      // @relation(RF-SW-FLOOR-015, scope=range_start, role=Implementation)
      if (Object.keys(args).some(key => !["kind", "title", "goal", "budgetMs"].includes(key)) ||
          typeof args.kind !== "string" || !definition.allowedAgents.includes(args.kind)) throw new Error("Selection outside frozen agent allowlist");
      // @relation(RF-SW-FLOOR-015, scope=range_end)
      if (typeof args.title !== "string" || [...args.title].length > 128) throw new Error("Invalid title");
      if (args.budgetMs !== undefined && (typeof args.budgetMs !== "number" || !Number.isSafeInteger(args.budgetMs) ||
          args.budgetMs < 1_000 || args.budgetMs > 86_400_000)) throw new Error("Invalid budgetMs");
      const title = requireText(args.title), assignment = requireText(args.goal);
      const childId = localIdentity("agent", this.state.agents.length + 1);
      this.state.agents.push({ id: childId, agent: args.kind, parentId: id, title, assignment,
        status: "staged", sessionId: null, result: null,
        ...(args.budgetMs === undefined ? {} : { budget: { limitMs: args.budgetMs } }) });
      const batch = pending ?? { kind: "assign", children: [] };
      batch.children.push({ childId, callId });
      this.state.pending[id] = batch;
      // @relation(RF-SW-FLOOR-013, scope=line, role=Implementation)
      // The receipt promises the notification, not the report: the child is only
      // staged here and its result arrives later as an `agent_returned` event.
      result = { agentID: childId, agent: args.kind, title, status: "staged", notify: "agent_returned" };
    } else if (name === "update_goal") {
      // @relation(RF-SW-FLOOR-018, scope=range_start, role=Implementation)
      const status = args.status;
      const statusOnly = format === 'status';
      if (Object.keys(args).length !== (statusOnly ? 1 : 2) || (status !== "complete" && status !== "failed" && status !== "blocked")) {
        throw new Error("Invalid goal submission");
      }
      const report = statusOnly ? undefined : requireText(args.report, Number.MAX_SAFE_INTEGER);
      this.state.pending[id] = { kind: "finish", status, report, callId };
      // @relation(RF-SW-FLOOR-018, scope=range_end)
      result = { saved: true, instanceId: id, status, report, completionDestination: id === this.rootId ? "user" : "parent" };
    } else throw new Error("Unknown workflow tool");
    // @relation(RF-SW-FLOOR-034, scope=range_start, role=Implementation)
    this.state.receipts[key] = { action: name, argsHash, result };
    this.save();
    return result;
    // @relation(RF-SW-FLOOR-034, scope=range_end)
  }
}
