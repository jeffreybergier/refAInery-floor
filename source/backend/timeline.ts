import type { AgentCheckpoint } from "./agent-workflow.ts";
import type { RecordPreview } from "./timeline-record.ts";

export interface TimelineAgent {
  id: string; definition: string; name: string; parentId: string | null;
  depth: number; ancestry: string[]; status: string; title: string;
  instructions: string; sessions: { sessionId: string; sessionPath: string }[];
}
export interface TimelineItem extends RecordPreview {
  id: string; agentId: string | null; sessionId: string | null;
  source: { sequence: number; entryId?: string; parentId?: string | null;
    path: string; line?: number; activeBranch?: boolean; annotation?: boolean };
}
export function timelineAgents(state: AgentCheckpoint): TimelineAgent[] {
  const agents: TimelineAgent[] = [];
  for (const agent of state.agents) {
    const definition = state.configuration.agents.find(item => item.id === agent.agent)!;
    const parent = agents.find(item => item.id === agent.parentId);
    agents.push({ id: agent.id, definition: agent.agent, name: definition.name,
      parentId: agent.parentId, depth: parent ? parent.depth + 1 : 0,
      ancestry: [...(parent?.ancestry ?? []), `${definition.name} · ${agent.id}`],
      status: agent.status, title: agent.title, instructions: definition.instructions,
      sessions: agent.sessions.map(session => ({ sessionId: session.sessionId, sessionPath: session.sessionPath })) });
  }
  return agents;
}
