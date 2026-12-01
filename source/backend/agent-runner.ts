import { join } from "node:path";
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

/** Iterative depth-first dispatch: a parent waits in the same Pi session. */
export async function runAgentTree({ db, request, signal, ...options }: RunOptions) {
  const conversations = new Map<string, HostConversation>();
  const abort = () => {
    // @relation(RF-SW-FLOOR-008, scope=line, role=Implementation)
    for (const worker of conversations.values()) void worker.abort().catch(() => {});
  };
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
    const prompts = new Map<string, LifecycleInput>();
    while (workflow.state.status === "running") {
      signal.throwIfAborted();
      const id = workflow.state.activeAgentId!;
      const instance = workflow.instance(id);
      const definition = config.agents.find(agent => agent.id === instance.agent)!;
      // @relation(RF-SW-FLOOR-013, scope=range_start, role=Implementation)
      let conversation = conversations.get(id);
      if (!conversation) {
        conversation = await host.create(definition, `${id}-001`, {
          instanceId: id, lifecycle: definition.prompts,
          action: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args),
          injectedAction: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args, true),
          yielded: () => !!workflow.state.pending,
        });
        conversations.set(id, conversation);
        // @relation(RF-SW-FLOOR-013, scope=range_end)
        signal.throwIfAborted();
        workflow.startSession(id, conversation.sessionId);
      }
      const prompt = prompts.get(id) ?? { event: "firstPrompt" as const, message: { text: instance.assignment, tools: [] } };
      prompts.delete(id);
      await conversation.prompt(prompt, config.runtime.promptTimeoutMs);
      signal.throwIfAborted();
      // @relation(RF-SW-FLOOR-013, scope=range_start, role=Implementation)
      if (workflow.settle(id, conversation.lastMessage) === "assign") continue;
      await conversation.close(); conversations.delete(id);
      if (instance.parentId) {
        const parent = workflow.instance(instance.parentId);
        const parentDefinition = config.agents.find(agent => agent.id === parent.agent)!;
        prompts.set(parent.id, { event: "spawnFinished", message: parentDefinition.prompts.spawnFinished,
          data: { event: "spawnFinished", ...workflow.childResult(id) } });
      }
    }
    // @relation(RF-SW-FLOOR-013, scope=range_end)
  // @relation(RF-SW-FLOOR-037, scope=range_start, role=Implementation)
  } catch (error) {
    await Promise.allSettled([...conversations.values()].map(conversation => conversation.abort()));
    if (flow && !db.degraded) flow.interrupt();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    await Promise.allSettled([...conversations.values()].map(conversation => conversation.close()));
  }
  // @relation(RF-SW-FLOOR-037, scope=range_end)
}
