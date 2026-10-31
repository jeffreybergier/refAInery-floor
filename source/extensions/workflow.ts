import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Type as SchemaType, TSchema } from "@earendil-works/pi-ai";

// AGENT INSTRUCTION: Workflow tool names and descriptions are user-authored.
// Ask the user for explicit permission before changing either, including wording
// cleanups, renames, or prompt "improvements". Do not change them without approval.

// ── Tool text: review model-facing descriptions here ─────────────
export const workflowText = {
  get_goal: "Read the original objective and current goal status. This does not change the goal.",
  context_get: "Read the latest successful model final-response text in this request, or null if none has been recorded. Reading does not clear it.",
  assignment_get: "Read your current task. This does not change the assignment.",
  agent_type_list: "List the agent types you are allowed to spawn, using the frozen configuration for this request.",
  update_goal: "Update the goal status. Use complete only when the original objective is achieved and all required work is verified. Use blocked when progress requires user input or an external change, not merely because work is difficult or unfinished. Use paused only at the user's explicit request. After updating, stop goal work and give the user a final summary of results, evidence, and anything incomplete.",
  spawn_agent: "Delegate a bounded TASK to a subagent. Execution is sequential: this call yields to the harness, which returns the worker's final response for your review. A handover is not proof of success.",
};

// ── Tool schemas and implementation ──────────────────────────────
export const workflowToolNames = ["get_goal", "context_get", "assignment_get", "agent_type_list", "update_goal", "spawn_agent"] as const;
type Action = typeof workflowToolNames[number];
type Host = (callId: string, name: Action, args: Record<string, unknown>) => Promise<unknown>;

/** Thin Pi-facing definitions. The backend binds caller identity and owns every
 * state transition. No filesystem access, dispatch, or credentials live here.
 */
export function createWorkflowExtension(
  Type: typeof SchemaType, availableTools: readonly string[], host: Host,
  allowedAgents: readonly string[] = [],
): (pi: ExtensionAPI) => void {
  const text = () => Type.String({ minLength: 1, maxLength: 65536 });
  const definitions = [
    ...(["get_goal", "context_get", "assignment_get", "agent_type_list"] as const).map(name => ({
      name, description: workflowText[name],
      parameters: Type.Object({}, { additionalProperties: false }),
    })),
    { name: "update_goal", description: workflowText.update_goal,
      parameters: Type.Object({ status: Type.Union([
        Type.Literal("complete"), Type.Literal("blocked"), Type.Literal("paused"),
      ]) }, { additionalProperties: false }) },
    { name: "spawn_agent", description: workflowText.spawn_agent,
      parameters: Type.Object({ agent: allowedAgents.length
        ? Type.Union(allowedAgents.map((id) => Type.Literal(id))) : Type.Never(),
        title: Type.String({ minLength: 1, maxLength: 128 }), task: text(),
      }, { additionalProperties: false }) },
  ] as const;
  return (pi) => {
    for (const tool of definitions) {
      if (!availableTools.includes(tool.name)) continue;
      pi.registerTool<TSchema>({ ...tool, label: tool.name, executionMode: "sequential",
        async execute(callId, args) {
          // Every schema above is a closed object; Pi validates it before execute.
          const saved = await host(callId, tool.name, args as Record<string, unknown>);
          return { content: [{ type: "text", text: typeof saved === "string" ? saved : JSON.stringify(saved) }],
            details: saved, terminate: tool.name === "spawn_agent" };
        },
      });
    }
  };
}

// Loading without an explicitly bound backend grants no workflow tools.
export default function disabled(_pi: ExtensionAPI): void {}
