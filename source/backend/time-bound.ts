// @relation(RF-SW-FLOOR-177, RF-SW-FLOOR-178, scope=range_start, role=Implementation)
/** Per-goal wall-clock budget selected at intake (RF-SW-FLOOR-177, RF-SW-FLOOR-178). */
export const timeBounds = ["2h", "4h", "8h", "unbound"] as const;
export type TimeBound = typeof timeBounds[number];
export const defaultTimeBound: TimeBound = "8h";
const boundMilliseconds: Record<Exclude<TimeBound, "unbound">, number> = {
  "2h": 2 * 60 * 60_000, "4h": 4 * 60 * 60_000, "8h": 8 * 60 * 60_000,
};
/** The wall-clock budget in milliseconds, or null when the goal is unbound. */
export const timeBoundMs = (bound: TimeBound): number | null =>
  bound === "unbound" ? null : boundMilliseconds[bound];

/** Persisted run budget: only phases holding a provider seat advance the clock,
 * so queue and seat waits never consume it (consistent with RF-SYS-009). */
export interface RunBudget { limitMs: number; accumulatedMs: number; activeSince: string | null }
export const budgetElapsedMs = (budget: RunBudget, now = Date.now()) =>
  budget.accumulatedMs + (budget.activeSince ? Math.max(0, now - Date.parse(budget.activeSince)) : 0);
// @relation(RF-SW-FLOOR-177, RF-SW-FLOOR-178, scope=range_end)
