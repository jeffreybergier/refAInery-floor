import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import { safeRead } from "./storage.ts";
import { loadSkills } from "./skills.ts";
import { systemPrompt } from "../agents/shared.ts";
import { emptyPrompts, lifecycleNames, validateLifecycleTools, type LifecyclePrompts } from "./lifecycle-tools.ts";

interface AgentFields {
  id: string; name: string; instructions: string; model?: string;
  availableTools: string[]; allowedAgents: string[]; allowedSkills: string[];
}
export interface LegacyAgentDefinition extends AgentFields {
  schemaVersion: 2;
  prompts: { firstPrompt: string; firstReply: string; finalAnswer: string; childReview: string };
}
export interface InheritedAgentDefinition extends AgentFields {
  schemaVersion: 3;
  prompts: LifecyclePrompts;
  sources: { reference: string; sha256: string }[];
}
export type AgentDefinition = LegacyAgentDefinition | InheritedAgentDefinition;
export const agentTools = ["get_goal", "update_goal", "spawn_agent",
  "read", "write", "edit", "bash", "skill_list", "skill_read", "web_search", "web_fetch"];
export interface AgentConfiguration {
  schemaVersion: 2 | 3; rootAgent: string; agents: AgentDefinition[];
  runtime: { schemaVersion: 1; maxInferenceCalls: number; promptTimeoutMs: number };
  skills: Awaited<ReturnType<typeof loadSkills>>;
  extensions: { name: string; code: string; sha256: string }[];
  sdkVersion: string; toolCatalogVersion: string;
}
export class AgentConfigurationError extends Error {}
export async function hasAgentCatalog(root: string) {
  try { await lstat(join(root, "agents.json")); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** Resolve a single explicit parent. Strings/arrays replace; prompt members merge.
 * Resolved sources are frozen as provenance, never used by historical readers.
 */
function inheritedResolver(root: string, validate: ReturnType<Ajv2020["compile"]>) {
  const builtin = fileURLToPath(new URL("../../config/agents/", import.meta.url));
  const cache = new Map<string, InheritedAgentDefinition>();
  const visiting = new Set<string>();
  const resolve = async (reference: string): Promise<InheritedAgentDefinition> => {
    if (!/^(builtin|config):[A-Za-z0-9][A-Za-z0-9_-]*$/.test(reference)) throw new Error(`Invalid parent ${reference}`);
    if (visiting.has(reference)) throw new Error(`Inheritance cycle: ${[...visiting, reference].join(" -> ")}`);
    if (cache.has(reference)) return structuredClone(cache.get(reference)!);
    visiting.add(reference);
    const [namespace, id] = reference.split(":");
    const path = namespace === "builtin" ? `${id}.json` : `agents/${id}.json`;
    const directory = namespace === "builtin" ? builtin : root;
    let text: string;
    try { text = await safeRead(directory, path); }
    catch { throw new Error(`${reference}: missing or unreadable ${join(directory, path)}`); }
    let value: any;
    try { value = JSON.parse(text); } catch { throw new Error(`${reference}: invalid JSON`); }
    if (!validate(value) || value.id !== id) throw new Error(`${reference}: Invalid agent: ${JSON.stringify(validate.errors)}`);
    if (reference !== "builtin:agent" && !value.extends) {
      throw new Error(`${reference}: extends is required (use builtin:agent for empty guidance)`);
    }
    // Identity never inherits. Abstract parents may omit a display name.
    const base = value.extends ? await resolve(value.extends) : {
      instructions: "", availableTools: [], allowedAgents: [], allowedSkills: [],
      prompts: emptyPrompts(), sources: [],
    };
    const prompts = structuredClone(base.prompts);
    for (const name of lifecycleNames) prompts[name] = { ...prompts[name], ...value.prompts?.[name] };
    const result: InheritedAgentDefinition = {
      ...base, ...value, schemaVersion: 3, id: value.id, name: value.name ?? "",
      prompts, sources: [...base.sources, { reference, sha256: hash(text) }],
    };
    delete (result as any).extends;
    visiting.delete(reference); cache.set(reference, result);
    return structuredClone(result);
  };
  return resolve;
}

export async function loadAgentConfiguration(root: string): Promise<AgentConfiguration> {
  try { return await load(root); }
  catch (error) {
    throw new AgentConfigurationError(`Configuration error (${root}): ${error instanceof Error ? error.message : "Invalid configuration"}`);
  }
}
async function load(root: string): Promise<AgentConfiguration> {
  const ajv = new Ajv2020({ strict: true });
  const manifest = JSON.parse(await safeRead(root, "agents.json"));
  const version = manifest.schemaVersion === 3 ? 3 : 2;
  const compile = async (name: string) => ajv.compile<any>(JSON.parse(await readFile(
    new URL(`../../schemas/config/v${version}/${name}.schema.json`, import.meta.url), "utf8")));
  const validateCatalog = await compile("catalog");
  if (!validateCatalog(manifest)) throw new Error(`Invalid agent catalog: ${ajv.errorsText(validateCatalog.errors)}`);
  const validateAgent = await compile("agent");
  const resolve = inheritedResolver(root, validateAgent);
  const skills = await loadSkills(root);
  const agents: AgentDefinition[] = [];
  for (const id of manifest.agents) {
    let agent: AgentDefinition;
    if (version === 3) {
      agent = await resolve(`config:${id}`);
      if (!agent.name.trim()) throw new Error(`agents/${id}.json: concrete agent requires its own name`);
      validateLifecycleTools(agent.prompts, `agents/${id}.json`);
    } else {
      const value = JSON.parse(await safeRead(root, `agents/${id}.json`));
      if (!validateAgent(value) || value.id !== id) throw new Error(`Invalid agent: ${id}`);
      agent = { ...value, availableTools: [...new Set([...value.availableTools, "skill_list", "skill_read"])],
        allowedAgents: value.allowedAgents ?? [], allowedSkills: value.allowedSkills ?? [],
        instructions: systemPrompt(value.instructions),
        prompts: { firstPrompt: "", firstReply: "", finalAnswer: "", childReview: "", ...value.prompts } };
    }
    if (agent.availableTools.some(tool => !agentTools.includes(tool)) ||
        agent.allowedAgents.some(child => !manifest.agents.includes(child)) ||
        (agent.availableTools.includes("spawn_agent") !== (agent.allowedAgents.length > 0))) {
      throw new Error(`Invalid tools or delegation for agent: ${id}`);
    }
    if (agent.allowedSkills.some(file => !skills.some(skill => skill.filename === file))) {
      throw new Error(`Agent ${id} allows missing skill`);
    }
    agents.push(agent);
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
    extensions.push({ name, code, sha256: hash(code) });
  }
  return { schemaVersion: version, rootAgent: manifest.rootAgent, agents, runtime, skills,
    extensions, sdkVersion: "1.4.0", toolCatalogVersion: version === 3 ? "refainery-tools-v12" : "refainery-tools-v11" };
}
