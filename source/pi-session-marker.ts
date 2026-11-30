export const managedEntryType = "refainery.session";

export interface ManagedSession {
  v: 1;
  sessionId: string;
  runId: string;
  agentId: string;
}
