import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Type as SchemaType, TSchema } from "typebox";

// AGENT INSTRUCTION: Workflow tool names and descriptions are user-authored.
// Ask the user for explicit permission before changing either, including wording
// cleanups, renames, or prompt "improvements". Do not change them without approval.

// ── Model-facing text: tool descriptions and harness prompts ─────
export const workflowText = {
  get_goal: "Retrieve your assigned goal. Use the update_goal tool after you have completed your goal.",
  agent_type_list: "List the agent types you are can spawn. You can spawn more than one instance of any given type of agent.",
  update_goal: "Submit the outcome of YOUR assigned goal and its complete, self-contained report. Use `complete` only when your assigned work is achieved and verified; `failed` when you are unable to complete your goal; `blocked` when it is possible to complete the goal but the user needs to assist you or change something. The report must explain results, evidence, failures, and remaining work. Successful submission ends your session and you may not continuing working after this tool is called.",
  spawn_agent: "Spawn an agent of the kind that best matches the goal you are assigning it. When the agent is finished, it will provide a repo of its work. Spawned subagents have not context outside of the goal your provide it. Ensure that you provide enough context so that the agent can complete the goal you request.",
  toolOnlyLoopPrompt: "It looks like you might be in a tool call loop. Are you sure you are making progress against your goal? Call the get_goal tool to refresh your memory on what you should be accomplishing.",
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
    { name: "get_goal", description: scopedGoals ? workflowText.get_goal : "ERROR",
      parameters: Type.Object(scopedGoals ? {
        childOffset: Type.Optional(Type.Integer({ minimum: 0 })),
        childLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      } : {}, { additionalProperties: false }) },
    { name: "agent_type_list", description: workflowText.agent_type_list,
      parameters: Type.Object({}, { additionalProperties: false }) },
    { name: "update_goal", description: scopedGoals ? workflowText.update_goal
        : "ERROR",
      parameters: Type.Object({ status: Type.Union([
        Type.Literal("complete"), Type.Literal("failed"), Type.Literal("blocked"),
      ]), ...(scopedGoals ? { report: Type.String({ minLength: 1, pattern: "\\S" }) } : {}) }, { additionalProperties: false }) },
    { name: "spawn_agent", description: scopedGoals ? workflowText.spawn_agent
        : "ERROR",
      parameters: Type.Object({ kind: allowedAgents.length
        ? Type.Union(allowedAgents.map((id) => Type.Literal(id))) : Type.Never(),
        title: Type.String({ minLength: 1, maxLength: 128 }), goal: text(),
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
