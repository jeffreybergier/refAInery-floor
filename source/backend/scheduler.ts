// @relation(RF-SW-FLOOR-009, scope=line, role=Implementation)
export const priorities = ["user-interactive", "user-initiated", "background"] as const;
export type Priority = typeof priorities[number];
export const priorityRank = (priority: Priority) => priorities.indexOf(priority);
interface SessionIdentity { requestId: string; agentId: string; provider: string; model: string; priority: Priority }
export interface SchedulingEvent extends SessionIdentity { phase: "ready" | "executing" | "finished" }
interface Pool { limit: number; sessions: Set<ExecutionSlot> }
interface Waiter { order: number; resolve: () => void; reject: (error: Error) => void; cleanup: () => void }
const cancelled = () => new Error("Scheduled execution cancelled");

/** One seat per prompted phase, including tools and compaction. Admission is
 * FIFO within a priority and never preempts a running phase. */
export class ProviderScheduler {
  private pools = new Map<string, Pool>();
  private sequence = 0;
  private stopped = false;
  private readonly observe: (event: SchedulingEvent) => void;
  constructor(capacities: Record<string, number>, observe: (event: SchedulingEvent) => void = () => {}) {
    this.observe = observe;
    for (const [id, limit] of Object.entries(capacities)) this.resize(id, limit);
  }
  /** Keep the pool and queue intact; a lower ceiling takes effect as holders finish. */
  resize(provider: string, limit: number) {
    if (!provider || !Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid provider capacity");
    const pool = this.pools.get(provider);
    if (!pool) {
      this.pools.set(provider, { limit, sessions: new Set() });
      return;
    }
    pool.limit = limit;
    this.drain(pool);
  }
  session(identity: SessionIdentity) {
    if (this.stopped) throw cancelled();
    // @relation(RF-SW-FLOOR-010, scope=line, role=Implementation)
    const pool = this.pools.get(identity.provider);
    if (!pool || !priorities.includes(identity.priority)) throw new Error("Unknown provider or priority");
    if ([...pool.sessions].some(s => s.identity.requestId === identity.requestId && s.identity.agentId === identity.agentId)) {
      throw new Error("Duplicate scheduled agent instance");
    }
    const slot = new ExecutionSlot(this, pool, { ...identity });
    pool.sessions.add(slot);
    return slot;
  }
  event(slot: ExecutionSlot) {
    this.observe({ ...slot.identity, phase: slot.closed ? "finished" : slot.held ? "executing" : "ready" });
  }
  order() { return ++this.sequence; }
  get halted() { return this.stopped; }
  stop() {
    this.stopped = true;
    for (const pool of this.pools.values()) for (const slot of pool.sessions) slot.cancelWait();
  }
  snapshot() {
    return [...this.pools].map(([provider, pool]) => ({ provider,
      allowedSimultaneousSessions: pool.limit,
      occupiedSlots: [...pool.sessions].filter(s => s.held).length,
      waiting: [...pool.sessions].filter(s => s.waiter).length,
    }));
  }
  drain(pool: Pool) {
    if (this.stopped) return;
    // @relation(RF-SW-FLOOR-010, scope=range_start, role=Implementation)
    let seats = pool.limit ? pool.limit - [...pool.sessions].filter(s => s.held).length : Infinity;
    if (seats <= 0) return;
    // @relation(RF-SW-FLOOR-010, scope=range_end)
    // @relation(RF-SW-FLOOR-009, scope=range_start, role=Implementation)
    const pending = [...pool.sessions].filter(s => s.waiter).sort((a, b) =>
      priorityRank(a.identity.priority) - priorityRank(b.identity.priority) || a.waiter!.order - b.waiter!.order);
    // @relation(RF-SW-FLOOR-009, scope=range_end)
    // @relation(RF-SW-FLOOR-010, scope=range_start, role=Implementation)
    for (const slot of pending) {
      if (seats-- <= 0) break;
      slot.grant();
    }
    // @relation(RF-SW-FLOOR-010, scope=range_end)
  }
}

export class ExecutionSlot {
  held = false;
  closed = false;
  waiter?: Waiter;
  private readonly scheduler: ProviderScheduler;
  private readonly pool: Pool;
  readonly identity: SessionIdentity;
  constructor(scheduler: ProviderScheduler, pool: Pool, identity: SessionIdentity) {
    this.scheduler = scheduler; this.pool = pool; this.identity = identity;
  }
  async acquire(signal?: AbortSignal) {
    if (signal?.aborted || this.scheduler.halted || this.closed) throw cancelled();
    if (this.held) return;
    if (this.waiter) throw new Error("Concurrent scheduling on one agent");
    await new Promise<void>((resolve, reject) => {
      const abort = () => this.cancelWait();
      // @relation(RF-SW-FLOOR-009, scope=line, role=Implementation)
      this.waiter = { order: this.scheduler.order(), resolve, reject,
        cleanup: () => signal?.removeEventListener("abort", abort) };
      signal?.addEventListener("abort", abort, { once: true });
      this.scheduler.event(this);
      this.scheduler.drain(this.pool);
    });
    if (signal?.aborted || this.scheduler.halted || this.closed) {
      this.release(); throw cancelled();
    }
  }
  grant() {
    const waiter = this.waiter!; this.waiter = undefined; waiter.cleanup();
    this.held = true;
    this.scheduler.event(this);
    waiter.resolve();
  }
  release() {
    if (!this.held) return;
    this.held = false;
    this.scheduler.event(this);
    this.scheduler.drain(this.pool);
  }
  cancelWait() {
    const waiter = this.waiter;
    if (!waiter) return;
    this.waiter = undefined; waiter.cleanup(); waiter.reject(cancelled());
  }
  close() {
    if (this.closed) return;
    this.closed = true; this.cancelWait();
    this.held = false; this.pool.sessions.delete(this);
    this.scheduler.event(this);
    this.scheduler.drain(this.pool);
  }
}
