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
import { resolveWorkspaceInstructions } from "./agent-prompts.ts";
import { resolveModelLimits, resolveOutputLimit, ModelConfigurationError } from "./model-limits.ts";
import { GitPublisher } from "./git-publisher.ts";
import { readJournal } from "./journal.ts";
import { names } from "./storage.ts";
import type { RunOptions } from "./runner.ts";
import type { FrozenModel } from "./providers.ts";
import { HostAdapter, hostExtensionSource } from "./host-runner.ts";
import { digest } from "./journal.ts";
import type { AgentSessionBinding } from "./pi.ts";
import type { AgentDefinition } from "./agent-config.ts";
import type { SessionPublication } from "./sessions.ts";

type LastMessage = { role: string; toolName?: string; isError?: boolean; details?: unknown; toolCallId?: string };
interface Conversation {
  sessionId: string; path: string; schedulingWaitMs: number; lastMessage?: LastMessage;
  prompt(prompt: string | LifecycleInput, deadline?: number): Promise<unknown>;
  persist(): Promise<SessionPublication | null>;
  abort(): void | Promise<void>;
  waitForIdle(): Promise<unknown>;
  close(): void | Promise<void>;
}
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
  const abort = () => {
    for (const conversation of conversations.values()) void Promise.resolve(conversation.abort()).catch(() => {});
  };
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
    // The root owns the run boundary: without update_goal nothing can submit its outcome.
    if (!rootDefinition || !rootDefinition.availableTools.includes("update_goal")) throw new ModelConfigurationError("Selected root agent must exist and have update_goal");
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
    if (options.hostPi) {
      if (!options.managed || scripted || config.runtime.maxInferenceCalls !== 0) throw new Error("Unsupported host Pi run configuration");
      const code = await hostExtensionSource();
      config.extensions.push({ name: "host-pi", code, sha256: digest(code) });
      config.sdkVersion = options.hostPi.version;
    }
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
    await flow.journal.append("execution", { mode: options.hostPi ? "host-pi-rpc" : "shared-container", tools: "pi-built-in", workspace });
    await options.onAccepted?.({ requestId: request.id, runId: flow.state.runId });
    let create: (definition: AgentDefinition, name: string, binding: AgentSessionBinding) => Promise<Conversation>;
    if (options.hostPi) {
      const host = new HostAdapter(options.hostPi, store, flow, workspace, options.managed!.execution);
      create = async (definition, name, binding) => {
        const worker = await host.create(definition, name, binding);
        return { sessionId: worker.sessionId, path: worker.path,
          get lastMessage() { return worker.lastMessage; }, get schedulingWaitMs() { return worker.schedulingWaitMs; },
          prompt: worker.prompt.bind(worker), persist: worker.persist.bind(worker), abort: worker.abort.bind(worker),
          waitForIdle: worker.waitForIdle.bind(worker), close: () => host.dispose(worker) };
      };
    } else {
      const adapter = new PiAdapter(store, flow, registry, options.selectedModel, options.apiKey, workspace,
        config.runtime.maxInferenceCalls, scripted, config.runtime.promptTimeoutMs, options.managed?.execution);
      await adapter.initialize(); options.apiKey = "";
      create = async (definition, name, binding) => {
        const conversation = await adapter.create(definition, name, binding);
        const { session, sessionId, path } = conversation;
        return { sessionId, path, prompt: conversation.prompt,
          get lastMessage() { return session.messages.at(-1) as LastMessage | undefined; },
          get schedulingWaitMs() { return conversation.schedulingWaitMs; }, persist: () => adapter.persist(session),
          abort: () => session.abort(), waitForIdle: () => session.agent.waitForIdle(), close: () => adapter.dispose(session) };
      };
    }
    const workflow = flow;
    const prompts = new Map<string, string | LifecycleInput>();
    // Preserve a phase's deadline across context rollover, but not across a child.
    const deadlines = new Map<string, number>();
    while (workflow.state.status === "running") {
      const id = workflow.state.activeAgentId!;
      const instance = workflow.instance(id);
      const definition = config.agents.find(agent => agent.id === instance.agent)!;
      let conversation = conversations.get(id);
      if (!conversation) {
        stage("agent-starting");
        conversation = await create(definition, `${id}-${String(instance.sessions.length + 1).padStart(3, "0")}`, {
          instanceId: id, allowedAgents: definition.allowedAgents,
          lifecycle: definition.prompts,
          action: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args),
          injectedAction: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args, true),
          yielded: () => !!workflow.state.pendingAction,
        });
        conversations.set(id, conversation);
        await workflow.startSession(id, conversation.sessionId, conversation.path);
      }
      if (!deadlines.has(id) && config.runtime.promptTimeoutMs > 0) deadlines.set(id, Date.now() + config.runtime.promptTimeoutMs);
      // The assigned goal is the first user message.
      const prompt = prompts.get(id) ?? { event: "firstPrompt" as const,
        message: { text: instance.assignment, tools: [] } };
      prompts.delete(id);
      stage("agent-executing");
      const waitedBefore = conversation.schedulingWaitMs;
      await conversation.prompt(prompt, deadlines.get(id));
      // Legacy rollover keeps a phase deadline, but queued time remains excluded
      // even when the next prompt belongs to a replacement conversation.
      if (deadlines.has(id)) deadlines.set(id, deadlines.get(id)! + conversation.schedulingWaitMs - waitedBefore);
      const pending = workflow.state.pendingAction;
      stage(pending?.kind === "assign" ? "saving-agent-delegation" : "saving-agent-session");
      if (!await conversation.persist()) throw new Error("Agent session missing");
      if (!pending) throw new Error("Agent stopped without submitting its goal report");
      const action = pending.kind === "assign" ? "spawn_agent" : "update_goal";
      const acknowledgment = conversation.lastMessage;
      const receipt = workflow.state.receipts[`${conversation.sessionId}:${acknowledgment?.toolCallId}`];
      if (acknowledgment?.role !== "toolResult" || acknowledgment.toolName !== action || acknowledgment.isError ||
          receipt?.action !== action || JSON.stringify(acknowledgment.details) !== JSON.stringify(receipt.result)) {
        throw new Error("Workflow action was not acknowledged by its tool result");
      }
      if (pending.kind === "assign") {
        await workflow.dispatch(); deadlines.delete(id);
        continue;
      }
      if (instance.parentId === null) scripted?.assertComplete();
      await workflow.settleSubmission(id);
      await conversation.close(); conversations.delete(id);
      if (workflow.state.status !== "running") break;
      deadlines.delete(id);
      const parentId = workflow.instance(id).parentId;
      if (parentId) {
        const parent = workflow.instance(parentId);
        const parentDefinition = config.agents.find(agent => agent.id === parent.agent)!;
        prompts.set(parentId, { event: "spawnFinished", message: parentDefinition.prompts.spawnFinished,
          data: { event: "spawnFinished", ...workflow.childResult(id) } });
      }
    }
    stage(flow.state.status);
    return { runId: flow.state.runId, requestId: request.id, outcome: flow.state.status, storage: store.root };
  } catch (error) {
    abort();
    await Promise.allSettled([...conversations.values()].map(conversation => conversation.waitForIdle()));
    if (flow && flow.state.status === "running") {
      try { await flow.interrupt(error instanceof ContextCapacityError ? error.message : "Execution stopped; inspect records before explicit recovery. No automatic replay."); }
      catch { /* The last committed checkpoint remains authoritative. */ }
    }
    if (flow?.requiresRecovery) options.managed?.onStorageFailure();
    if (error instanceof AgentConfigurationError || error instanceof ModelConfigurationError || error instanceof ContextCapacityError) throw error;
    throw new Error("Agent run interrupted; inspect saved state. No automatic retry.", { cause: error });
  } finally {
    options.signal?.removeEventListener("abort", abort);
    await Promise.allSettled([...conversations.values()].map(conversation => conversation.close()));
    try { if (!options.managed) await registry.stop(); }
    finally { if (!options.managed && !flow?.requiresRecovery) await store.release(); }
  }
}
