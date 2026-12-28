import type { ToolRegistry } from "./pi-api.ts";
import type { Type as SchemaType, TSchema } from "typebox";

// Workflow names and descriptions are user-authored. Ask before revising them.
export const workflowToolNames = ["get_goal", "list_agents", "wait_agent", "update_goal", "spawn_agent"] as const;
type Action = typeof workflowToolNames[number];
type Host = (callId: string, name: Action, args: Record<string, unknown>) => Promise<unknown>;

export function createWorkflowExtension(
  Type: typeof SchemaType, availableTools: readonly string[], host: Host,
  allowedAgents: readonly string[], descriptions: Partial<Record<Action, string>>,
  roles: Record<string, string> = {},
): (pi: ToolRegistry) => void {
  const catalog = allowedAgents.map(id => `- ${id}: ${roles[id] ?? id}`).join("\n");
  const empty = Type.Object({}, { additionalProperties: false });
  const parameters = {
    get_goal: empty,
    list_agents: empty,
    wait_agent: empty,
    update_goal: Type.Object({ status: Type.Union([
      Type.Literal("complete"), Type.Literal("failed"), Type.Literal("blocked"),
    ]) }, { additionalProperties: false }),
    spawn_agent: Type.Object({
      agent_type: allowedAgents.length ? Type.Union(allowedAgents.map(id => Type.Literal(id)), {
        description: `Available agent types:\n${catalog}`,
      }) : Type.Never(),
      task_name: Type.String({ minLength: 1, maxLength: 128, description: "Short name for this assignment." }),
      message: Type.String({ minLength: 1, maxLength: 65536, description: "Self-contained task. The agent does not inherit your conversation." }),
    }, { additionalProperties: false }),
  };
  return pi => {
    for (const name of workflowToolNames) {
      if (!availableTools.includes(name)) continue;
      pi.registerTool<TSchema>({ name, label: name, description: descriptions[name] ?? "",
        parameters: parameters[name], executionMode: "sequential",
        async execute(callId, args) {
          const saved = await host(callId, name, args as Record<string, unknown>);
          return { content: [{ type: "text", text: JSON.stringify(saved) }], details: saved, terminate: name === "spawn_agent" || name === "wait_agent" };
        },
      });
    }
  };
}
