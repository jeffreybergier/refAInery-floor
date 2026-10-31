import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Type as SchemaType, TSchema } from "@earendil-works/pi-ai";

// AGENT INSTRUCTION: Workflow tool names and descriptions are user-authored.
// Ask the user for explicit permission before changing either, including wording
// cleanups, renames, or prompt "improvements". Do not change them without approval.

// ── Tool text: review model-facing descriptions here ─────────────
export const workflowText = {
  get_goal: "Read the original objective and current goal status. This does not change the goal.",
  update_goal: "Update the goal status. Use complete only when the original objective is achieved and all required work is verified. Use blocked when progress requires user input or an external change, not merely because work is difficult or unfinished. Use paused only at the user's explicit request. After updating, stop goal work and give the user a final summary of results, evidence, and anything incomplete.",
  update_plan: "Update the plan with an optional explanation and a list of steps. Each step has status pending, in_progress, or completed. At most one step may be in_progress. Completing a plan does not complete the goal.",
  spawn_agent: "Delegate a bounded TASK to a subagent. Execution is sequential: this call yields to the harness, which returns the worker's final response for your review. A handover is not proof of success.",
};

// ── Tool schemas and implementation ──────────────────────────────
type Action = "get_goal" | "update_goal" | "update_plan" | "spawn_agent";
type Host = (callId: string, name: Action, args: Record<string, unknown>) => Promise<unknown>;

/** Thin Pi-facing definitions. The backend binds caller identity and owns every
 * state transition. No filesystem access, dispatch, or credentials live here.
 */
export function createWorkflowExtension(
  Type: typeof SchemaType, availableTools: readonly string[], host: Host,
  subagentIds: readonly string[] = ["worker"], agentCatalog = false,
): (pi: ExtensionAPI) => void {
  const text = () => Type.String({ minLength: 1, maxLength: 65536 });
  const definitions = [
    { name: "get_goal", description: workflowText.get_goal,
      parameters: Type.Object({}, { additionalProperties: false }) },
    { name: "update_goal", description: workflowText.update_goal,
      parameters: Type.Object({ status: Type.Union([
        Type.Literal("complete"), Type.Literal("blocked"), Type.Literal("paused"),
      ]) }, { additionalProperties: false }) },
    { name: "update_plan", description: workflowText.update_plan,
      parameters: Type.Object({ explanation: Type.Optional(text()), plan: Type.Array(Type.Object({
        step: text(), status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")]),
      }, { additionalProperties: false })) }, { additionalProperties: false }) },
    { name: "spawn_agent", description: workflowText.spawn_agent,
      parameters: Type.Object({ [agentCatalog ? "agent" : "personality"]: subagentIds.length
        ? Type.Union(subagentIds.map((id) => Type.Literal(id))) : Type.Never(),
        ...(agentCatalog
          ? { title: Type.String({ minLength: 1, maxLength: 128 }), task: text() }
          : { model: Type.Literal("default"), title: text(), assignment: text(), rationale: text() }),
      }, { additionalProperties: false }) },
  ] as const;
  return (pi) => {
    for (const tool of definitions) {
      if (!availableTools.includes(tool.name)) continue;
      pi.registerTool<TSchema>({ ...tool, label: tool.name, executionMode: "sequential",
        async execute(callId, args) {
          // Every schema above is a closed object; Pi validates it before execute.
          const saved = await host(callId, tool.name, args as Record<string, unknown>);
          return { content: [{ type: "text", text: JSON.stringify(saved) }],
            details: saved, terminate: tool.name === "spawn_agent" };
        },
      });
    }
  };
}

// Loading without an explicitly bound backend grants no workflow tools.
export default function disabled(_pi: ExtensionAPI): void {}
