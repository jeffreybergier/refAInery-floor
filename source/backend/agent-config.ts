import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import { safeRead } from "./storage.ts";
import { loadSkills } from "./skills.ts";
import { systemPrompt } from "../agents/shared.ts";

export interface AgentDefinition {
  schemaVersion: 2; id: string; name: string; instructions: string;
  /** Operator-selected model ID; omission inherits the run's configured default. */
  model?: string;
  availableTools: string[]; allowedAgents: string[]; allowedSkills: string[];
  prompts: { firstPrompt: string; firstReply: string; finalAnswer: string; childReview: string };
}
export const agentTools = ["get_goal", "update_goal", "update_plan", "spawn_agent",
  "read", "write", "edit", "bash", "skill_list", "skill_read", "web_search", "web_fetch"];
export interface AgentConfiguration {
  schemaVersion: 2; rootAgent: string; agents: AgentDefinition[];
  runtime: { schemaVersion: 1; maxInferenceCalls: number; promptTimeoutMs: number };
  skills: Awaited<ReturnType<typeof loadSkills>>;
  extensions: { name: string; code: string; sha256: string }[];
  sdkVersion: string; toolCatalogVersion: string;
}
export async function hasAgentCatalog(root: string) {
  try { await lstat(join(root, "agents.json")); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
/** Explicit catalog: no reserved agent IDs, inferred roles, or implicit agents. */
export async function loadAgentConfiguration(root: string): Promise<AgentConfiguration> {
  const ajv = new Ajv2020({ strict: true });
  const compile = async <T>(name: string) => ajv.compile<T>(JSON.parse(await readFile(
    new URL(`../../schemas/config/v2/${name}.schema.json`, import.meta.url), "utf8")));
  const manifest = JSON.parse(await safeRead(root, "agents.json"));
  const validateCatalog = await compile<{ agents: string[]; rootAgent: string }>("catalog");
  if (!validateCatalog(manifest)) throw new Error("Invalid agent catalog");
  const validateAgent = await compile<Omit<AgentDefinition, "prompts" | "allowedAgents" | "allowedSkills"> & {
    prompts?: Partial<AgentDefinition["prompts"]>; allowedAgents?: string[]; allowedSkills?: string[];
  }>("agent");
  const skills = await loadSkills(root);
  const agents: AgentDefinition[] = [];
  for (const id of manifest.agents) {
    const value = JSON.parse(await safeRead(root, `agents/${id}.json`));
    if (!validateAgent(value) || value.id !== id) throw new Error(`Invalid agent: ${id}`);
    const availableTools = [...new Set([...value.availableTools, "skill_list", "skill_read"])];
    const allowedAgents = value.allowedAgents ?? [];
    if (availableTools.some(tool => !agentTools.includes(tool)) ||
        allowedAgents.some((child: string) => !manifest.agents.includes(child)) ||
        (availableTools.includes("spawn_agent") !== (allowedAgents.length > 0))) {
      throw new Error(`Invalid tools or delegation for agent: ${id}`);
    }
    const allowedSkills = value.allowedSkills ?? [];
    if (allowedSkills.some((file: string) => !skills.some(skill => skill.filename === file))) {
      throw new Error(`Agent ${id} allows missing skill`);
    }
    agents.push({ ...value, availableTools, allowedAgents, allowedSkills,
      instructions: systemPrompt(value.instructions),
      prompts: { firstPrompt: "", firstReply: "", finalAnswer: "", childReview: "", ...value.prompts } });
  }
  if (!agents.some(agent => agent.id === manifest.rootAgent && agent.availableTools.includes("update_goal"))) {
    throw new Error("Default root agent must exist and have update_goal");
  }
  let runtime = { schemaVersion: 1 as const, maxInferenceCalls: 0, promptTimeoutMs: 0 };
  let hasRuntime = true;
  try { await lstat(join(root, "runtime.json")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; hasRuntime = false; }
  if (hasRuntime) {
    const value = JSON.parse(await safeRead(root, "runtime.json"));
    const schema = JSON.parse(await readFile(new URL("../../schemas/config/v1/runtime.schema.json", import.meta.url), "utf8"));
    const validateRuntime = ajv.compile<AgentConfiguration["runtime"]>(schema);
    if (!validateRuntime(value)) throw new Error("Invalid runtime configuration");
    runtime = { ...value, promptTimeoutMs: value.promptTimeoutMs ?? 0 };
  }
  const extensions = [];
  for (const name of ["workflow", "web-search", "skills"]) {
    const code = await readFile(new URL(`../extensions/${name}.ts`, import.meta.url), "utf8");
    extensions.push({ name, code, sha256: createHash("sha256").update(code).digest("hex") });
  }
  return { schemaVersion: 2, rootAgent: manifest.rootAgent, agents, runtime, skills,
    extensions, sdkVersion: "1.4.0", toolCatalogVersion: "refainery-tools-v10" };
}
