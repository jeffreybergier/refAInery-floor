import { join } from "node:path";
import { setMaxListeners } from "node:events";
import { AgentWorkflow } from "./agent-workflow.ts";
import { createWorkspace } from "./workspace.ts";
import { resolveWorkspaceInstructions } from "./agent-prompts.ts";
import { HostAdapter, type HostConversation, type ScheduledExecution } from "./host-runner.ts";
import type { LifecycleInput } from "./lifecycle-tools.ts";
import type { AgentConfiguration } from "./agent-config.ts";
import type { FrozenModel } from "./models.ts";
import type { HostPi } from "./host-models.ts";
import type { CoordinatorState, RequestRecord } from "./coordinator-state.ts";

export interface RunOptions {
  db: CoordinatorState; workspaceRoot: string; request: RequestRecord; configuration: AgentConfiguration;
  pi: HostPi; models: FrozenModel[]; signal: AbortSignal; execution: ScheduledExecution;
}

/** A parent waits in the same Pi session without a provider seat. */
export async function runAgentTree({ db, request, signal, ...options }: RunOptions) {
  const conversations = new Set<HostConversation>();
  const controller = new AbortController();
  // Each queued seat listens on this private signal until admission or cancellation.
  setMaxListeners(0, controller.signal);
  // One request listener for the tree, including branches that have not acquired seats yet.
  const stop = (reason: unknown) => {
    if (controller.signal.aborted) return;
    controller.abort(reason);
    // @relation(RF-SW-FLOOR-008, scope=line, role=Implementation)
    for (const worker of conversations) void worker.abort().catch(() => {});
  };
  const abort = () => stop(signal.reason);
  let flow: AgentWorkflow | undefined;
  signal.addEventListener("abort", abort);
  try {
    signal.throwIfAborted();
    // @relation(RF-SW-FLOOR-014, scope=line, role=Implementation)
    const config = structuredClone(options.configuration);
    // @relation(RF-SW-FLOOR-041, scope=range_start, role=Implementation)
    const workspace = join(options.workspaceRoot, request.id);
    await createWorkspace(workspace);
    // @relation(RF-SW-FLOOR-041, scope=range_end)
    signal.throwIfAborted();
    for (const definition of config.agents) definition.instructions = resolveWorkspaceInstructions(definition.instructions, workspace);
    const workflow = flow = new AgentWorkflow(db, request, config);
    // @relation(RF-SW-FLOOR-041, scope=line, role=Implementation)
    const host = new HostAdapter(options.pi, workflow, workspace, options.execution, options.models);
    const runBranch = async (id: string): Promise<void> => {
      let conversation: HostConversation | undefined;
      const branchSignal = controller.signal;
      try {
        branchSignal.throwIfAborted();
        const instance = workflow.instance(id);
        const definition = config.agents.find(agent => agent.id === instance.agent)!;
        // @relation(RF-SW-FLOOR-013, scope=range_start, role=Implementation)
        conversation = await host.create(definition, `${id}-001`, {
          instanceId: id, lifecycle: definition.prompts,
          action: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args),
          injectedAction: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args, true),
          yielded: () => !!workflow.state.pending[id],
        }, branchSignal);
        conversations.add(conversation);
        branchSignal.throwIfAborted();
        workflow.startSession(id, conversation.sessionId);
        let prompt: LifecycleInput = { event: "firstPrompt", message: { text: instance.assignment, tools: [] } };
        for (;;) {
          await conversation.prompt(prompt, config.runtime.promptTimeoutMs);
          branchSignal.throwIfAborted();
          const children = workflow.settle(id, conversation.settlementMessages);
          if (!children.length) return;
          // Every branch acquires its own seat; the waiting parent already released its lease.
          await Promise.allSettled(children.map(runBranch));
          branchSignal.throwIfAborted();
          const results = workflow.resume(id);
          prompt = { event: "spawnFinished", message: definition.prompts.spawnFinished,
            data: { event: "spawnFinished", ...(results.length === 1 ? results[0] : { children: results }) } };
        }
        // @relation(RF-SW-FLOOR-013, scope=range_end)
      } catch (error) {
        stop(error);
        throw error;
      } finally {
        if (conversation) {
          try { await conversation.close(); }
          catch (error) { stop(error); throw error; }
          finally { conversations.delete(conversation); }
        }
      }
    };
    await runBranch("agent-001");
  // @relation(RF-SW-FLOOR-037, scope=range_start, role=Implementation)
  } catch (error) {
    await Promise.allSettled([...conversations].map(conversation => conversation.abort()));
    if (flow && !db.degraded) flow.interrupt();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    await Promise.allSettled([...conversations].map(conversation => conversation.close()));
  }
  // @relation(RF-SW-FLOOR-037, scope=range_end)
}
