import { performance } from "node:perf_hooks";

export const priorities = ["user-interactive", "user-initiated", "background"] as const;
export type Priority = typeof priorities[number];
export const priorityRank = (priority: Priority) => priorities.indexOf(priority);
export interface SchedulerSettings {
  toolWaitYieldMs: number;
  userInteractiveAllowsYielding: boolean;
}
export const defaultSchedulerSettings: SchedulerSettings = {
  toolWaitYieldMs: 2000, userInteractiveAllowsYielding: true,
};
export interface SessionIdentity {
  requestId: string; agentId: string; provider: string; model: string; priority: Priority;
}
export type SchedulingPhase = "ready" | "using-model" | "executing" | "waiting-for-tool" | "finished";
export interface SchedulingEvent extends SessionIdentity {
  phase: SchedulingPhase; reason: string; slotHeld: boolean; reserved: boolean;
}
type Phase = "ready" | "model" | "held" | "tool" | "closed";
type Waiter = { order: number; kind: "model" | "tool" | "work";
  resolve: () => void; reject: (error: Error) => void; cleanup: () => void };
interface Pool { limit: number; sessions: Set<ExecutionSlot> }
export interface SchedulerClock {
  now(): number;
  setTimeout(callback: () => void, delay: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}
const realClock: SchedulerClock = {
  now: () => performance.now(), setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: timer => clearTimeout(timer),
};
const cancelled = () => new Error("Scheduled execution cancelled");

/** One coordinator owns these pools. Capacity counts execution leases, not live
 * conversations. No tool implementation, arguments or OS process is replaced.
 * Model responses are never preempted. Reentrancy is confined to drain(), whose
 * grants change state synchronously before waking a caller.
 */
export class ProviderScheduler {
  readonly settings: SchedulerSettings;
  readonly clock: SchedulerClock;
  private pools = new Map<string, Pool>();
  private sequence = 0;
  private stopped = false;
  private draining = false;
  private observe: (event: SchedulingEvent) => void;
  constructor(capacities: Record<string, number>, settings = defaultSchedulerSettings,
    observe: (event: SchedulingEvent) => void = () => {}, clock = realClock) {
    this.observe = observe;
    if (!Number.isSafeInteger(settings.toolWaitYieldMs) || settings.toolWaitYieldMs < 0 ||
        settings.toolWaitYieldMs > 2147483647 || typeof settings.userInteractiveAllowsYielding !== "boolean") {
      throw new Error("Invalid scheduler settings");
    }
    this.settings = { ...settings }; this.clock = clock;
    for (const [id, limit] of Object.entries(capacities)) {
      if (!id || !Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid provider capacity");
      this.pools.set(id, { limit, sessions: new Set() });
    }
  }
  session(identity: SessionIdentity) {
    if (this.stopped) throw cancelled();
    const pool = this.pools.get(identity.provider);
    if (!pool || !priorities.includes(identity.priority)) throw new Error("Unknown provider or priority");
    if ([...pool.sessions].some(s => s.identity.requestId === identity.requestId && s.identity.agentId === identity.agentId)) {
      throw new Error("Duplicate scheduled agent instance");
    }
    const slot = new ExecutionSlot(this, pool, { ...identity });
    pool.sessions.add(slot);
    return slot;
  }
  event(slot: ExecutionSlot, reason: string) {
    const phase: SchedulingPhase = slot.phase === "model" ? "using-model" : slot.phase === "tool"
      ? "waiting-for-tool" : slot.phase === "closed" ? "finished" : slot.phase === "held" ? "executing" : "ready";
    const event = { ...slot.identity, phase, reason, slotHeld: slot.held,
      reserved: slot.held && slot.phase === "tool" && slot.identity.priority === "user-interactive" &&
        !this.settings.userInteractiveAllowsYielding };
    this.observe(event); slot.notify(event);
  }
  order() { return ++this.sequence; }
  get halted() { return this.stopped; }
  /** A storage failure stops admission immediately; owners release only after
   * their in-flight calls actually settle, so cancellation cannot oversubscribe.
   */
  stop() {
    this.stopped = true;
    for (const pool of this.pools.values()) for (const slot of pool.sessions) slot.cancelWait();
  }
  snapshot() {
    return [...this.pools].map(([provider, pool]) => ({ provider,
      allowedSimultaneousSessions: pool.limit,
      occupiedSlots: [...pool.sessions].filter(s => s.held).length,
      modelCalls: [...pool.sessions].filter(s => s.phase === "model" && s.held).length,
      waiting: [...pool.sessions].filter(s => s.waiter).length,
      reservedSlots: [...pool.sessions].filter(s => s.held && s.phase === "tool" &&
        s.identity.priority === "user-interactive" && !this.settings.userInteractiveAllowsYielding).length,
    }));
  }
  drain() {
    if (this.draining || this.stopped) return;
    this.draining = true;
    try {
      for (const pool of this.pools.values()) {
        const pending = [...pool.sessions].filter(s => s.waiter).sort((a, b) =>
          priorityRank(a.identity.priority) - priorityRank(b.identity.priority) || a.waiter!.order - b.waiter!.order);
        for (const next of pending) {
          const owners = [...pool.sessions].filter(s => s.held);
          if (pool.limit && owners.length >= pool.limit) {
            // Interactive arrival can reclaim an idle/tool slot immediately,
            // including one reserved by another waiting interactive request.
            // Other work borrows tool slots only after the configured grace.
            const victim = owners.filter(owner => owner !== next && owner.phase !== "model" &&
              ((next.identity.priority === "user-interactive" &&
                  (owner.phase === "tool" || owner.responseBoundary || priorityRank(owner.identity.priority) > 0)) ||
               (owner.phase === "tool" && owner.waitElapsed &&
                  (owner.identity.priority !== "user-interactive" || this.settings.userInteractiveAllowsYielding))))
              .sort((a, b) => priorityRank(b.identity.priority) - priorityRank(a.identity.priority))[0];
            if (!victim) break;
            victim.held = false;
            this.event(victim, next.identity.priority === "user-interactive" ? "interactive-preemption" : "tool-wait-yield");
          }
          const waiter = next.waiter!;
          if (waiter.kind === "work") next.admissionOrder = waiter.order;
          next.waiter = undefined; waiter.cleanup();
          next.held = true;
          next.phase = waiter.kind === "model" ? "model" : waiter.kind === "tool" ? "tool" : "held";
          this.event(next, "slot-acquired");
          waiter.resolve();
        }
      }
    } finally { this.draining = false; }
  }
}

/** Bound to one agent instance; all descendants inherit the request priority.
 * Only acquire() waits. Completion callbacks never wait for a slot, allowing Pi
 * to persist a finished tool result while another request uses the model.
 */
export class ExecutionSlot {
  phase: Phase = "ready";
  held = false;
  responseBoundary = false;
  waiter?: Waiter;
  waitElapsed = false;
  admissionOrder?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private waited = 0;
  private waitingSince?: number;
  private waitingListeners = new Set<(waiting: boolean) => void>();
  private eventListener?: (event: SchedulingEvent) => void;
  onEvent(listener?: (event: SchedulingEvent) => void) { this.eventListener = listener; }
  notify(event: SchedulingEvent) { this.eventListener?.(event); }
  private scheduler: ProviderScheduler;
  private pool: Pool;
  readonly identity: SessionIdentity;
  constructor(scheduler: ProviderScheduler, pool: Pool, identity: SessionIdentity) {
    this.scheduler = scheduler; this.pool = pool; this.identity = identity;
  }
  get waitingMs() { return this.waited + (this.waitingSince === undefined ? 0 : this.scheduler.clock.now() - this.waitingSince); }
  onWaiting(listener: (waiting: boolean) => void) {
    this.waitingListeners.add(listener);
    return () => { this.waitingListeners.delete(listener); };
  }
  private waiting(value: boolean) {
    if (value) this.waitingSince = this.scheduler.clock.now();
    else if (this.waitingSince !== undefined) {
      this.waited += this.scheduler.clock.now() - this.waitingSince; this.waitingSince = undefined;
    }
    for (const listener of this.waitingListeners) listener(value);
  }
  private clearTimer() {
    if (this.timer !== undefined) this.scheduler.clock.clearTimeout(this.timer);
    this.timer = undefined; this.waitElapsed = false;
  }
  private async acquire(kind: Waiter["kind"], signal?: AbortSignal, order?: number) {
    if (signal?.aborted || this.scheduler.halted || this.phase === "closed") throw cancelled();
    if (this.waiter) throw new Error("Concurrent scheduling on one agent");
    if (this.held) {
      this.phase = kind === "model" ? "model" : kind === "tool" ? "tool" : "held";
      return;
    }
    this.phase = "ready";
    this.waiting(true);
    try {
      await new Promise<void>((resolve, reject) => {
        const abort = () => { this.cancelWait(); this.scheduler.drain(); };
        this.waiter = { kind, order: order ?? this.scheduler.order(), resolve, reject,
          cleanup: () => signal?.removeEventListener("abort", abort) };
        signal?.addEventListener("abort", abort, { once: true });
        this.scheduler.event(this, "waiting-for-capacity");
        this.scheduler.drain();
      });
      if (signal?.aborted || this.scheduler.halted) { this.release("cancelled"); throw cancelled(); }
    } finally { this.waiting(false); }
  }
  async beforeModel(signal?: AbortSignal) {
    // Rotate at every model boundary, including each native summary/retry.
    const admitted = this.admissionOrder; this.admissionOrder = undefined;
    this.release("model-boundary", false);
    await this.acquire("model", signal, admitted);
  }
  afterModel() {
    if (this.phase !== "model") return;
    this.phase = "held"; this.responseBoundary = true;
    this.scheduler.event(this, "model-finished");
    this.scheduler.drain();
  }
  async beforeWork(signal?: AbortSignal) { await this.acquire("work", signal); }
  async beforeTool(signal?: AbortSignal) {
    this.scheduler.drain();
    await this.acquire("tool", signal);
    this.responseBoundary = false;
    this.clearTimer();
    this.scheduler.event(this, "tool-started");
    this.timer = this.scheduler.clock.setTimeout(() => {
      this.timer = undefined; this.waitElapsed = true;
      this.scheduler.event(this, "tool-wait-threshold");
      this.scheduler.drain();
    }, this.scheduler.settings.toolWaitYieldMs);
  }
  afterTool() {
    this.clearTimer();
    if (this.phase === "closed") return;
    this.phase = this.held ? "held" : "ready";
    this.scheduler.event(this, "tool-finished");
    this.scheduler.drain();
  }
  release(reason: string, drain = true) {
    this.clearTimer(); this.held = false; this.responseBoundary = false;
    if (this.phase !== "closed") this.phase = "ready";
    this.scheduler.event(this, reason);
    if (drain) this.scheduler.drain();
  }
  cancelWait() {
    if (!this.waiter) return;
    const waiter = this.waiter; this.waiter = undefined;
    waiter.cleanup(); waiter.reject(cancelled());
  }
  close() {
    this.cancelWait(); this.phase = "closed";
    this.release("session-finished"); this.pool.sessions.delete(this);
  }
}
