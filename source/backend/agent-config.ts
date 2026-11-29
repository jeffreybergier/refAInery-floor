import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import { safeRead } from "./storage.ts";
import { loadSkills } from "./skills.ts";
import { parseAgentYAML } from "./agent-yaml.ts";
import { loadAgentGuidance, type AgentGuidance } from "./agent-guidance.ts";
import { emptyPrompts, lifecycleNames, validateLifecycleTools, type LifecyclePrompts } from "./lifecycle-tools.ts";

import type { HostTool } from "../extensions/host-tools.ts";
import type { ModelBinding } from "./providers.ts";

interface AgentFields {
  id: string; name: string; instructions: string; model?: string | ModelBinding;
  availableTools: string[]; allowedAgents: string[]; allowedSkills: string[];
}
export interface AgentDefinition extends AgentFields {
  schemaVersion: 3;
  prompts: LifecyclePrompts;
  sources: { reference: string; sha256: string }[];
}
export const agentTools = ["get_goal", "update_goal", "spawn_agent", "agent_type_list",
  "read", "write", "edit", "bash", "skill_list", "skill_read"];
export const retiredWebTools = ["web_search", "web_fetch"];
export interface AgentConfiguration {
  schemaVersion: 3; rootAgent: string; rootAgents?: string[]; agents: AgentDefinition[];
  runtime: { schemaVersion: 1; maxInferenceCalls: number; promptTimeoutMs: number };
  skills: Awaited<ReturnType<typeof loadSkills>>;
  guidance: AgentGuidance;
  hostTools?: Record<string, HostTool>;
  extensions: { name: string; code: string; sha256: string }[];
  sdkVersion: string; toolCatalogVersion: string;
}
const requiredRootTools = ["get_goal", "update_goal"];
const canStart = (agent: AgentDefinition) => requiredRootTools.every(tool => agent.availableTools.includes(tool));

export function selectableRootCatalog(configuration: AgentConfiguration) {
  const agents = (configuration.rootAgents
    ? configuration.rootAgents.map(id => configuration.agents.find(agent => agent.id === id)!)
    : configuration.agents.filter(canStart)).map(({ id, name }) => ({ id, name }));
  return { rootAgent: agents.some(agent => agent.id === configuration.rootAgent)
    ? configuration.rootAgent : agents[0]?.id ?? null, agents };
}

export class AgentConfigurationError extends Error {}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** Compose only authored fields, never recursively expand inserted parent text. */
function inheritText(value: string | undefined, parent: string, hasParent: boolean) {
  if (value === undefined) return parent;
  return value.replace(/\{\{\s*SUPER\s*\}\}/g, () => {
    if (!hasParent) throw new Error("{{ SUPER }} requires extends");
    return parent;
  });
}
function inheritList(value: string[] | undefined, parent: string[], hasParent: boolean, set = false) {
  const result = value === undefined ? [...parent] : value.flatMap(item => {
    if (!/^\{\{\s*SUPER\s*\}\}(?![\s\S])/.test(item)) return [item];
    if (!hasParent) throw new Error("{{ SUPER }} requires extends");
    return parent;
  });
  return set ? [...new Set(result)] : result;
}

/** Resolve a single explicit parent. Omission inherits, values replace, SUPER
 * composes. Resolved sources are frozen, never reloaded by historical readers.
 */
