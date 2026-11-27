import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { safeRead } from "./storage.ts";

const toolNames = ["get_goal", "agent_type_list", "update_goal", "spawn_agent", "skill_list", "skill_read"] as const;
const messageNames = ["terminalCallRequired", "goalSummaryRequired", "toolOnlyLoopPrompt", "childResultPrefix"] as const;
const legacyNames = ["instructions", "contextHandback", "rootContinuation", "emptyResult", "handbackRequired",
  "rootInstructions", "childInstructions", "delegationInstructions", "allowedAgentsPrefix", "contextPrefix",
  "resumePrompt", "unavailableToolDescription"] as const;

type Text<K extends string> = Record<K, string>;
export type LegacyGuidance = Text<(typeof legacyNames)[number]>;
export type ToolDescriptions = Text<(typeof toolNames)[number]>;
export type AgentGuidance = Text<(typeof messageNames)[number]> & {
  toolDescriptions: ToolDescriptions;
  legacy?: LegacyGuidance;
};

const ajv = new Ajv2020({ strict: true });
const validate = ajv.compile<AgentGuidance>(JSON.parse(readFileSync(
  new URL("../../schemas/config/v3/guidance.schema.json", import.meta.url), "utf8")));

export async function loadAgentGuidance(root: string, legacy: boolean): Promise<AgentGuidance> {
  const file = "guidance.json";
  let value: unknown;
  try { value = JSON.parse(await safeRead(root, file)); }
  catch (error) { throw new Error(`${file}: ${error instanceof Error ? error.message : "cannot read guidance"}`); }
  if (!validate(value)) throw new Error(`${file}: ${ajv.errorsText(validate.errors)}`);
  if (legacy && !value.legacy) throw new Error(`${file}: legacy guidance is required for v2 catalogs`);
  return value;
}
