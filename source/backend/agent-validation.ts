import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { agentTools, retiredWebTools } from "./agent-config.ts";
import type { AgentCheckpoint } from "./agent-workflow.ts";

const ajv = new Ajv2020({ strict: true });
(addFormatsModule as unknown as (instance: Ajv2020) => void)(ajv);
const schema = (path: string) => JSON.parse(readFileSync(new URL(`../../schemas/${path}`, import.meta.url), "utf8"));
ajv.addSchema(schema("storage/v2/state.schema.json"), "legacy");
ajv.addSchema(schema("config/v1/providers.schema.json"), "providers");
ajv.addSchema(schema("config/v3/guidance.schema.json"), "agent-guidance");
ajv.addSchema(schema("config/v3/host-tools.schema.json"), "host-tools");
// Historical frozen definitions may contain the retired tool. New config loading
// uses the current schema, and current checkpoints reject it below.
const historicalDefinition = schema("config/v2/agent.schema.json");
historicalDefinition.properties.availableTools.items.enum.push("update_plan");
const resolvedDefinition = schema("config/v3/agent.schema.json");
delete resolvedDefinition.properties.extends;
for (const field of ["availableTools", "allowedAgents", "allowedSkills"]) {
  // SUPER is authoring syntax, never a permission in frozen definitions.
  resolvedDefinition.properties[field].items = resolvedDefinition.properties[field].items.anyOf[0];
}
const formerGetters = ["assignment_get", "task_get", "get_task", "context_get"];
for (const name of ["contextLimit", "contextResume"]) {
  resolvedDefinition.properties.prompts.properties[name] = { $ref: "#/$defs/message" };
}
// firstPrompt is retired from authored config (the assigned goal is the first
// user message); frozen definitions historically carry the resolved slot.
resolvedDefinition.properties.prompts.properties.firstPrompt = { $ref: "#/$defs/message" };
resolvedDefinition.required = ["schemaVersion", "id", "name", "instructions", "availableTools", "allowedAgents", "allowedSkills", "prompts", "sources"];
resolvedDefinition.properties.prompts.required = ["firstPrompt", "firstReply", "finalAnswer", "spawnFinished"];
resolvedDefinition.$defs.message.required = ["text", "tools"];
resolvedDefinition.properties.sources = {
  type: "array", minItems: 1, items: {
    type: "object", additionalProperties: false, required: ["reference", "sha256"],
    properties: {
      reference: { type: "string", pattern: "^(builtin|config):[A-Za-z0-9][A-Za-z0-9_-]*$" },
      sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
    },
  },
};
ajv.addSchema(historicalDefinition, "legacy-agent-definition");
ajv.addSchema(resolvedDefinition, "resolved-agent-definition");
ajv.addSchema({ anyOf: [{ $ref: "legacy-agent-definition" }, { $ref: "resolved-agent-definition" }] }, "agent-definition");
const validate = ajv.compile<AgentCheckpoint>(schema("storage/v3/state.schema.json"));
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const before = (a: string, b: string) => Date.parse(a) <= Date.parse(b);

