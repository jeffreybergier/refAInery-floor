import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Type as SchemaType, TSchema } from "@earendil-works/pi-ai";

// AGENT INSTRUCTION: Workflow tool names and descriptions are user-authored.
// Ask the user for explicit permission before changing either, including wording
// cleanups, renames, or prompt "improvements". Do not change them without approval.

// ── Tool text: review model-facing descriptions here ─────────────
export const workflowText = {
  get_goal: "Read your assigned goal, its status, the original user request, and submitted results from your direct children. Results are newest first; use childOffset and childLimit to page through them. This does not change any goal.",
  agent_type_list: "List the agent types you are allowed to spawn, using the frozen configuration for this request.",
  update_goal: "Submit the outcome of YOUR assigned goal and its complete, self-contained report. Use complete only when your assigned work is achieved and verified; blocked when you cannot proceed; paused only at the user's explicit request. The report must explain results, evidence, failures, and remaining work. Successful submission ends your assignment immediately: the harness delivers this exact report to your parent, or to the user if you own the root goal. Do not send a separate final answer. A child cannot finalize the entire request.",
  spawn_agent: "Delegate a bounded goal to a child agent, including its Definition of Done in task. Execution is sequential: this call yields to the harness and immediately records the child's identity. When the child submits through update_goal, you resume with its exact outcome and report attached. Review that evidence; a report is not proof of success.",
};

// ── Tool schemas and implementation ──────────────────────────────
export const workflowToolNames = ["get_goal", "agent_type_list", "update_goal", "spawn_agent"] as const;
type Action = typeof workflowToolNames[number];
type Host = (callId: string, name: Action, args: Record<string, unknown>) => Promise<unknown>;

/** Thin Pi-facing definitions. The backend binds caller identity and owns every
 * state transition. No filesystem access, dispatch, or credentials live here.
 */
export function createWorkflowExtension(
  Type: typeof SchemaType, availableTools: readonly string[], host: Host,
  allowedAgents: readonly string[] = [], scopedGoals = true,
): (pi: ExtensionAPI) => void {
  const text = () => Type.String({ minLength: 1, maxLength: 65536 });
  const definitions = [
    { name: "get_goal", description: scopedGoals ? workflowText.get_goal : "Read the original objective and current goal status.",
      parameters: Type.Object(scopedGoals ? {
        childOffset: Type.Optional(Type.Integer({ minimum: 0 })),
        childLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      } : {}, { additionalProperties: false }) },
    { name: "agent_type_list", description: workflowText.agent_type_list,
      parameters: Type.Object({}, { additionalProperties: false }) },
    { name: "update_goal", description: scopedGoals ? workflowText.update_goal
        : "Update the original goal status, then return your final customer-facing summary.",
      parameters: Type.Object({ status: Type.Union([
        Type.Literal("complete"), Type.Literal("blocked"), Type.Literal("paused"),
      ]), ...(scopedGoals ? { report: Type.String({ minLength: 1, pattern: "\\S" }) } : {}) }, { additionalProperties: false }) },
    { name: "spawn_agent", description: scopedGoals ? workflowText.spawn_agent
        : "Delegate a bounded task to a child. Execution yields until its final response is returned for review.",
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
            details: saved, terminate: tool.name === "spawn_agent" || (scopedGoals && tool.name === "update_goal") };
        },
      });
    }
  };
}

// Loading without an explicitly bound backend grants no workflow tools.
export default function disabled(_pi: ExtensionAPI): void {}
