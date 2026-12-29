// @relation(RF-SW-FLOOR-177, RF-SW-FLOOR-178, scope=range_start, role=Implementation)
/** Per-goal wall-clock budget selected at intake (RF-SW-FLOOR-177, RF-SW-FLOOR-178). */
export const timeBounds = ["2h", "4h", "8h", "unbound"] as const;
export type TimeBound = typeof timeBounds[number];
export const defaultTimeBound: TimeBound = "unbound";
const boundMilliseconds: Record<Exclude<TimeBound, "unbound">, number> = {
  "2h": 2 * 60 * 60_000, "4h": 4 * 60 * 60_000, "8h": 8 * 60 * 60_000,
};
/** The wall-clock budget in milliseconds, or null when the goal is unbound. */
export const timeBoundMs = (bound: TimeBound): number | null =>
  bound === "unbound" ? null : boundMilliseconds[bound];

/** Persisted run budget: only phases holding a provider seat advance the clock,
 * so queue and seat waits never consume it (consistent with RF-SYS-009). */
export interface RunBudget {
  limitMs: number; accumulatedMs: number; activeSince: string | null;
  /** Most recent durable observation of the open seat interval (for crash recovery). */
  observedAt?: number;
  /** Limit crossed as the last seat closed, before Wrap up was reconciled. */
  crossedAt?: number;
  expiredAt?: number; cancelAt?: number; cancelledAt?: number;
}
const minute = 60_000;
export const budgetCheckIntervalMs = 5_000;
export const budgetWarningMs = 30 * minute;
export const budgetGraceMs = 15 * minute;

/** Label a window by the minutes remaining at its start. A late decision gets
 * the actual countdown, not the label or a backlog of missed reminders. */
export function budgetNoticeMinute(remainingMs: number) {
  const interval = remainingMs > 60 * minute ? 30 : remainingMs > budgetWarningMs ? 15 : 10;
  return Math.ceil(remainingMs / (interval * minute)) * interval;
}

export const budgetElapsedMs = (budget: RunBudget, now = Date.now()) =>
  budget.accumulatedMs + (budget.activeSince ? Math.max(0, now - Date.parse(budget.activeSince)) : 0);

/** Work out when the open seat interval reached the limit, not when a poll noticed. */
export function expireBudget(budget: RunBudget, at: number) {
  if (budget.expiredAt !== undefined || budgetElapsedMs(budget, at) < budget.limitMs) return false;
  budget.expiredAt = budget.activeSince && budget.accumulatedMs < budget.limitMs
    ? Date.parse(budget.activeSince) + budget.limitMs - budget.accumulatedMs : budget.crossedAt ?? at;
  budget.cancelAt = budget.expiredAt + budgetGraceMs;
  budget.accumulatedMs = budget.limitMs;
  budget.activeSince = null;
  delete budget.observedAt;
  delete budget.crossedAt;
  return true;
}
// @relation(RF-SW-FLOOR-177, RF-SW-FLOOR-178, scope=range_end)