function inheritedResolver(root: string, validate: ReturnType<Ajv2020["compile"]>) {
  const builtin = fileURLToPath(new URL("../../config/agents/", import.meta.url));
  const cache = new Map<string, AgentDefinition>();
  const visiting = new Set<string>();
  const resolve = async (reference: string): Promise<AgentDefinition> => {
    if (!/^(builtin|config):[A-Za-z0-9][A-Za-z0-9_-]*$/.test(reference)) throw new Error(`Invalid parent ${reference}`);
    if (visiting.has(reference)) throw new Error(`Inheritance cycle: ${[...visiting, reference].join(" -> ")}`);
    if (cache.has(reference)) return structuredClone(cache.get(reference)!);
    visiting.add(reference);
    const [namespace, id] = reference.split(":");
    const path = namespace === "builtin" ? `${id}.yaml` : `agents/${id}.yaml`;
    const directory = namespace === "builtin" ? builtin : root;
    let text: string;
    try { text = await safeRead(directory, path); }
    catch { throw new Error(`${reference}: missing or unreadable ${join(directory, path)}`); }
    const value: any = parseAgentYAML(text, join(directory, path));
    if (!validate(value) || value.id !== id) throw new Error(`${reference}: Invalid agent: ${JSON.stringify(validate.errors)}`);
    if (reference !== "builtin:agent" && !value.extends) {
      throw new Error(`${reference}: extends is required (use builtin:agent for empty guidance)`);
    }
    // Identity never inherits. Abstract parents may omit a display name.
    const base = value.extends ? await resolve(value.extends) : {
      instructions: "", availableTools: [], allowedAgents: [], allowedSkills: [],
      prompts: emptyPrompts(), sources: [],
    };
    const hasParent = !!value.extends;
    const prompts = structuredClone(base.prompts);
    for (const name of lifecycleNames) {
      prompts[name] = {
        text: inheritText(value.prompts?.[name]?.text, base.prompts[name].text, hasParent),
        tools: inheritList(value.prompts?.[name]?.tools, base.prompts[name].tools, hasParent),
      };
    }
    const result: AgentDefinition = {
      ...base, ...value, schemaVersion: 3, id: value.id, name: value.name ?? "",
      instructions: inheritText(value.instructions, base.instructions, hasParent),
      availableTools: inheritList(value.availableTools, base.availableTools, hasParent, true),
      allowedAgents: inheritList(value.allowedAgents, base.allowedAgents, hasParent, true),
      allowedSkills: inheritList(value.allowedSkills, base.allowedSkills, hasParent, true),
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
  const compile = async (name: string) => ajv.compile<any>(JSON.parse(await readFile(
    new URL(`../../schemas/config/v3/${name}.schema.json`, import.meta.url), "utf8")));
  const validateCatalog = await compile("catalog");
  if (!validateCatalog(manifest)) throw new Error(`Invalid agent catalog: ${ajv.errorsText(validateCatalog.errors)}`);
  const validateAgent = await compile("agent");
  const resolve = inheritedResolver(root, validateAgent);
  const skills = await loadSkills(root);
  const guidance = await loadAgentGuidance(root);
  let hostTools: Record<string, HostTool> | undefined;
  const hasToolsFile = await lstat(join(root, "tools.json")).then(() => true, error => {
    if (error.code !== "ENOENT") throw error;
    return false;
  });
  if (hasToolsFile) {
    const validate = await compile("host-tools");
    const value = JSON.parse(await safeRead(root, "tools.json"));
    if (!validate(value) || Object.keys(value).some(name => agentTools.includes(name) || retiredWebTools.includes(name))) {
      throw new Error("Invalid tools.json: expected host tool descriptions with non-reserved names");
    }
    hostTools = value;
  }
  const agents: AgentDefinition[] = [];
  const delegationErrors: string[] = [];
  for (const id of manifest.agents) {
    const agent = await resolve(`config:${id}`);
    if (!agent.name.trim()) throw new Error(`agents/${id}.yaml: concrete agent requires its own name`);
    validateLifecycleTools(agent.prompts, `agents/${id}.yaml`);
    // Older catalogs still load after retirement; only the host pw tool can
    // browse in new runs. Keep old grants readable in frozen run histories.
    agent.availableTools = agent.availableTools.filter(tool => !retiredWebTools.includes(tool));
    const unknown = agent.availableTools.find(tool => !agentTools.includes(tool) && !Object.hasOwn(hostTools ?? {}, tool));
    if (unknown) throw new Error(`Invalid agent ${id}: undeclared tool ${unknown}`);
    const missing = agent.allowedAgents.filter(child => !manifest.agents.includes(child));
    if (missing.length) {
      delegationErrors.push(`agents/${id}.yaml: allowedAgents references ${missing.map(child => JSON.stringify(child)).join(", ")}, not listed in the agents array in agents.json`);
    }
    const canSpawn = agent.availableTools.includes("spawn_agent");
    if (canSpawn && !agent.allowedAgents.length) {
      delegationErrors.push(`agents/${id}.yaml: spawn_agent requires at least one allowedAgents entry`);
    } else if (!canSpawn && agent.allowedAgents.length) {
      delegationErrors.push(`agents/${id}.yaml: allowedAgents requires spawn_agent in availableTools`);
    }
    if (agent.allowedSkills.some(file => !skills.some(skill => skill.filename === file))) {
      throw new Error(`Agent ${id} allows missing skill`);
    }
    agents.push(agent);
  }
  if (delegationErrors.length) throw new Error(delegationErrors.join("; "));
  if (!agents.some(agent => agent.id === manifest.rootAgent)) {
    throw new Error(`agents.json: rootAgent ${JSON.stringify(manifest.rootAgent)} is not listed in agents`);
  }
  if (manifest.rootAgents) {
    if (!manifest.rootAgents.includes(manifest.rootAgent)) {
      throw new Error(`agents.json: rootAgents must include the default rootAgent ${JSON.stringify(manifest.rootAgent)}`);
    }
    for (const id of manifest.rootAgents) {
      const agent = agents.find(agent => agent.id === id);
      if (!agent) throw new Error(`agents.json: rootAgents entry ${JSON.stringify(id)} is not listed in agents`);
      if (!canStart(agent)) {
        const missing = requiredRootTools.filter(tool => !agent.availableTools.includes(tool));
        throw new Error(`agents.json: rootAgents entry ${JSON.stringify(id)} is missing ${missing.join(", ")} in availableTools`);
      }
    }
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
  for (const name of ["workflow", "skills", ...(hostTools ? ["host-tools"] : [])]) {
    const code = await readFile(new URL(`../extensions/${name}.ts`, import.meta.url), "utf8");
    extensions.push({ name, code, sha256: hash(code) });
  }
  return { schemaVersion: 3, rootAgent: manifest.rootAgent,
    ...(manifest.rootAgents ? { rootAgents: manifest.rootAgents } : {}), agents, runtime, skills, guidance,
    ...(hostTools ? { hostTools } : {}),
    extensions, sdkVersion: "1.5.0", toolCatalogVersion: "refainery-tools-v14" };
}
