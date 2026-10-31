import { readFile, lstat, realpath, readdir } from "node:fs/promises";
import { join } from "node:path";
import { orchestrator, orchestratorText, instructionsPrompt as orchestratorInstructionsPrompt } from "../agents/orchestrator.ts";
import { subagent, subagentText, instructionsPrompt } from "../agents/subagent.ts";
import { instructions, workflowMessages, systemPrompt, resolveAgentText, type PersonalityPrompts } from "../agents/shared.ts";
import { createHash } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import { safeRead } from "./storage.ts";
import { loadSkills } from "./skills.ts";

export interface Personality {
  schemaVersion: 1; id: string; name: string; role: "orchestrator" | "subagent";
  instructions: string; availableTools: string[]; allowedSkills?: string[];
  personalityPrompts?: PersonalityPrompts;
  resolvedPrompts?: Record<string, string>;
}
export const SDK_VERSION = "1.4.0";
export const CATALOG_VERSION = "refainery-tools-v11";
interface PersonalityOverlay {
  schemaVersion: 1; id: string; name: string; role: Personality["role"];
  prompts?: PersonalityPrompts; availableTools?: string[]; allowedSkills?: string[];
}
export async function loadConfiguration(root: string) {
  const schema = JSON.parse(await readFile(new URL("../../schemas/config/v1/agent.schema.json", import.meta.url), "utf8"));
  const ajv = new Ajv2020({ strict: true });
  const validate = ajv.compile<PersonalityOverlay>(schema);
  const selectionSchema = JSON.parse(await readFile(new URL("../../schemas/config/v1/subagents.schema.json", import.meta.url), "utf8"));
  const validateSelection = ajv.compile<{ schemaVersion: 1; allowed: string[] }>(selectionSchema);
  await realpath(root); // A missing configuration root is not an absent overlay.
  const skills = await loadSkills(root);
  const runtimeSchema = JSON.parse(await readFile(new URL("../../schemas/config/v1/runtime.schema.json", import.meta.url), "utf8"));
  const validateRuntime = ajv.compile<{ schemaVersion: 1; maxInferenceCalls: number; promptTimeoutMs?: number }>(runtimeSchema);
  let runtime = { schemaVersion: 1 as const, maxInferenceCalls: 0, promptTimeoutMs: 0 };
  let hasRuntime = true;
  try { await lstat(join(root, "runtime.json")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    hasRuntime = false;
  }
  if (hasRuntime) {
    const data: unknown = JSON.parse(await safeRead(root, "runtime.json"));
    if (!validateRuntime(data)) throw new Error(`Invalid runtime configuration: ${JSON.stringify(validateRuntime.errors)}`);
    runtime = { ...data, promptTimeoutMs: data.promptTimeoutMs ?? 0 };
  }
  // lstat distinguishes an absent manifest from a broken or escaping symlink.
  let explicitSelection = true;
  try { await lstat(join(root, "subagents.json")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    explicitSelection = false;
  }
  let subagentIds = ["worker"];
  if (explicitSelection) {
    const selection: unknown = JSON.parse(await safeRead(root, "subagents.json"));
    if (!validateSelection(selection)) throw new Error(`Invalid subagent selection: ${JSON.stringify(validateSelection.errors)}`);
    subagentIds = selection.allowed;
  }
  let hasAgents = true;
  try { await lstat(join(root, "agents")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    hasAgents = false;
  }
  // A dangling link or unreadable directory is an error, not missing config.
  const agentFiles = hasAgents ? await readdir(join(root, "agents")) : [];
  const agentTemplates = structuredClone({ shared: { instructions, ...workflowMessages }, orchestrator: orchestratorText, subagent: subagentText });
  const agentText = structuredClone(agentTemplates);
  agentText.subagent = resolveAgentText(agentTemplates.subagent);
  const personalities: Personality[] = [];
  const bases = [orchestrator, ...subagentIds.map((id) => ({ ...subagent, id }))];
  for (const base of bases) {
    let overlay: PersonalityOverlay | undefined;
    if (explicitSelection && base.role === "subagent" && !agentFiles.includes(`${base.id}.json`)) {
      throw new Error(`Missing selected subagent: ${base.id}`);
    }
    if (agentFiles.includes(`${base.id}.json`)) {
      const data: unknown = JSON.parse(await safeRead(root, `agents/${base.id}.json`));
      if (!validate(data)) {
        throw new Error(`Invalid personality ${base.id}: ${JSON.stringify(validate.errors)}`);
      }
      if (data.id !== base.id || data.role !== base.role) throw new Error(`Invalid personality ${base.id}: ID/role mismatch`);
      overlay = data;
    }
    // Legacy explicit allowlists remain bounded by harness-owned role policy.
    const skillTools = ["skill_list", "skill_read"];
    const availableTools = [...new Set([...(overlay?.availableTools ?? base.availableTools), ...skillTools])];
    const unauthorized = availableTools.find(tool => ![...base.allowedTools, ...skillTools].includes(tool));
    if (unauthorized) throw new Error(`Unauthorized tool for personality ${base.id}: ${unauthorized}`);
    if (base.requiredTools.some((tool) => !availableTools.includes(tool))) throw new Error("Missing workflow tool");
    const allowedSkills = overlay?.allowedSkills ?? [];
    for (const filename of allowedSkills) {
      if (!skills.some(skill => skill.filename === filename)) {
        throw new Error(`Personality ${base.id} allows missing skill: ${filename}`);
      }
    }
    const resolvedPrompts = base.role === "orchestrator"
      ? resolveAgentText(agentTemplates.orchestrator, overlay?.prompts, base.id)
      : resolveAgentText(agentTemplates.subagent, overlay?.prompts, base.id);
    if (base.role === "orchestrator") {
      agentText.orchestrator = resolvedPrompts as typeof orchestratorText;
    } else if (!explicitSelection) {
      // Retain the legacy role-wide snapshot for old config consumers.
      agentText.subagent = resolvedPrompts as typeof subagentText;
    }
    const instructions = base.role === "orchestrator"
      ? orchestratorInstructionsPrompt(resolvedPrompts.instructions, subagentIds)
      : instructionsPrompt(resolvedPrompts.instructions, agentTemplates.subagent.handover);
    personalities.push({ schemaVersion: 1, id: base.id, role: base.role,
      name: overlay?.name ?? base.name, availableTools, allowedSkills,
      instructions: systemPrompt(instructions), resolvedPrompts,
      ...(overlay?.prompts ? { personalityPrompts: structuredClone(overlay.prompts) } : {}),
    });
  }
  const extensions = [];
  for (const name of ["workflow", "web-search", "skills"]) {
    const code = await readFile(new URL(`../extensions/${name}.ts`, import.meta.url), "utf8");
    extensions.push({ name, code, sha256: createHash("sha256").update(code).digest("hex") });
  }
  return { runtime, personalities, subagentIds, agentTemplates, agentText, extensions, skills, sdkVersion: SDK_VERSION, toolCatalogVersion: CATALOG_VERSION };
}
export type Configuration = Awaited<ReturnType<typeof loadConfiguration>>;
