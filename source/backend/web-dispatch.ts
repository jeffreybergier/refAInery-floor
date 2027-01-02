// @relation(RF-SW-FLOOR-134, RF-SW-FLOOR-135, RF-SW-FLOOR-138, RF-SW-FLOOR-139, RF-SW-FLOOR-140, RF-SW-FLOOR-142, scope=range_start, role=Implementation)
import { createHash } from "node:crypto";
import { createServer, connect } from "node:net";
import { chmod, rm, lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { CoordinatorState, IntakeConflict, activeStatus, type CommandKey, type CommandReceipts,
  type QueueItem, type QueueStatus } from "./coordinator-state.ts";
import { ProviderScheduler, priorityRank, type Priority } from "./scheduler.ts";
import { isThinkingLevel, isThinkingOverrideMap, modelBinding, type FrozenModel } from "./models.ts";
import { loadAgentConfiguration, selectableRootCatalog, type AgentConfiguration } from "./agent-config.ts";
import { runAgentTree, type RunOptions } from "./agent-runner.ts";
import { IntakePreflightError, probeIntakeWorkers } from './intake-preflight.ts';
import { configRoot, stateRoot, controlDirectory } from "../environment.ts";
import { prepareHostPi, type HostPi, type InstalledPi } from "./host-models.ts";
import { setTimeout as delay } from 'node:timers/promises';
import { listProfileSkills, skillFlags } from "./pi-skills.ts";
import { SessionReadState } from "./session-read-state.ts";
import type { ReaderWorkflow } from './session-rollup.ts';
import { AgentWorkflow, coordinatorShutdown, replyCheckpoint, rosterStatus, steeringLimit, type SteeringKind, type WorkflowCheckpoint } from "./agent-workflow.ts";
import type { ManagedSession } from '../pi-session-marker.ts';
// @relation(RF-SW-FLOOR-177, RF-SW-FLOOR-178, scope=range_start, role=Implementation)
import { budgetCheckIntervalMs, budgetElapsedMs, budgetWarningMs, defaultTimeBound, timeBounds, type TimeBound } from "./time-bound.ts";
// @relation(RF-SW-FLOOR-177, RF-SW-FLOOR-178, scope=range_end)
// @relation(RF-SW-FLOOR-134, RF-SW-FLOOR-135, RF-SW-FLOOR-138, RF-SW-FLOOR-139, RF-SW-FLOOR-140, RF-SW-FLOOR-142, scope=range_end)

// @relation(RF-SW-FLOOR-134, scope=range_start, role=Implementation)
export const controlSocket = join(controlDirectory, "control.sock");
export interface Acceptance { requestId: string; runId: string | null; status?: QueueStatus; timeBound?: TimeBound }
// @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
export interface SubmitOptions { priority?: Priority; sourceRequestId?: string; source?: string; timeBound?: TimeBound;
  /** Per-agent-kind thinking level overrides validated against the root's reachable tree. */
  thinkingLevels?: Record<string, string>; }
export interface WebDispatch {
  enabled(): boolean;
  busy(): boolean;
  submit(prompt: string, rootAgent?: string, options?: SubmitOptions): Promise<Acceptance>;
  activeRequests?(): QueueItem[];
  onQueueChange?(listener: () => void): (() => void) | undefined;
  requestStatus?(id: string): QueueItem | undefined;
  workflow?(runId: string): WorkflowCheckpoint | undefined;
  halted?(): boolean;
  cancel?(requestId: string): Promise<void>;
  canReply?(marker: ManagedSession): boolean;
  replayReply?(sessionKey: string, operationId: string, message: string): CommandReceipts['reply'] | undefined;
  replyCommand?(sessionKey: string, operationId: string, message: string,
    target: { marker: ManagedSession; file: string; cwd: string }): Promise<CommandReceipts['reply']>;
  catalog?(): ReturnType<typeof selectableRootCatalog> | undefined;
  /** Active resolved agent configuration for the settings view. */
  agents?(): AgentConfiguration | undefined;
  /** Installed host Pi, used to probe the live tool and skill catalog for the settings view. */
  pi?(): InstalledPi | undefined;
  /** Durable read receipts, stored beside the queue instead of in a database per feature. */
  sessionReads?(): SessionReadState | undefined;
  history?(): CoordinatorState['history'] | undefined;
  historyBusy?(id: string): boolean;
  followupPi?(): InstalledPi | undefined;
}
export class SubmissionError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export class WorkerPreflightSubmissionError extends SubmissionError {}
// @relation(RF-SW-FLOOR-134, scope=range_end)

// @relation(RF-SW-FLOOR-135, scope=range_start, role=Implementation)
type Snapshot = { pi: HostPi; agents: AgentConfiguration; models: FrozenModel[] };

function reachable(config: AgentConfiguration, root: string) {
  const ids = new Set([root]);
  for (const id of ids) {
    const agent = config.agents.find(a => a.id === id);
    if (!agent) throw new Error('Unknown agent in delegation graph');
    for (const child of agent.allowedAgents) ids.add(child);
  }
  return config.agents.filter(a => ids.has(a.id));
}

/** One coordinator owns storage, intake and all provider capacity pools. */
export class RequestDispatcher implements WebDispatch {
  private runtime?: { pi: Awaited<ReturnType<typeof prepareHostPi>>; db: CoordinatorState;
    scheduler: ProviderScheduler; agents: AgentConfiguration };
  private active = new Map<string, { controller: AbortController; done: Promise<void>;
    control?: Parameters<NonNullable<RunOptions["onControl"]>>[0] }>();
  private stopping = false;
  private failed = false;
  private budgetCheck?: ReturnType<typeof setInterval>;
  private reads?: SessionReadState;
  private shutdown?: Promise<void>;
  private pending = new Map<string, Promise<HostPi>>();
  private recoveryOrder = Promise.resolve();
  private catalogSnapshot?: Snapshot;
  private latest?: HostPi;
  private intakeShutdown = new AbortController();
  private intakeProbes = new Set<Promise<void>>();

  private readonly probeWorkers: typeof probeIntakeWorkers;
  constructor(probeWorkers = probeIntakeWorkers) { this.probeWorkers = probeWorkers; }
// @relation(RF-SW-FLOOR-135, scope=range_end)

  // @relation(RF-SW-FLOOR-036, scope=line, role=Implementation)
  enabled() { return !!this.runtime && !this.stopping && !this.failed; }
  // @relation(RF-SW-FLOOR-136, scope=range_start, role=Implementation)
  busy() { return this.active.size > 0; }
  catalog() { return this.runtime && selectableRootCatalog(this.runtime.agents); }
  // @relation(RF-SW-FLOOR-182, scope=range_start, role=Implementation)
  /** Per-agent model, thinking-level choices, and delegation edges for the intake UIs. */
  thinkingCatalog() {
    const runtime = this.catalogSnapshot;
    if (!runtime) return [];
    const { defaultModel } = runtime.pi;
    return runtime.agents.agents.map(agent => {
      const binding = modelBinding(agent.model, defaultModel);
      const model = runtime.models.find(candidate =>
        candidate.provider === binding.provider && candidate.modelId === binding.model);
      return { id: agent.id, name: agent.name, model: binding,
        thinkingLevel: agent.thinkingLevel ?? null,
        thinkingLevels: model?.thinkingLevels ?? [],
        defaultThinkingLevel: model?.defaultThinkingLevel ?? null,
        allowedAgents: agent.allowedAgents };
    });
  }
  // @relation(RF-SW-FLOOR-182, scope=range_end)
  agents() { return this.catalogSnapshot?.agents ?? this.runtime?.agents; }
  pi() { return this.latest ?? this.runtime?.pi; }
  activeRequests() { return this.runtime?.db.active() ?? []; }
  onQueueChange(listener: () => void) { return this.runtime?.db.onChange(listener); }
  requestStatus(id: string) { return typeof id === "string" ? this.runtime?.db.get(id) : undefined; }
  // @relation(RF-SW-FLOOR-136, scope=range_end)
  // @relation(RF-SW-FLOOR-137, scope=range_start, role=Implementation)
  workflow(runId: string) {
    const checkpoint = this.runtime?.db.workflow(runId);
    return checkpoint && this.readerWorkflow(checkpoint);
  }

  // @relation(RF-SW-FLOOR-103, scope=range_start, role=Implementation)
  sessionContext(requestIds: ReadonlySet<string>, runIds: ReadonlySet<string>) {
    const context = this.runtime?.db.sessionContext(requestIds, runIds);
    if (!context) return;
    const delivery = new Map<string, unknown>();
    for (const [id, checkpoint] of context.workflows) {
      delivery.set(id, checkpoint.steering?.map(({operationId,targets}) => [operationId,targets]));
      this.readerWorkflow(checkpoint);
    }
    return { ...context, delivery };
  }
  // @relation(RF-SW-FLOOR-103, scope=range_end)

  private readerWorkflow(checkpoint: ReaderWorkflow) {
    // Execution-only state is not part of the reader projection.
    delete checkpoint.recovery;
    delete checkpoint.steering;
    // Include the roster in the reader revision, never in the durable checkpoint.
    const executing = checkpoint.status === 'running' ? this.runtime?.scheduler.executingAgents(checkpoint.requestId) : undefined;
    for (const agent of checkpoint.agents ?? []) {
      delete agent.sessionFile;
      if (!agent.parentId) continue;
      const retired = checkpoint.status !== 'running' && !['completed', 'skipped'].includes(agent.status);
      (checkpoint.roster ??= {})[agent.id] = retired ? 'interrupted' : rosterStatus(agent, executing);
    }
    return checkpoint;
  }
  // @relation(RF-SW-FLOOR-137, scope=range_end)
  // @relation(RF-SW-FLOOR-036, scope=line, role=Implementation)
  halted() { return this.failed; }
  // @relation(RF-SW-FLOOR-136, scope=range_start, role=Implementation)
  followupPi() { return this.enabled() ? this.runtime?.pi : undefined; }
  history() { return this.runtime?.db.history; }
  historyBusy(id: string) { return this.active.has(id); }
  sessionReads() {
    const file = this.runtime?.db.stateFile;
    if (!file) return undefined;
    // @relation(RF-SW-FLOOR-027, scope=line, role=Implementation)
    return this.reads ??= new SessionReadState({ file, directory: stateRoot });
  }
  // @relation(RF-SW-FLOOR-136, scope=range_end)
  // @relation(RF-SW-FLOOR-049, scope=line, role=Implementation)
  async start() {
    // @relation(RF-SW-FLOOR-049, scope=line, role=Implementation)
    const agents = await loadAgentConfiguration(configRoot);
    // @relation(RF-SW-FLOOR-138, scope=range_start, role=Implementation)
    const pi = await prepareHostPi(configRoot);
    const definitions = agents.agents;
    // Unknown skill grants fail startup, before the service can accept work.
    if (definitions.some(agent => agent.skills !== undefined)) {
      const available = await listProfileSkills();
      for (const agent of definitions) skillFlags(agent.skills, available);
    }
    // @relation(RF-SW-FLOOR-138, scope=range_end)
    // @relation(RF-SW-FLOOR-036, scope=line, role=Implementation)
    const db = await CoordinatorState.open(stateRoot, () => this.halt());
    // @relation(RF-SW-FLOOR-049, RF-SW-FLOOR-032, RF-SW-FLOOR-135, scope=range_start, role=Implementation)
    try {
      await db.waitForWorkers();
      // @relation(RF-SW-FLOOR-031, RF-SW-FLOOR-032, scope=line, role=Implementation)
      db.recoverOnStartup();
      // @relation(RF-SW-FLOOR-010, scope=line, role=Implementation)
      const scheduler = new ProviderScheduler({});
      this.runtime = { pi, db, scheduler, agents };
      // @relation(RF-SW-FLOOR-178, scope=line, role=Implementation)
      this.budgetCheck = setInterval(() => this.checkTimeBounds(), budgetCheckIntervalMs);
      this.budgetCheck.unref();
    } catch (error) { db.close(); throw error; }
  }
  // @relation(RF-SW-FLOOR-049, RF-SW-FLOOR-032, RF-SW-FLOOR-135, scope=range_end)
  // @relation(RF-SW-FLOOR-199, scope=range_start, role=Implementation)
  private async resolveModels(config: AgentConfiguration, root?: string): Promise<Snapshot> {
    const { pi, scheduler } = this.runtime!;
    const definitions = root ? reachable(config, root) : config.agents;
    // Share only identical in-flight probes. Each admitted run keeps its own snapshot.
    const key = JSON.stringify(definitions.map(a => a.model));
    let pending = this.pending.get(key);
    if (!pending) {
      pending = pi.discover(definitions).then(async host => {
        await host.probeThinkingLevels(definitions);
        return host;
      }).finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    let host, resolved;
    try {
      host = await pending;
      // Do not share grants, prompts or frozen configuration between callers.
      resolved = host.resolve(definitions);
    } catch {
      throw new SubmissionError(503, 'Required provider discovery failed. Check the provider and Pi model catalog.');
    }
    if (!this.enabled()) throw new SubmissionError(503, 'Coordinator stopped.');
    if (root) {
      for (const provider of new Set(resolved.models.map(m => m.provider))) {
        scheduler.resize(provider, host.capacity[provider]!);
      }
      this.catalogSnapshot = undefined;
    }
    this.latest = host;
    return { pi: host, agents: { ...config, agents: resolved.agents }, models: resolved.models };
  }

  async loadThinkingCatalog() {
    if (!this.catalogSnapshot && this.enabled()) {
      try { this.catalogSnapshot = await this.resolveModels(this.runtime!.agents); }
      catch { return []; } // Roots remain selectable even when no live metadata is available.
    }
    return this.thinkingCatalog();
  }
  // @relation(RF-SW-FLOOR-199, scope=range_end)
  // @relation(RF-SW-FLOOR-032, scope=line, role=Implementation)
  resumeQueue() {
    // @relation(RF-SW-FLOOR-032, scope=range_start, role=Implementation)
    for (const item of this.activeRequests().filter(i => i.status === "queued" || i.status === "running").sort((a, b) =>
      priorityRank(a.request.priority!) - priorityRank(b.request.priority!) || a.request.receivedAt.localeCompare(b.request.receivedAt))) {
      this.launch(item);
    }
    // @relation(RF-SW-FLOOR-032, scope=range_end)
  }
  // @relation(RF-SW-FLOOR-036, scope=range_start, role=Implementation)
  private halt() {
    this.failed = true;
    this.runtime?.scheduler.stop();
    for (const task of this.active.values()) task.controller.abort();
  }
  // @relation(RF-SW-FLOOR-036, scope=range_end)
  // @relation(RF-SW-FLOOR-139, scope=range_start, role=Implementation)
  private commandKey(id: string, content: unknown[]): CommandKey {
    return { id, fingerprint: createHash("sha256").update(JSON.stringify(content)).digest("hex") };
  }
  // @relation(RF-SW-FLOOR-178, scope=range_start, role=Implementation)
  checkTimeBounds(at = Date.now()) {
    for (const requestId of this.active.keys()) this.checkTimeBound(requestId, at);
  }

  private checkTimeBound(requestId: string, at = Date.now()) {
    const task = this.active.get(requestId);
    if (!task?.control || task.controller.signal.aborted) return;
    const { workflow, skipUnstarted } = task.control;
    try {
      // Branch budgets are checked even without a root time bound.
      workflow.advanceBranchBudgets(at);
      for (const agent of [...workflow.state.agents]) {
        if (workflow.settleExpiredBranch(agent.id)) task.control.interruptBranch(agent.id);
      }
      if (!workflow.state.budget) return;
      if (workflow.advanceBudget(at)) skipUnstarted();
      if (workflow.cancelExpiredBudget(at)) task.controller.abort(new Error("Goal time bound exceeded"));
    } catch { this.halt(); }
  }
  // @relation(RF-SW-FLOOR-178, scope=range_end)
  private replay<K extends keyof CommandReceipts>(method: K, key: CommandKey) {
    try { return this.runtime?.db.replayCommand(method, key); }
    catch (error) {
      if (error instanceof IntakeConflict) throw new SubmissionError(409, error.message);
      throw error;
    }
  }
  // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
  async submitCommand(goal: string, root: string | undefined, priority: Priority | undefined, source: string,
    id: string, timeBound?: TimeBound, thinkingLevels?: Record<string, string>) {
    // @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
    // The selected bound and thinking overrides participate in retry identity alongside goal, root, and priority.
    const key = this.commandKey(id, [goal, root, priority, timeBound ?? defaultTimeBound, thinkingLevels ?? null]);
    // @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
    return this.replay("submit", key) ?? this.submit(goal, root, { priority, source, timeBound, thinkingLevels }, key);
  }
  async submit(prompt: string, rootAgent?: string, options: SubmitOptions = {}, command?: CommandKey): Promise<Acceptance> {
    // @relation(RF-SW-FLOOR-139, scope=range_end)
    // @relation(RF-SW-FLOOR-036, scope=line, role=Implementation)
    if (!this.enabled()) throw new SubmissionError(503, "The coordinator is not ready to accept submissions.");
    // @relation(RF-SW-FLOOR-136, scope=line, role=Implementation)
    const catalog = this.catalog()!;
    // @relation(RF-SW-FLOOR-005, scope=range_start, role=Implementation)
    rootAgent ??= catalog.rootAgent ?? undefined;
    if (!rootAgent || !catalog.agents.some(agent => agent.id === rootAgent)) {
      throw new SubmissionError(400, "Choose a selectable root agent from the current catalog.");
    }
    // @relation(RF-SW-FLOOR-005, scope=range_end)
    const input = { prompt, rootAgent, source: options.source ?? 'web', priority: options.priority,
      sourceRequestId: options.sourceRequestId, timeBound: options.timeBound, thinkingLevels: options.thinkingLevels };
    const { db } = this.runtime!;
    const acceptance = (item: QueueItem) => ({ requestId: item.request.id, runId: item.runId,
      status: item.status, timeBound: item.request.timeBound });
    try {
      const replay = db.replaySourceSubmission(input);
      if (replay) return acceptance(replay);
    } catch (error) {
      if (error instanceof IntakeConflict) throw new SubmissionError(409, error.message);
      throw new SubmissionError(400, 'Invalid request, priority, or source request ID.');
    }
    // @relation(RF-SW-FLOOR-183, scope=range_start, role=Implementation)
    // Every override must name an agent reachable from the selected root and a level
    // its bound model actually offers; anything else is rejected before durable intake.
    const deadline = AbortSignal.timeout(10_000);
    const timeoutError = () => new WorkerPreflightSubmissionError(503, 'FLOOR worker preflight timed out; no goal was accepted.');
    const signal = AbortSignal.any([deadline, this.intakeShutdown.signal]);
    const waiting = new AbortController();
    const stopped = () => new SubmissionError(503, 'Coordinator stopped.');
    let snapshot: Snapshot;
    try {
      snapshot = await Promise.race([
        this.resolveModels(this.runtime!.agents, rootAgent),
        once(signal, 'abort', { signal: waiting.signal }).then(() => { throw deadline.aborted ? timeoutError() : stopped(); }),
      ]);
    } finally { waiting.abort(); }
    if (options.thinkingLevels !== undefined) {
      const { agents: definitions, models } = snapshot;
      for (const [kind, level] of Object.entries(options.thinkingLevels)) {
        const agent = definitions.agents.find(candidate => candidate.id === kind);
        if (!agent || !isThinkingLevel(level)) {
          throw new SubmissionError(400, `Choose a thinking level for an agent reachable from root ${rootAgent}.`);
        }
        const binding = modelBinding(agent.model, snapshot.pi.defaultModel);
        const model = models.find(candidate => candidate.provider === binding.provider && candidate.modelId === binding.model);
        if (model?.thinkingLevels && !model.thinkingLevels.includes(level)) {
          throw new SubmissionError(400, `Thinking level ${level} is not available on ${binding.provider}/${binding.model}.`);
        }
      }
    }
    // @relation(RF-SW-FLOOR-183, scope=range_end)
    if (!this.enabled() || this.runtime?.db !== db) throw stopped();
    const probe = this.probeWorkers(snapshot, rootAgent, options.thinkingLevels, signal);
    this.intakeProbes.add(probe);
    try { await probe; }
    catch (error) {
      if (deadline.aborted) throw timeoutError();
      if (signal.aborted) throw stopped();
      if (error instanceof IntakePreflightError) throw new WorkerPreflightSubmissionError(error.status, error.message);
      throw error;
    } finally { this.intakeProbes.delete(probe); }
    if (deadline.aborted) throw timeoutError();
    if (!this.enabled() || this.runtime?.db !== db) throw stopped();
    // @relation(RF-SW-FLOOR-030, scope=line, role=Implementation)
    try {
      // @relation(RF-SW-FLOOR-004, RF-SW-FLOOR-030, scope=range_start, role=Implementation)
      const replay = command && this.replay('submit', command);
      if (replay) return replay;
      // @relation(RF-SW-FLOOR-177, RF-SW-FLOOR-183, scope=line, role=Implementation)
      const item = db.submit(input, command);
      // @relation(RF-SW-FLOOR-004, RF-SW-FLOOR-030, scope=range_end)
      // @relation(RF-SW-FLOOR-140, scope=line, role=Implementation)
      if (item.status === "queued") this.launch(item, snapshot);
      // @relation(RF-SW-FLOOR-030, RF-SW-FLOOR-177, scope=line, role=Implementation)
      return acceptance(item);
    // @relation(RF-SW-FLOOR-141, scope=range_start, role=Implementation)
    } catch (error) {
      // @relation(RF-SW-FLOOR-006, scope=line, role=Implementation)
      if (error instanceof IntakeConflict) throw new SubmissionError(409, error.message);
      // @relation(RF-SW-FLOOR-036, scope=line, role=Implementation)
      if (db.degraded) throw new SubmissionError(command ? 504 : 503,
        "Coordinator state write failed. Execution halted; inspect state before retrying.");
      if (command) throw error; // The module validates durable input before entering the dispatcher.
      throw new SubmissionError(400, "Invalid request, priority, or source request ID.");
    }
  }
  // @relation(RF-SW-FLOOR-141, scope=range_end)
  // @relation(RF-SW-FLOOR-140, scope=range_start, role=Implementation)
  private launch(item: QueueItem, snapshot?: Snapshot) {
    // @relation(RF-SW-FLOOR-036, scope=line, role=Implementation)
    if (!this.enabled() || this.active.has(item.request.id)) return;
    const controller = new AbortController();
    const task = { controller, done: Promise.resolve(), control: undefined as Parameters<NonNullable<RunOptions["onControl"]>>[0] | undefined };
    this.active.set(item.request.id, task);
    task.done = this.execute(item, snapshot, controller.signal, control => {
      task.control = control;
      this.checkTimeBound(item.request.id);
    }).catch(() => this.halt()).finally(() => {
      this.active.delete(item.request.id);
    });
  }
  // @relation(RF-SW-FLOOR-140, scope=range_end)
  // @relation(RF-SW-FLOOR-140, scope=range_start, role=Implementation)
  private async execute({ request, runId }: QueueItem, snapshot: Snapshot | undefined, signal: AbortSignal, onControl: RunOptions["onControl"]) {
    const { db, scheduler, agents } = this.runtime!;
    let slot: ReturnType<ProviderScheduler["session"]> | undefined;
    try {
      const checkpoint = runId ? db.workflow(runId) : undefined;
      if (runId && (!checkpoint?.recovery || checkpoint.status !== "running" || checkpoint.requestId !== request.id)) {
        throw new Error("Invalid saved workflow");
      }
      const rootId = checkpoint?.reply?.agentId ?? 'agent-001';
      const rootKind = checkpoint?.reply ? checkpoint.agents.find(agent => agent.id === rootId)?.agent : request.rootAgent;
      // @relation(RF-SW-FLOOR-199, scope=range_start, role=Implementation)
      const config = checkpoint?.recovery?.configuration ?? agents;
      if (!rootKind || !config.agents.some(a => a.id === rootKind)) throw new Error('Missing saved root');
      if (!snapshot && checkpoint) {
        // Keep deadlines and steering live even before a provider can admit the run.
        const workflow = new AgentWorkflow(db, request, config, checkpoint.recovery!.cwd, checkpoint);
        onControl?.({ workflow, skipUnstarted() {}, interruptBranch() {} });
      }
      if (!snapshot) {
        // Probe concurrently, but enter the scheduler in resumeQueue order.
        // An unavailable provider yields its turn before backing off.
        const previous = this.recoveryOrder;
        let release!: () => void;
        const turn = new Promise<void>(resolve => { release = resolve; });
        this.recoveryOrder = previous.then(() => turn);
        try {
          for (let wait = 1000; !snapshot; wait = Math.min(wait * 2, 30000)) {
            signal.throwIfAborted();
            try { snapshot = await this.resolveModels(config, rootKind); }
            catch (error) {
              release();
              if (!(error instanceof SubmissionError) || !this.enabled()) throw error;
              await delay(wait, undefined, { signal });
            }
          }
          await previous;
        } finally { release(); }
      }
      signal.throwIfAborted();
      const { pi, models: runModels } = snapshot;
      const definition = snapshot.agents.agents.find(a => a.id === rootKind);
      // @relation(RF-SW-FLOOR-199, scope=range_end)
      if (!definition) throw new Error("Root agent does not exist");
      const binding = modelBinding(definition.model, pi.defaultModel);
      slot = scheduler.session({ requestId: request.id, agentId: rootId, provider: binding.provider,
        model: binding.model, priority: request.priority! });
      // Recovered work must reconcile its saved budget before waiting for a
      // seat: the grace deadline may already have passed during downtime.
      if (!checkpoint) await slot.acquire(signal);
      signal.throwIfAborted();
      // @relation(RF-SW-FLOOR-036, RF-SW-FLOOR-032, scope=line, role=Implementation)
      if (!this.enabled() || (!checkpoint && !db.claim(request.id))) return;
      const options: RunOptions = { db, request, pi, models: runModels, signal, checkpoint, onControl,
        checkBudget: () => this.checkTimeBound(request.id), configuration: checkpoint ? agents : snapshot.agents,
        // @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
        thinkingLevels: request.thinkingLevels,
        execution: { scheduler, initialSlot: slot } };
      await runAgentTree(options);
    // @relation(RF-SW-FLOOR-140, scope=range_end)
    // @relation(RF-SW-FLOOR-140, RF-SW-FLOOR-141, scope=range_start, role=Implementation)
    } catch {
      // Never expose arbitrary provider/tool errors (they can echo secrets).
      if (!db.degraded && (signal.reason !== coordinatorShutdown || db.get(request.id)?.cancelRequested)) {
        if (runId && db.get(request.id)?.status === "running") db.interruptRecovery(request.id, runId);
        else if (!runId && (!signal.aborted || db.get(request.id)?.status === "starting")) db.failToStart(request.id, signal.aborted);
      }
    // @relation(RF-SW-FLOOR-037, scope=line, role=Implementation)
    } finally { slot?.close(); }
  }
  // @relation(RF-SW-FLOOR-140, RF-SW-FLOOR-141, scope=range_end)
  // @relation(RF-SW-FLOOR-139, scope=range_start, role=Implementation)
  async cancelCommand(requestId: string, id: string): Promise<CommandReceipts["cancel"]> {
    const key = this.commandKey(id, [requestId]);
    const original = this.replay("cancel", key);
    if (original) return original;
    this.recordCancellation(requestId, key);
    return { requestId, cancellationAccepted: true };
  }
  // @relation(RF-SW-FLOOR-139, scope=range_end)
  // @relation(RF-SW-FLOOR-139, scope=line, role=Implementation)
  async cancel(requestId: string) { this.recordCancellation(requestId); }

  // @relation(RF-SW-FLOOR-197, scope=range_start, role=Implementation)
  private replyContext(marker: ManagedSession) {
    if (!this.enabled() || !marker.requestId) return;
    const { db, agents } = this.runtime!;
    const row = db.get(marker.requestId);
    if (!row || activeStatus(row.status) || row.runId !== marker.runId) return;
    const previous = db.workflow(marker.runId);
    const target = previous?.agents.find(agent => agent.id === marker.agentId && agent.sessionId === marker.sessionId);
    if (!previous?.recovery || previous.status === 'running' || previous.requestId !== row.request.id ||
        !target?.sessionFile || target.parentId || target.id !== 'agent-001' || !agents.agents.some(agent => agent.id === target.agent)) return;
    return { row, previous, target };
  }

  canReply(marker: ManagedSession) { return !!this.replyContext(marker); }

  replayReply(sessionKey: string, operationId: string, message: string) {
    return this.replay('reply', this.commandKey(operationId, [sessionKey, message]));
  }

  async replyCommand(sessionKey: string, operationId: string, message: string,
    target: { marker: ManagedSession; file: string; cwd: string }) {
    const key = this.commandKey(operationId, [sessionKey, message]);
    const original = this.replay('reply', key);
    if (original) return original;
    if (!this.enabled()) throw new SubmissionError(503, 'FLOOR is not ready to accept replies.');
    const { marker, file, cwd } = target;
    const context = this.replyContext(marker);
    if (!context || context.target.sessionFile !== file || context.previous.recovery!.cwd !== cwd) {
      throw new SubmissionError(409, 'This managed session is not available for a reply.');
    }
    // The terminal checkpoint can land just before the old Pi writer closes.
    await this.active.get(context.row.request.id)?.done;
    if (!this.enabled()) throw new SubmissionError(503, 'FLOOR is not ready to accept replies.');
    const snapshot = await this.resolveModels(this.runtime!.agents, context.target.agent);
    const duplicate = this.replay('reply', key);
    if (duplicate) return duplicate;
    const current = this.replyContext(marker);
    if (!current || current.previous.reply?.operationId !== context.previous.reply?.operationId ||
        current.target.sessionFile !== file || current.previous.recovery!.cwd !== cwd) {
      throw new SubmissionError(409, 'This managed session is no longer available for a reply.');
    }
    const { db } = this.runtime!;
    const { row, previous } = current;
    const checkpoint = replyCheckpoint(previous, row.request, snapshot.agents, marker.agentId, operationId, message, row.status);
    const receipt = db.reopenForReply(checkpoint, key);
    this.launch(db.get(row.request.id)!, snapshot);
    return receipt;
  }

  // @relation(RF-SW-FLOOR-197, scope=range_end)

  // @relation(RF-SW-FLOOR-179, RF-SW-FLOOR-180, scope=range_start, role=Implementation)
  /** Kind "steer" is addressed to one agent instance (agentInstanceId is required):
   * an unknown agent is 400, an agent that settled or the request not being
   * steerable is 409. Kind "wrap-up" stays whole-tree and takes no agent. */
  steerCommand(requestId: string, kind: SteeringKind, message: string | undefined, id: string, agentInstanceId?: string) {
    // The addressed agent joins the retry identity: the same operation id with a
    // different target is a conflict, exactly like different message content.
    const key = this.commandKey(id, [requestId, kind, message ?? null, agentInstanceId ?? null]);
    const original = this.replay("steer", key);
    if (original) return original;
    if (!this.enabled()) throw new SubmissionError(503, "The coordinator is not ready to steer jobs.");
    const row = this.requestStatus(requestId);
    if (!row) throw new SubmissionError(404, "Unknown request.");
    const control = this.active.get(requestId)?.control;
    if (row.status !== "running" || row.cancelRequested || !control) throw new SubmissionError(409, "Request is not steerable.");
    if (kind === "steer") {
      const agent = control.workflow.state.agents.find(candidate => candidate.id === agentInstanceId);
      if (!agent) throw new SubmissionError(400, "Unknown agent instance.");
      if (["completed", "skipped", "interrupted"].includes(agent.status)) {
        throw new SubmissionError(409, "Agent is no longer steerable.");
      }
    }
    const receipt = kind === "wrap-up" ? control.workflow.steer(kind, message, key)
      : control.workflow.steerAgent(agentInstanceId!, message!, key);
    if (!receipt) throw new SubmissionError(409, "Steering is no longer available for this request.");
    if (kind === "wrap-up") control.skipUnstarted();
    return receipt;
  }
  // @relation(RF-SW-FLOOR-179, RF-SW-FLOOR-180, scope=range_end)

  // @relation(RF-SW-FLOOR-179, scope=range_start, role=Implementation)
  steeringStatus(row: QueueItem) {
    const run = row.runId ? this.runtime?.db.workflow(row.runId) : undefined;
    // @relation(RF-SW-FLOOR-177, scope=range_start, role=Implementation)
    if (!run) return { canSteer: false, canWrapUp: false, steering: [], timeBound: row.request.timeBound,
      timeBoundRemainingMs: null, timeBoundTriggered: false, timeBoundStage: null,
      timeBoundCancelRemainingMs: null, cancellationReason: null };
    // @relation(RF-SW-FLOOR-177, scope=range_end)
    const operations = run.steering ?? [];
    const running = row.status === "running" && run.status === "running" && !row.cancelRequested &&
      !!this.active.get(row.request.id)?.control && !operations.some(item => item.kind === "wrap-up");
    const at = Date.now();
    const budget = run.budget;
    const remaining = budget && run.status === "running" ? Math.max(0, budget.limitMs - budgetElapsedMs(budget, at)) : null;
    const recovering = run.agents.filter(agent => agent.abortRecovery === "recovering");
    return { canSteer: running && operations.length < steeringLimit, canWrapUp: running,
      ...(recovering.length && !row.cancelRequested && (row.status === "running" || row.status === "interrupted") ? {
        piAbortRecovery: { reason: "unexpected-pi-abort", attempt: 1, limit: 1, agents: recovering.map(agent => agent.id) },
      } : {}),
      // @relation(RF-SW-FLOOR-177, scope=range_start, role=Implementation)
      timeBound: row.request.timeBound,
      timeBoundRemainingMs: remaining,
      timeBoundTriggered: operations.some(item => item.trigger === "time-bound"),
      timeBoundStage: budget?.cancelledAt !== undefined ? "cancelled" : remaining === null ? null :
        budget?.cancelAt !== undefined ? "grace" : remaining <= budgetWarningMs && running ? "warning" : "running",
      timeBoundCancelRemainingMs: budget?.cancelAt !== undefined && row.status === "running" && !row.cancelRequested
        ? Math.max(0, budget.cancelAt - at) : null,
      cancellationReason: budget?.cancelledAt !== undefined ? "time-bound" : null,
      // @relation(RF-SW-FLOOR-177, scope=range_end)
      steering: operations.map(({ operationId, kind, targets, trigger }) => ({ operationId, kind,
        ...(trigger === undefined ? {} : { trigger }),
        targets: run.agents.filter(agent => targets[agent.id]).map(agent => ({ id: agent.id, title: agent.title,
          state: targets[agent.id] === "pending" && run.status !== "running" ? "not-delivered" : targets[agent.id],
          skipped: agent.status === "skipped" })) })) };
    // @relation(RF-SW-FLOOR-179, scope=range_end)
  }
  // @relation(RF-SW-FLOOR-139, scope=range_start, role=Implementation)
  private recordCancellation(requestId: string, command?: CommandKey) {
    if (!this.enabled()) throw new SubmissionError(503, "The coordinator is not ready to cancel jobs.");
    const { db } = this.runtime!;
    const item = this.requestStatus(requestId);
    if (!item) throw new SubmissionError(404, "Unknown request.");
    if (!command && item.status === "cancelled") return;
    if (!activeStatus(item.status)) throw new SubmissionError(409, "Request is no longer active.");
    // @relation(RF-SW-FLOOR-031, scope=range_start, role=Implementation)
    let changed;
    try { changed = db.cancel(requestId, command); }
    catch { throw new SubmissionError(command ? 504 : 503,
      command ? "Could not confirm durable cancellation." : "Could not durably record cancellation."); }
    if (!changed) throw new SubmissionError(409, "Request is no longer active.");
    this.active.get(requestId)?.controller.abort();
    // @relation(RF-SW-FLOOR-031, scope=range_end)
  }
  // @relation(RF-SW-FLOOR-139, scope=range_end)
  // @relation(RF-SW-FLOOR-135, scope=range_start, role=Implementation)
  stop(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.stopping = true;
    // @relation(RF-SW-FLOOR-178, scope=line, role=Implementation)
    if (this.budgetCheck) clearInterval(this.budgetCheck);
    this.budgetCheck = undefined;
    this.shutdown = (async () => {
      this.intakeShutdown.abort();
      for (const task of this.active.values()) task.controller.abort(coordinatorShutdown);
      this.runtime?.scheduler.stop();
      await Promise.allSettled([...this.intakeProbes, ...[...this.active.values()].map(t => t.done)]);
      await this.reads?.close();
      this.reads = undefined;
      this.runtime?.db.close();
      this.catalogSnapshot = undefined;
      this.latest = undefined;
      this.runtime = undefined;
    })();
    return this.shutdown;
  }
}
// @relation(RF-SW-FLOOR-135, scope=range_end)

// @relation(RF-SW-FLOOR-142, scope=range_start, role=Implementation)
/** Private local CLI channel. One JSON frame per socket. */
export async function listenForControl(dispatcher: RequestDispatcher, path = controlSocket) {
  // @relation(RF-SW-FLOOR-142, scope=range_end)
  // @relation(RF-SW-FLOOR-040, scope=range_start, role=Implementation)
  if (path === controlSocket) {
    await mkdir(controlDirectory, { mode: 0o700, recursive: true });
    const directory = await lstat(controlDirectory);
    if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) {
      throw new Error("Host control directory must be private and owned by this user");
    }
  }
  try {
    const existing = await lstat(path);
    if (!existing.isSocket()) throw new Error("Refusing to replace a non-socket control path");
    // @relation(RF-SW-FLOOR-040, scope=range_end)
    // @relation(RF-SW-FLOOR-142, scope=range_start, role=Implementation)
    const stale = await new Promise<boolean>((resolve, reject) => {
      const probe = connect(path);
      probe.once("connect", () => { probe.destroy(); resolve(false); });
      probe.once("error", error => (error as NodeJS.ErrnoException).code === "ECONNREFUSED" ? resolve(true) : reject(error));
    });
    if (!stale) throw new Error("A coordinator already owns the control socket");
    const checked = await lstat(path);
    if (checked.ino !== existing.ino || checked.dev !== existing.dev) throw new Error("Control socket changed during startup");
    await rm(path);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const server = createServer(socket => {
    let text = "", handled = false;
    socket.setEncoding("utf8"); socket.on("error", () => {});
    socket.on("data", chunk => {
      if (handled) return;
      text += chunk;
      if (Buffer.byteLength(text) > 512 * 1024) { socket.destroy(); return; }
      const end = text.indexOf("\n"); if (end < 0) return;
      handled = true;
      void (async () => {
        const frame = text.slice(0, end); text = "";
        let data: any;
        try { data = JSON.parse(frame); } catch { data = undefined; }
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          socket.end("rejected: Malformed control frame\n"); return;
        }
        try {
          // @relation(RF-SW-FLOOR-003, scope=range_start, role=Implementation)
          if (data.type === "submit") {
            // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
            if (data.timeBound !== undefined && !timeBounds.includes(data.timeBound)) {
              socket.end("rejected: Invalid time bound. Choose 2h, 4h, 8h, or unbound.\n"); return;
            }
            // @relation(RF-SW-FLOOR-183, scope=range_start, role=Implementation)
            if (data.thinkingLevels !== undefined && !isThinkingOverrideMap(data.thinkingLevels)) {
              socket.end("rejected: Invalid thinking levels.\n"); return;
            }
            const accepted = await dispatcher.submit(data.prompt, data.rootAgent,
              { priority: data.priority, sourceRequestId: data.sourceRequestId, source: "cli",
                timeBound: data.timeBound,
                ...(data.thinkingLevels === undefined ? {} : { thinkingLevels: data.thinkingLevels }) });
            // @relation(RF-SW-FLOOR-183, scope=range_end)
            socket.end(JSON.stringify(accepted) + "\n");
          // @relation(RF-SW-FLOOR-003, scope=range_end)
          // @relation(RF-SW-FLOOR-142, scope=range_end)
          // @relation(RF-SW-FLOOR-142, scope=range_start, role=Implementation)
          } else if (data.type === "status") {
            socket.end(JSON.stringify(dispatcher.requestStatus(data.requestId) ?? null) + "\n");
          } else if (data.type === "cancel") {
            await dispatcher.cancel(data.requestId); socket.end("cancelled\n");
          } else socket.end("rejected: Unknown control command\n");
        } catch (error) {
          socket.end(`rejected: ${error instanceof SubmissionError ? error.message : "Control request failed"}\n`);
        }
      })();
    });
  });
  server.listen(path); await once(server, "listening");
  // @relation(RF-SW-FLOOR-040, scope=line, role=Implementation)
  try { await chmod(path, 0o600); }
  catch (error) { server.close(); throw error; }
  return server;
}
// @relation(RF-SW-FLOOR-142, scope=range_end)
// @relation(RF-SW-FLOOR-142, scope=range_start, role=Implementation)
export function controlRequest(message: unknown, path = controlSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(path); let text = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify(message) + "\n"));
    socket.on("data", chunk => { text += chunk; });
    socket.on("end", () => resolve(text.trim())); socket.on("error", reject);
  });
}
// @relation(RF-SW-FLOOR-142, scope=range_end)
