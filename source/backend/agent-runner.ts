import { join } from "node:path";
import { Store, identity } from "./storage.ts";
import { loadAgentConfiguration, AgentConfigurationError } from "./agent-config.ts";
import { AgentWorkflow } from "./agent-workflow.ts";
import { queuedRequests, enqueue } from "./workflow.ts";
import { readJSON } from "./storage.ts";
import { Registry } from "./registry.ts";
import { ScriptedResponses } from "./scenario.ts";
import { createWorkspace } from "./workspace.ts";
import { PiAdapter, ContextCapacityError, type LifecycleInput } from "./pi.ts";
import { resolveWorkspaceInstructions, instanceInstructions, agentMessage } from "./agent-prompts.ts";
import { resolveModelLimits, resolveOutputLimit, ModelConfigurationError } from "./model-limits.ts";
import { GitPublisher } from "./git-publisher.ts";
import { readJournal } from "./journal.ts";
import { names } from "./storage.ts";
import type { RunOptions } from "./runner.ts";
import type { FrozenModel } from "./providers.ts";

type Conversation = Awaited<ReturnType<PiAdapter["create"]>>;
/** Iterative depth-first scheduling: one active conversation, no depth cap. */
export async function runAgentTree(options: RunOptions) {
  const store = new Store(options.storage);
  const scripted = options.scenario ? new ScriptedResponses(options.scenario) : undefined;
  const publisher = options.git ? new GitPublisher(options.git.root) : undefined;
  const registry = scripted ? new Registry(store, options.registryURL,
    async () => Response.json(await readJSON(options.registryURL)), "faux", publisher)
    : new Registry(store, options.registryURL, fetch, "openrouter", publisher);
  const conversations = new Map<string, Conversation>();
  let flow: AgentWorkflow | undefined;
  let adapter: PiAdapter | undefined;
  const abort = () => { for (const conversation of conversations.values()) void conversation.session.abort(); };
  const stage = (name: string) => {
    if (options.signal?.aborted) throw new Error("Cancelled");
    options.onProgress?.(name);
    if (options.signal?.aborted) throw new Error("Cancelled");
  };
  if (!options.managed) await store.acquire();
  options.signal?.addEventListener("abort", abort);
  try {
    stage("preflight");
    await publisher?.preflight();
    if (!options.managed && (await queuedRequests(store)).length) throw new Error("Queued intake requires the authorized coordinator");
    const config = options.managed ? structuredClone(options.managed.configuration) : await loadAgentConfiguration(options.config);
    const rootAgent = options.rootAgent ?? options.scenario?.rootAgent ?? config.rootAgent;
    const rootDefinition = config.agents.find(agent => agent.id === rootAgent);
    if (!rootDefinition || (rootDefinition.schemaVersion === 2 && !rootDefinition.availableTools.includes("update_goal"))) {
      throw new ModelConfigurationError(config.schemaVersion === 3
        ? "Selected root agent must exist" : "Selected root agent must exist and have update_goal");
    }
    if (!options.managed) await registry.start();
    if (!options.managed && (!registry.current || registry.reference().registryFreshness !== "fresh")) throw new Error("Fresh registry required");
    const modelIds = [...new Set([options.selectedModel, ...config.agents.map(agent =>
      typeof agent.model === "string" ? agent.model : agent.model?.model ?? options.selectedModel)])];
    const models: FrozenModel[] = options.managed?.models ?? modelIds.map((modelId, index) => {
      const selected = registry.current!.models.find(model => model.id === modelId);
      if (!selected?.supported_parameters?.includes("tools")) {
        throw new ModelConfigurationError(`Configured model unavailable or lacks tool support: ${modelId}`);
      }
      const limits = resolveModelLimits(options, selected.context_length);
      const maxOutputTokens = resolveOutputLimit(
        (selected.top_provider as { max_completion_tokens?: unknown } | undefined)?.max_completion_tokens, limits.contextWindow);
      return { id: index === 0 ? "default" : `model-${index + 1}`,
        provider: scripted ? "faux" : "openrouter", modelId, ...limits,
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}) };
    });
    const request = options.managed?.request ?? await enqueue(store, options.prompt, rootAgent);
    const workspace = join(options.workspaceRoot ?? store.path("workspaces"), request.id);
    await createWorkspace(workspace);
    for (const definition of config.agents) definition.instructions = resolveWorkspaceInstructions(definition.instructions, workspace);
    flow = new AgentWorkflow(store, request, { ...config, id: identity("config"),
      models }, workspace);
    await flow.save();
    for (const extension of config.extensions) await store.document(`${flow.prefix}/config/extensions/${extension.name}.ts`, extension.code);
    if (publisher) {
      const workflow = flow;
      workflow.publishCheckpoint = async () => {
        const paths = [`requests/${request.id}.json`, `${workflow.prefix}/workflow.jsonl`, `${workflow.prefix}/config/frozen.json`,
          ...config.extensions.map(extension => `${workflow.prefix}/config/extensions/${extension.name}.ts`),
          ...[...workflow.publications.values()].map(session => `${workflow.prefix}/${session.path}`)];
        const referenced = new Set((await readJournal(store, workflow.prefix)).entries.filter(entry => entry.type === "inference")
          .map(entry => (entry.data as { registrySnapshotId: string | null }).registrySnapshotId).filter(Boolean));
        for (const id of referenced) {
          const frozenPath = models.find(model => model.registrySnapshotId === id)?.registryPath;
          if (frozenPath) { paths.push(frozenPath); continue; }
          const file = (await names(store.path("registry/snapshots"))).find(path => path.endsWith(`-${id}.json`));
          if (!file) throw new Error("Missing referenced registry snapshot");
          paths.push(`registry/snapshots/${file}`);
        }
        await publisher.publish(paths.map(path => ({ path, source: store.path(path) })),
          `chore(storage): ${workflow.state.runId} checkpoint ${workflow.state.number} ${workflow.state.phase}`);
      };
      await workflow.publishCheckpoint();
    }
    await flow.journal.append("execution", { mode: "shared-container", tools: "pi-built-in", workspace });
    await options.onAccepted?.({ requestId: request.id, runId: flow.state.runId });
    adapter = new PiAdapter(store, flow, registry, options.selectedModel, options.apiKey, workspace,
      config.runtime.maxInferenceCalls, scripted, config.runtime.promptTimeoutMs, options.managed?.execution);
    await adapter.initialize(); options.apiKey = "";
    const workflow = flow;
    const prompts = new Map<string, string | LifecycleInput>();
    const legacy = config.guidance.legacy!; // Required by the loader for v2 catalogs.
    // Preserve a phase's deadline across context rollover, but not across a child.
    const deadlines = new Map<string, number>();
    while (workflow.state.status === "running") {
      const id = workflow.state.activeAgentId!;
      const instance = workflow.instance(id);
      const definition = config.agents.find(agent => agent.id === instance.agent)!;
      const root = instance.parentId === null;
      let conversation = conversations.get(id);
      if (!conversation) {
        stage("agent-starting");
        const tools = definition.availableTools.filter(tool => definition.schemaVersion === 3 || root || tool !== "update_goal");
        conversation = await adapter.create({ id: definition.id,
          instructions: definition.schemaVersion === 3 ? definition.instructions : instanceInstructions(definition, root, legacy),
          availableTools: tools, allowedSkills: definition.allowedSkills },
        `${id}-${String(instance.sessions.length + 1).padStart(3, "0")}`, {
          instanceId: id, root, allowedAgents: definition.allowedAgents,
          ...(definition.schemaVersion === 3
            ? { prompts: {}, lifecycle: definition.prompts }
            : { prompts: { ...definition.prompts, contextHandback: legacy.contextHandback,
              finalAnswer: definition.prompts.finalAnswer || (root ? legacy.rootContinuation : legacy.emptyResult) } }),
          action: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args),
          injectedAction: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args, true),
          yielded: () => !!workflow.state.pendingAction,
        });
        conversations.set(id, conversation);
        await workflow.startSession(id, conversation.sessionId, conversation.path);
      }
      if (!deadlines.has(id) && config.runtime.promptTimeoutMs > 0) deadlines.set(id, Date.now() + config.runtime.promptTimeoutMs);
      // v3: the assigned goal is the first user message; the authored
      // firstPrompt slot is retired and ignored. Legacy v2 keeps its protocol.
      const prompt = prompts.get(id) ?? (definition.schemaVersion === 3
        ? { event: "firstPrompt" as const, message: { text: workflow.instance(id).assignment, tools: [] } }
        : agentMessage(definition.prompts.firstPrompt, workflow.context(id), legacy));
      prompts.delete(id);
      stage("agent-executing");
      const waitedBefore = conversation.schedulingWaitMs;
      const reply = await conversation.prompt(prompt, deadlines.get(id));
      // Legacy rollover keeps a phase deadline, but queued time remains excluded
      // even when the next prompt belongs to a replacement conversation.
      if (deadlines.has(id)) deadlines.set(id, deadlines.get(id)! + conversation.schedulingWaitMs - waitedBefore);
      if (workflow.state.pendingAction?.kind === "assign") {
        stage("saving-agent-delegation");
        if (!await adapter.persist(conversation.session)) throw new Error("Parent session missing");
        await workflow.dispatch(); deadlines.delete(id);
        continue;
      }
      stage("saving-agent-session");
      if (!await adapter.persist(conversation.session)) throw new Error("Agent session missing");
      if (workflow.scopedGoals) {
        if (workflow.state.pendingAction?.kind !== "finish") throw new Error("Agent stopped without submitting its goal report");
        const acknowledgment = conversation.session.messages.at(-1);
        if (acknowledgment?.role !== "toolResult" || acknowledgment.toolName !== "update_goal" || acknowledgment.isError ||
            JSON.stringify(acknowledgment.details) !== JSON.stringify(workflow.state.receipts[
              `${conversation.sessionId}:${acknowledgment.toolCallId}`]?.result)) {
          throw new Error("Goal submission was not acknowledged by its tool result");
        }
        if (root) scripted?.assertComplete();
        await workflow.settleSubmission(id);
      } else {
        if (!reply.text?.trim()) throw new Error("Agent stopped without a final response");
        if (workflow.state.pendingAction?.kind === "finish" && reply.stopReason === "final-response") scripted?.assertComplete();
        await workflow.settle(id, reply.text, reply.stopReason);
      }
      adapter.dispose(conversation.session); conversations.delete(id);
      if (workflow.state.status !== "running") break;
      if (reply.stopReason === "context-limit") {
        prompts.set(id, agentMessage(legacy.resumePrompt, { ...workflow.context(id), handover: reply.text }, legacy));
      } else {
        deadlines.delete(id);
        const parentId = workflow.instance(id).parentId;
        if (parentId) {
          const parent = workflow.instance(parentId);
          const parentDefinition = config.agents.find(agent => agent.id === parent.agent)!;
          prompts.set(parentId, parentDefinition.schemaVersion === 3
            ? { event: "spawnFinished", message: parentDefinition.prompts.spawnFinished,
              data: { event: "spawnFinished", ...workflow.childResult(id) } }
            : agentMessage(parentDefinition.prompts.childReview,
              { child: { id, agent: definition.id, result: reply.text }, ...workflow.context(parentId) }, legacy));
        }
      }
    }
    stage(flow.state.status);
    return { runId: flow.state.runId, requestId: request.id, outcome: flow.state.status, storage: store.root };
  } catch (error) {
    abort();
    await Promise.all([...conversations.values()].map(conversation => conversation.session.agent.waitForIdle()));
    if (flow && flow.state.status === "running") {
      try { await flow.interrupt(error instanceof ContextCapacityError ? error.message : "Execution stopped; inspect records before explicit recovery. No automatic replay."); }
      catch { /* The last committed checkpoint remains authoritative. */ }
    }
    if (flow?.requiresRecovery) options.managed?.onStorageFailure();
    if (error instanceof AgentConfigurationError || error instanceof ModelConfigurationError || error instanceof ContextCapacityError) throw error;
    throw new Error("Agent run interrupted; inspect saved state. No automatic retry.", { cause: error });
  } finally {
    options.signal?.removeEventListener("abort", abort);
    for (const conversation of conversations.values()) adapter?.dispose(conversation.session);
    try { if (!options.managed) await registry.stop(); }
    finally { if (!options.managed && !flow?.requiresRecovery) await store.release(); }
  }
}
