import { Ajv2020 } from "ajv/dist/2020.js";
import { Type } from "typebox";
import { createCodingTools, createReadOnlyTools } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createWorkflowExtension, workflowToolNames } from "../extensions/workflow.ts";
import { createSkillsExtension, type Skill } from "../extensions/skills.ts";

export const lifecycleNames = ["firstPrompt", "firstReply", "finalAnswer", "spawnFinished"] as const;
export type LifecycleName = typeof lifecycleNames[number];
export interface LifecycleMessage { text: string; tools: string[] }
export type LifecyclePrompts = Record<LifecycleName, LifecycleMessage>;
export const emptyPrompts = (): LifecyclePrompts => Object.fromEntries(
  lifecycleNames.map(name => [name, { text: "", tools: [] }])) as unknown as LifecyclePrompts;
export const hasMessage = (message: LifecycleMessage) => !!message.text.trim() || message.tools.length > 0;

/** Executable implementations, not an automatic-execution allowlist. Native
 * tools are used directly. Provider-native web capabilities have no local executor.
 */
export function lifecycleTools(cwd: string, host: Parameters<typeof createWorkflowExtension>[2],
  skills: readonly Skill[] = [], allowedSkills: readonly string[] = [],
  factories = { workflow: createWorkflowExtension, skills: createSkillsExtension }) {
  const tools = new Map<string, {
    name: string; parameters: object;
    execute: (id: string, args: any, signal?: AbortSignal) => Promise<any>;
  }>();
  for (const tool of [...createCodingTools(cwd), ...createReadOnlyTools(cwd)]) tools.set(tool.name, tool);
  // Our extension executors do not use UI or session context. Capture the same
  // definitions registered with Pi, rather than duplicating schemas/operations.
  const capture = { registerTool: (tool: any) => tools.set(tool.name, tool) } as unknown as ExtensionAPI;
  // This registry is never exposed to the model and needs no descriptions.
  factories.workflow(Type, workflowToolNames, host, [], {})(capture);
  factories.skills(Type, skills, allowedSkills, {})(capture);
  return tools;
}

/** Validate real schemas, not a hand-maintained list of argument-free tools. */
export function validateLifecycleTools(prompts: LifecyclePrompts, source: string) {
  const tools = lifecycleTools("/", async () => undefined);
  const ajv = new Ajv2020({ strict: false });
  for (const name of lifecycleNames) for (const [index, toolName] of prompts[name].tools.entries()) {
    const path = `${source}: prompts.${name}.tools[${index}]`;
    const tool = tools.get(toolName);
    if (!tool) throw new Error(`${path}: no executable tool named ${JSON.stringify(toolName)}`);
    if (!ajv.compile(tool.parameters)({})) {
      throw new Error(`${path}: ${JSON.stringify(toolName)} does not accept {}`);
    }
  }
}
