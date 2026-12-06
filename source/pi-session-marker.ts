// @relation(RF-SW-FLOOR-124, scope=range_start, role=Implementation)
export const managedEntryType = "refainery.session";

export interface ManagedSession {
  v: 1;
  sessionId: string;
  runId: string;
  requestId?: string;
  agentId: string;
}
// @relation(RF-SW-FLOOR-124, scope=range_end, role=Implementation)
