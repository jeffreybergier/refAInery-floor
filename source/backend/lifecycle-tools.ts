// Legacy schema-v3 prompt slots are parsed for compatibility only. They never
// execute tools or supply messages to Pi. New definitions should omit them.
export const lifecycleNames = ["firstReply", "finalAnswer", "spawnFinished"] as const;
interface LifecycleMessage { text: string; tools: string[] }
export type LifecyclePrompts = Record<typeof lifecycleNames[number], LifecycleMessage>;
export const emptyPrompts = (): LifecyclePrompts => ({
  firstReply: { text: "", tools: [] }, finalAnswer: { text: "", tools: [] }, spawnFinished: { text: "", tools: [] },
});
export function validateLifecycleTools(prompts: LifecyclePrompts, source: string) {
  for (const name of lifecycleNames) for (const [index, tool] of prompts[name].tools.entries()) {
    const path = `${source}: prompts.${name}.tools[${index}]`;
    if (["spawn_agent", "update_goal"].includes(tool)) throw new Error(`${path}: ${JSON.stringify(tool)} does not accept {}`);
    if (!["get_goal", "list_agents"].includes(tool)) throw new Error(`${path}: no injectable tool named ${JSON.stringify(tool)}`);
  }
}

export const childReturnedEvent = "agent_returned";
export interface LifecycleInput {
  event: "firstPrompt" | "restart" | "continue" | "responseLimit" | "agent_returned" | "reply";
  message: LifecycleMessage;
  data?: unknown;
  replyOperationId?: string;
  harness?: boolean;
}
