import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { safeRead } from "./storage.ts";

const requiredToolNames = ["get_goal", "agent_type_list", "update_goal", "spawn_agent"] as const;
// @relation(RF-SW-FLOOR-013, scope=line, role=Implementation)
// The roster tool postdates guidance.json files already on disk, so its
// description is optional: an existing config loads unchanged instead of
// failing closed, and the tool simply carries no authored text.
const optionalToolNames = ["list_agents"] as const;
export const toolNames = [...requiredToolNames, ...optionalToolNames] as const;
const messageNames = ["terminalCallRequired", "goalSummaryRequired", "toolOnlyLoopPrompt", "childResultPrefix"] as const;

type Text<K extends string> = Record<K, string>;
type ToolName = (typeof toolNames)[number];
type RequiredToolName = (typeof requiredToolNames)[number];
export type ToolDescriptions =
  Text<RequiredToolName> & Partial<Text<Exclude<ToolName, RequiredToolName>>>;
export type AgentGuidance = Text<(typeof messageNames)[number]> & {
  toolDescriptions: ToolDescriptions;
};

const ajv = new Ajv2020({ strict: true });
const validate = ajv.compile<AgentGuidance>(JSON.parse(readFileSync(
  new URL("../../schemas/config/v3/guidance.schema.json", import.meta.url), "utf8")));

export async function loadAgentGuidance(root: string): Promise<AgentGuidance> {
  const file = "guidance.json";
  let value: unknown;
  try { value = JSON.parse(await safeRead(root, file)); }
  catch (error) { throw new Error(`${file}: ${error instanceof Error ? error.message : "cannot read guidance"}`); }
  if (!validate(value)) throw new Error(`${file}: ${ajv.errorsText(validate.errors)}`);
  return value;
}
