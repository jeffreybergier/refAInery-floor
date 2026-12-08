import type { ToolRegistry } from "./pi-api.ts";
import type { Type as SchemaType, TSchema } from "typebox";

// AGENT INSTRUCTION: Workflow tool names and descriptions are user-authored.
// Descriptions live in the config repo's guidance.json. Ask the user for explicit
// permission before changing names or wording, including cleanups.

// ── Tool schemas and implementation ──────────────────────────────
export const workflowToolNames = ["get_goal", "agent_type_list", "list_agents", "update_goal", "spawn_agent"] as const;
type Action = typeof workflowToolNames[number];
type Host = (callId: string, name: Action, args: Record<string, unknown>) => Promise<unknown>;

/** Thin Pi-facing definitions. The backend binds caller identity and owns every
 * state transition. No filesystem access, dispatch, or credentials live here.
 */
export function createWorkflowExtension(
  Type: typeof SchemaType, availableTools: readonly string[], host: Host,
  allowedAgents: readonly string[], descriptions: Partial<Record<Action, string>>,
): (pi: ToolRegistry) => void {
  const text = () => Type.String({ minLength: 1, maxLength: 65536 });
  const definitions = [
    { name: "get_goal", description: descriptions.get_goal ?? "",
      parameters: Type.Object({
        childOffset: Type.Optional(Type.Integer({ minimum: 0 })),
        childLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }, { additionalProperties: false }) },
    { name: "agent_type_list", description: descriptions.agent_type_list ?? "",
      parameters: Type.Object({}, { additionalProperties: false }) },
    // Read-only and argument-free like agent_type_list, so a lifecycle prompt can
    // inject it without granting anything else.
    { name: "list_agents", description: descriptions.list_agents ?? "",
      parameters: Type.Object({}, { additionalProperties: false }) },
    { name: "update_goal", description: descriptions.update_goal ?? "",
      parameters: Type.Object({ status: Type.Union([
        Type.Literal("complete"), Type.Literal("failed"), Type.Literal("blocked"),
      ]), report: Type.String({ minLength: 1, pattern: "\\S" }) }, { additionalProperties: false }) },
    { name: "spawn_agent", description: descriptions.spawn_agent ?? "",
      parameters: Type.Object({ kind: allowedAgents.length
        ? Type.Union(allowedAgents.map((id) => Type.Literal(id))) : Type.Never(),
        title: Type.String({ minLength: 1, maxLength: 128 }), goal: text(),
        budgetMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 86_400_000 })),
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
            details: saved, terminate: tool.name === "spawn_agent" || tool.name === "update_goal" };
        },
      });
    }
  };
}