export function validateAgentCheckpoint(value: unknown, previous?: AgentCheckpoint): asserts value is AgentCheckpoint {
  if (!validate(value)) throw new Error(`Invalid agent checkpoint: ${ajv.errorsText(validate.errors)}`);
  const state = value, definitions = state.configuration.agents;
  const definitionIds = new Set(definitions.map(agent => agent.id));
  const models = state.configuration.models;
  if (models[0]?.id !== "default" || new Set(models.map(model => JSON.stringify([model.provider, model.modelId]))).size !== models.length ||
      new Set(models.map(model => model.id)).size !== models.length ||
      definitions.some(agent => agent.model !== undefined && !models.some(model => typeof agent.model === "string"
        ? model.modelId === agent.model : model.provider === agent.model?.provider && model.modelId === agent.model?.model))) {
    throw new Error("Invalid frozen agent models");
  }
  if (definitionIds.size !== definitions.length || !definitionIds.has(state.configuration.rootAgent) ||
      definitions.some(agent => !agent.allowedAgents || !agent.allowedSkills || !agent.prompts ||
        agent.allowedAgents.some(id => !definitionIds.has(id)) ||
        (agent.availableTools.includes("spawn_agent") !== (agent.allowedAgents.length > 0)) ||
        agent.allowedSkills.some(file => !state.configuration.skills.some(skill => skill.filename === file))) ||
      state.configuration.models.some(model => (model.compactionReserveTokens !== undefined && model.compactionReserveTokens >= model.contextWindow) ||
        (model.maxOutputTokens !== undefined && model.maxOutputTokens > model.contextWindow))) {
    throw new Error("Invalid frozen agent catalog");
  }
  const scoped = state.configuration.toolCatalogVersion === "refainery-tools-v14";
  const explicit = scoped || state.configuration.toolCatalogVersion === "refainery-tools-v13";
  const inherited = explicit || state.configuration.toolCatalogVersion === "refainery-tools-v12";
  if (inherited && !scoped && definitions.some(agent =>
      !Object.hasOwn(agent.prompts, "contextLimit") || !Object.hasOwn(agent.prompts, "contextResume"))) {
    throw new Error("Incomplete historical lifecycle prompts");
  }
  const hostTools = state.configuration.hostTools ?? {};
  const hasHostTools = state.configuration.hostTools !== undefined;
  if ((!scoped && hasHostTools) ||
      state.configuration.extensions.filter(ext => ext.name === "host-tools").length !== Number(hasHostTools) ||
      Object.keys(hostTools).some(tool => agentTools.includes(tool) || retiredWebTools.includes(tool)) ||
      (inherited && definitions.some(agent => agent.availableTools.some(tool => !agentTools.includes(tool) &&
        !retiredWebTools.includes(tool) && !(scoped ? Object.hasOwn(hostTools, tool) : formerGetters.includes(tool)))))) {
    throw new Error("Invalid tools in frozen agent catalog");
  }
  if (scoped && definitions.some(agent =>
      Object.keys(agent.prompts).some(name => !["firstPrompt", "firstReply", "finalAnswer", "spawnFinished"].includes(name)))) {
    throw new Error("Rollover prompts in scoped goal protocol");
  }
  if (state.configuration.schemaVersion !== (inherited ? 3 : 2) ||
      definitions.some(agent => agent.schemaVersion !== (inherited ? 3 : 2))) {
    throw new Error("Frozen configuration version mismatch");
  }
  const current = inherited || state.configuration.toolCatalogVersion === "refainery-tools-v11";
  if (current && (definitions.some(agent => agent.availableTools.includes("update_plan")) ||
      state.agents.some(agent => ["plan", "plans", "parentPlan"].some(key => Object.hasOwn(agent, key))))) {
    throw new Error("Retired plan bookkeeping in current protocol");
  }
  const root = state.agents[0]!;
  if (root.id !== state.rootAgentId || root.parentId !== null || root.assignment !== state.goal.objective ||
      (!explicit && !definitions.find(agent => agent.id === root.agent)?.availableTools.includes("update_goal")) ||
      new Set(state.agents.map(agent => agent.id)).size !== state.agents.length) throw new Error("Invalid agent tree root");
  if (Object.values(state.receipts).some(receipt => !(current ? ["spawn_agent", "update_goal"] : ["spawn_agent", "update_plan", "update_goal"]).includes(receipt.action))) {
    throw new Error("Legacy action in agent protocol");
  }
  const seen = new Map<string, typeof root>();
  const sessions = new Set<string>(), paths = new Set<string>(), documents = new Set<string>();
  for (const agent of state.agents) {
    const parent = agent.parentId ? seen.get(agent.parentId) : null;
    if (!definitionIds.has(agent.agent) || (agent !== root && !parent) ||
        (parent && !definitions.find(definition => definition.id === parent.agent)!.allowedAgents.includes(agent.agent)) ||
        (!current && (agent.parentPlan === undefined || !agent.plans || agent.plan === undefined ||
          (agent.parentPlan !== null && !parent?.plans?.includes(agent.parentPlan)) ||
          agent.plan !== (agent.plans.at(-1) ?? null))) ||
        !before(state.startedAt, agent.startedAt) || !before(agent.startedAt, state.savedAt) ||
        (agent.endedAt !== null && (!before(agent.startedAt, agent.endedAt) || !before(agent.endedAt, state.savedAt))) ||
        (["completed", "interrupted", "stopped"].includes(agent.status) !== (agent.endedAt !== null)) ||
        (agent.status === "stopped" && (!explicit || !["completed", "failed", "blocked"].includes(state.status))) ||
        ((agent.status === "completed") !== (agent.result !== null))) throw new Error("Invalid agent instance");
    if (scoped ? !Object.hasOwn(agent, "outcome") ||
        ((agent.status === "completed") !== (agent.outcome !== null)) || agent.sessions.length > 1 || agent.status === "stopped"
      : Object.hasOwn(agent, "outcome")) throw new Error("Invalid assignment outcome");
    if (agent.status === "pending" && agent.sessions.length) throw new Error("Pending agent has sessions");
    if (["running", "waiting", "completed"].includes(agent.status) && !agent.sessions.length) throw new Error("Missing agent conversation");
    for (const path of agent.plans ?? []) {
      if (documents.has(path)) throw new Error("Duplicate agent document");
      documents.add(path);
    }
    for (const [index, session] of agent.sessions.entries()) {
      const earlier = agent.sessions[index - 1];
      if (sessions.has(session.sessionId) || paths.has(session.sessionPath) ||
          !before(agent.startedAt, session.startedAt) || !before(session.startedAt, state.savedAt) ||
          ((session.endedAt === null) !== (session.stopReason === null)) ||
          (session.endedAt && (!before(session.startedAt, session.endedAt) || !before(session.endedAt, state.savedAt))) ||
          (earlier && (earlier.stopReason !== "context-limit" || !earlier.endedAt || !before(earlier.endedAt, session.startedAt))) ||
          (index < agent.sessions.length - 1 && session.stopReason !== "context-limit") ||
          (["context-limit", "final-response", "goal-submitted"].includes(session.stopReason ?? "") && (!session.handover || session.transcript.state !== "saved")) ||
          (session.handover !== null && !["context-limit", "final-response", "goal-submitted"].includes(session.stopReason ?? "")) ||
          (session.stopReason === "interrupted" && agent.status !== "interrupted") ||
          (session.stopReason === "goal-finalized" && (!explicit || agent.status !== "stopped" || session.transcript.state !== "saved")) ||
          (scoped && ["context-limit", "final-response", "goal-finalized"].includes(session.stopReason ?? "")) ||
          (session.stopReason === "goal-submitted" && (!scoped || agent.status !== "completed" || agent.result !== session.handover)) ||
          (session.stopReason === "final-response" && (agent.status !== "completed" || agent.result !== session.handover)) ||
          ((session.transcript.state === "saved") !== (session.transcript.path !== null)) ||
          (session.transcript.path !== null && session.transcript.path !== session.sessionPath) ||
          ((session.transcript.state === "failed") !== (session.transcript.error !== null))) throw new Error("Invalid agent session history");
      sessions.add(session.sessionId); paths.add(session.sessionPath);
      if (session.handover) {
        if (documents.has(session.handover)) throw new Error("Duplicate agent document");
        documents.add(session.handover);
      }
    }
    if (agent.status === "completed" && agent.sessions.at(-1)?.stopReason !== (scoped ? "goal-submitted" : "final-response")) throw new Error("Missing final agent session");
    if (scoped && agent.status === "completed") {
      const receipt = Object.entries(state.receipts).find(([key, receipt]) =>
        key.startsWith(`${agent.sessions.at(-1)?.sessionId}:`) && receipt.action === "update_goal")?.[1].result as Record<string, unknown> | undefined;
      if (!definitions.find(definition => definition.id === agent.agent)!.availableTools.includes("update_goal") ||
          agent.result !== `handovers/${agent.id}-001.md` || receipt?.saved !== true ||
          receipt.status !== agent.outcome || receipt.instanceId !== agent.id ||
          receipt.completionDestination !== (agent.parentId ? "parent" : "user") ||
          typeof receipt.report !== "string" || !receipt.report.trim()) throw new Error("Invalid submitted goal receipt");
    }
    if (agent.status === "stopped" && agent.sessions.at(-1)?.stopReason !== "goal-finalized") throw new Error("Missing stopped agent session");
    seen.set(agent.id, agent);
  }
  // Exactly one runnable branch: all other unfinished agents are its ancestors.
  if (state.status === "running") {
    const active = seen.get(state.activeAgentId ?? "");
    if (!active || !["pending", "running", "waiting"].includes(active.status)) throw new Error("Missing active agent");
    const branch = new Set([active.id]);
    let parentId = active.parentId;
    while (parentId) {
      const parent = seen.get(parentId)!;
      if (parent.status !== "waiting") throw new Error("Parent is not suspended");
      branch.add(parentId); parentId = parent.parentId;
    }
    const pending = state.pendingAction;
    if (pending?.kind === "assign") {
      const child = seen.get(pending.childId);
      if (pending.parentId !== active.id || active.status !== "waiting" ||
          child?.parentId !== active.id || child.status !== "pending") throw new Error("Invalid pending delegation");
      branch.add(pending.childId);
    } else if (active.status === "waiting") throw new Error("Suspended active agent without delegation");
    if (state.agents.some(agent => !branch.has(agent.id) && agent.status !== "completed")) throw new Error("Concurrent agent execution");
    if (pending?.kind === "finish" && ((!explicit && active.id !== root.id) ||
        !definitions.find(agent => agent.id === active.agent)!.availableTools.includes("update_goal") ||
        (scoped ? !pending.report || state.goal.status !== "active"
          : pending.outcome !== state.goal.status || state.goal.status === "active"))) throw new Error("Invalid goal action");
    if (state.goal.status !== "active" && pending?.kind !== "finish") throw new Error("Missing goal action");
    if ((state.phase === "finalizing") !== (pending?.kind === "finish") ||
        (state.phase === "created" && (state.agents.length !== 1 || root.sessions.length)) ||
        (state.phase === "rotating-agent" && (active.sessions.at(-1)?.stopReason !== "context-limit" || pending)) ||
        (pending?.kind === "assign" && state.phase !== "dispatching")) throw new Error("Invalid agent phase");
  } else if (state.activeAgentId !== null) throw new Error("Stopped run has active agent");
  if (state.pendingAction?.kind === "finish") {
    const pending = state.pendingAction;
    if (scoped) {
      const owner = state.agents.find(agent => pending.report === `handovers/${agent.id}-001.md`);
      const receipt = owner && Object.entries(state.receipts).find(([key, receipt]) =>
        key.startsWith(`${owner.sessions.at(-1)?.sessionId}:`) && receipt.action === "update_goal")?.[1].result as Record<string, unknown> | undefined;
      if (!owner || (state.status === "running" && owner.id !== state.activeAgentId) || owner.result ||
          receipt?.saved !== true || receipt.instanceId !== owner.id || receipt.status !== pending.outcome ||
          receipt.completionDestination !== (owner.parentId ? "parent" : "user") ||
          typeof receipt.report !== "string" || !receipt.report.trim()) throw new Error("Invalid pending goal receipt");
    } else if (pending.report !== undefined) throw new Error("Submission report in historical protocol");
  }
  const terminal = ["completed", "failed", "blocked"].includes(state.status);
  const ended = ["completed", "failed"].includes(state.status);
  const finalizer = explicit && !scoped && terminal ? state.agents.find(agent => agent.status === "completed" &&
    Object.entries(state.receipts).some(([key, receipt]) => receipt.action === "update_goal" &&
      key.startsWith(`${agent.sessions.at(-1)?.sessionId}:`))) : root;
  const stoppedCallers = new Set<string>();
  let caller = finalizer?.parentId;
  while (caller) { stoppedCallers.add(caller); caller = seen.get(caller)!.parentId; }
  if (!before(state.startedAt, state.savedAt) ||
      ended !== (state.phase === "ended") ||
      (state.status === "blocked") !== (state.phase === "waiting-for-user") ||
      (state.status === "interrupted") !== (state.phase === "recovery-required") ||
      ended !== (state.endedAt !== null) ||
      (state.endedAt && !before(state.endedAt, state.savedAt)) ||
      (terminal && (!finalizer || finalizer.status !== "completed" ||
        !definitions.find(agent => agent.id === finalizer.agent)!.availableTools.includes("update_goal") ||
        !state.resultSummary?.trim() || state.pendingAction || state.failure ||
        state.agents.some(agent => agent.status !== (explicit && stoppedCallers.has(agent.id) ? "stopped" : "completed")) ||
        state.goal.status !== (state.status === "completed" ? "complete" : state.status) ||
        (scoped && root.outcome !== state.goal.status))) ||
      (state.status === "interrupted" && (!state.failure || state.agents.some(agent => !agent.endedAt)))) throw new Error("Invalid agent run boundary");
  if (!previous) return;
  if (state.number !== previous.number + 1 || state.runId !== previous.runId || state.requestId !== previous.requestId ||
      state.startedAt !== previous.startedAt || state.rootAgentId !== previous.rootAgentId ||
      !before(previous.savedAt, state.savedAt) || !equal(state.configuration, previous.configuration) ||
      previous.goal.objective !== state.goal.objective ||
      (previous.goal.status !== "active" && previous.goal.status !== state.goal.status) ||
      previous.agents.length > state.agents.length || state.agents.length > previous.agents.length + 1 ||
      (previous.status !== "running" && !equal({ ...state, number: 0, savedAt: "" }, { ...previous, number: 0, savedAt: "" }))) throw new Error("Invalid agent checkpoint chain");
  for (const [index, old] of previous.agents.entries()) {
    const next = state.agents[index]!;
    if (["id", "agent", "parentId", "title", "assignment", "startedAt", "parentPlan"].some(key =>
      !equal(old[key as keyof typeof old], next[key as keyof typeof next])) ||
      (old.endedAt && !equal(old, next)) || old.sessions.length > next.sessions.length ||
      next.sessions.length > old.sessions.length + 1 || (old.plans ?? []).some((plan, i) => next.plans?.[i] !== plan)) throw new Error("Changed agent history");
    for (const [i, session] of old.sessions.entries()) {
      const current = next.sessions[i]!;
      if (session.sessionId !== current.sessionId || session.sessionPath !== current.sessionPath ||
          session.startedAt !== current.startedAt || (session.endedAt && !equal(session, current))) throw new Error("Changed agent session history");
    }
  }
  if (Object.entries(previous.receipts).some(([key, receipt]) => !equal(receipt, state.receipts[key]))) throw new Error("Lost agent receipt history");
}
