import type { AgentDefinition } from "./agent-config.ts";
import type { LegacyGuidance } from "./agent-guidance.ts";

/** Position protocol for v2 JSON catalogs; v3 defines its own guidance. */
export function instanceInstructions(definition: AgentDefinition, root: boolean, guidance: LegacyGuidance) {
  return [definition.instructions, root ? guidance.rootInstructions : guidance.childInstructions,
    guidance.delegationInstructions, `${guidance.allowedAgentsPrefix}${JSON.stringify(definition.allowedAgents)}.`,
  ].join("\n\n");
}
export function agentMessage(message: string, context: unknown, guidance: LegacyGuidance) {
  return [message, guidance.contextPrefix, JSON.stringify(context, null, 2)].filter(Boolean).join("\n\n");
}

/** Replace only template markers, never markers inside the inserted path. */
export function resolveWorkspaceInstructions(text: string, workspace: string): string {
  return text.split("{{ CURRENT WORKING DIRECTORY }}").join(workspace);
}
