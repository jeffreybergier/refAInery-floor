import { Ajv2020 } from "ajv/dist/2020.js";
import { Type } from "typebox";
import { createWorkflowExtension, workflowToolNames } from "../extensions/workflow.ts";
import type { ToolRegistry } from "../extensions/pi-api.ts";

export const lifecycleNames = ["firstReply", "finalAnswer", "spawnFinished"] as const;
export interface LifecycleMessage { text: string; tools: string[] }
export type LifecyclePrompts = Record<typeof lifecycleNames[number], LifecycleMessage>;
/** `agent_returned` is the per-child wake-up event. Its guidance still comes
 * from the configured `spawnFinished` slot, which stays the accepted name in
 * agent YAML so existing configurations and checkpoints keep loading. */
export const childReturnedEvent = "agent_returned";
export interface LifecycleInput { event: "firstPrompt" | "restart" | "continue" | "responseLimit" | "agent_returned" | "reply" | keyof LifecyclePrompts; message: LifecycleMessage; data?: unknown; replyOperationId?: string; harness?: boolean }
export const emptyPrompts = (): LifecyclePrompts => ({
  firstReply: { text: "", tools: [] }, finalAnswer: { text: "", tools: [] }, spawnFinished: { text: "", tools: [] },
});
export const hasMessage = (message: LifecycleMessage) => !!message.text.trim() || message.tools.length > 0;

/** Capture the workflow executors registered with Pi. Only workflow tools that
 * accept no arguments can be injected. */
export function lifecycleTools(host: Parameters<typeof createWorkflowExtension>[2]) {
  const tools = new Map<string, { parameters: object;
    execute: (id: string, args: Record<string, never>, signal?: AbortSignal) => Promise<{
      content: unknown; details?: unknown; isError?: boolean;
    }> }>();
  const capture: ToolRegistry = { registerTool: tool => tools.set(tool.name, { parameters: tool.parameters,
    execute: (id, args, signal) => tool.execute(id, args as Parameters<typeof tool.execute>[1], signal) }) };
  createWorkflowExtension(Type, workflowToolNames, host, [], {})(capture);
  return tools;
}

const ajv = new Ajv2020({ strict: false });
const injectable = new Map([...lifecycleTools(async () => undefined)].map(([name, tool]) =>
  [name, ajv.compile(tool.parameters)({})]));
export function validateLifecycleTools(prompts: LifecyclePrompts, source: string) {
  for (const name of lifecycleNames) for (const [index, toolName] of prompts[name].tools.entries()) {
    const path = `${source}: prompts.${name}.tools[${index}]`;
    if (!injectable.has(toolName)) throw new Error(`${path}: no injectable tool named ${JSON.stringify(toolName)}`);
    if (!injectable.get(toolName)) throw new Error(`${path}: ${JSON.stringify(toolName)} does not accept {}`);
  }
}
