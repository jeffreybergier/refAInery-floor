import { join } from "node:path";
import { identity, type Store } from "./storage.ts";
import { AgentWorkflow } from "./agent-workflow.ts";
import { createWorkspace } from "./workspace.ts";
import { resolveWorkspaceInstructions } from "./agent-prompts.ts";
import { HostAdapter, sourceExtension, type HostConversation, type ScheduledExecution } from "./host-runner.ts";
import type { LifecycleInput } from "./lifecycle-tools.ts";
import type { AgentConfiguration } from "./agent-config.ts";
import type { FrozenModel } from "./models.ts";
import type { GitPublisher } from "./git-publisher.ts";
import type { HostPi } from "./host-models.ts";
import type { RequestRecord } from "./workflow.ts";

export interface RunOptions {
  store: Store; workspaceRoot: string; request: RequestRecord; configuration: AgentConfiguration;
  pi: HostPi; models: FrozenModel[]; publisher: GitPublisher; signal: AbortSignal; execution: ScheduledExecution;
  onStorageFailure: () => void; onAccepted: (runId: string) => Promise<void>;
}

/** Iterative depth-first dispatch: a parent waits in the same Pi session. */
export async function runAgentTree(options: RunOptions) {
  const { store, request, publisher, signal } = options;
  const conversations = new Map<string, HostConversation>();
  const abort = () => {
    for (const worker of conversations.values()) void worker.abort().catch(() => {});
  };
  const checkCancelled = () => { if (signal.aborted) throw new Error("Cancelled"); };
  let flow: AgentWorkflow | undefined;
  signal.addEventListener("abort", abort);
  try {
    checkCancelled();
    const config = structuredClone(options.configuration);
    const workspace = join(options.workspaceRoot, request.id);
    await createWorkspace(workspace);
    for (const definition of config.agents) definition.instructions = resolveWorkspaceInstructions(definition.instructions, workspace);
    const extensions = await Promise.all(["workflow", "skills", "host-pi"].map(sourceExtension));
    const workflow = flow = new AgentWorkflow(store, request, { ...config, id: identity("config"),
      extensions, piVersion: options.pi.version, models: options.models }, workspace);
    await workflow.save();
    for (const extension of extensions) await store.document(`${workflow.prefix}/config/extensions/${extension.name}.ts`, extension.code);
    workflow.publishCheckpoint = async () => {
      const paths = [`requests/${request.id}.json`, `${workflow.prefix}/workflow.jsonl`, `${workflow.prefix}/config/frozen.json`,
        ...extensions.map(extension => `${workflow.prefix}/config/extensions/${extension.name}.ts`),
        ...[...workflow.publications.values()].map(session => `${workflow.prefix}/${session.path}`)];
      await publisher.publish(paths.map(path => ({ path, source: store.path(path) })),
        `chore(storage): ${workflow.state.runId} checkpoint ${workflow.state.number} ${workflow.state.phase}`);
    };
    await workflow.publishCheckpoint();
    await workflow.journal.append("execution", { mode: "host-pi-rpc", tools: "pi-built-in", workspace });
    await options.onAccepted(workflow.state.runId);
    const host = new HostAdapter(options.pi, store, workflow, workspace, options.execution);
    const prompts = new Map<string, LifecycleInput>();
    while (workflow.state.status === "running") {
      checkCancelled();
      const id = workflow.state.activeAgentId!;
      const instance = workflow.instance(id);
      const definition = config.agents.find(agent => agent.id === instance.agent)!;
      let conversation = conversations.get(id);
      if (!conversation) {
        conversation = await host.create(definition, `${id}-001`, {
          instanceId: id, lifecycle: definition.prompts,
          action: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args),
          injectedAction: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args, true),
          yielded: () => !!workflow.state.pendingAction,
        });
        conversations.set(id, conversation);
        checkCancelled();
        await workflow.startSession(id, conversation.sessionId, conversation.path);
      }
      // The assigned goal is the first user message; each prompted phase has
      // its own deadline, excluding time spent waiting for provider capacity.
      const prompt = prompts.get(id) ?? { event: "firstPrompt" as const,
        message: { text: instance.assignment, tools: [] } };
      prompts.delete(id);
      await conversation.prompt(prompt, config.runtime.promptTimeoutMs);
      checkCancelled();
      const pending = workflow.state.pendingAction;
      if (!await conversation.persist()) throw new Error("Agent session missing");
      if (!pending) throw new Error("Agent stopped without submitting its goal report");
      const action = pending.kind === "assign" ? "spawn_agent" : "update_goal";
      const acknowledgment = conversation.lastMessage;
      const receipt = workflow.state.receipts[`${conversation.sessionId}:${acknowledgment?.toolCallId}`];
      if (acknowledgment?.role !== "toolResult" || acknowledgment.toolName !== action || acknowledgment.isError ||
          receipt?.action !== action || JSON.stringify(acknowledgment.details) !== JSON.stringify(receipt.result)) {
        throw new Error("Workflow action was not acknowledged by its tool result");
      }
      if (pending.kind === "assign") { await workflow.dispatch(); continue; }
      await workflow.settleSubmission(id);
      await host.dispose(conversation); conversations.delete(id);
      if (workflow.state.status !== "running") break;
      if (instance.parentId) {
        const parent = workflow.instance(instance.parentId);
        const parentDefinition = config.agents.find(agent => agent.id === parent.agent)!;
        prompts.set(parent.id, { event: "spawnFinished", message: parentDefinition.prompts.spawnFinished,
          data: { event: "spawnFinished", ...workflow.childResult(id) } });
      }
    }
    return { runId: workflow.state.runId, outcome: workflow.state.status };
  } catch (error) {
    await Promise.allSettled([...conversations.values()].map(conversation => conversation.abort()));
    if (flow?.state.status === "running") {
      try { await flow.interrupt("Execution stopped; inspect records before explicit recovery. No automatic replay."); }
      catch { /* The last committed checkpoint remains authoritative. */ }
    }
    if (flow?.requiresRecovery) options.onStorageFailure();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    await Promise.allSettled([...conversations.values()].map(conversation => conversation.close()));
  }
}
