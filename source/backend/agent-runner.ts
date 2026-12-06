import { setMaxListeners } from "node:events";
import { AgentWorkflow, coordinatorShutdown, type WorkflowCheckpoint } from "./agent-workflow.ts";
import { readPersistedTurn } from "./pi-persistence.ts";
import { resolveWorkingDirectoryInstructions } from "./agent-prompts.ts";
import { HostAdapter, type HostConversation, type ScheduledExecution } from "./host-runner.ts";
import type { LifecycleInput } from "./lifecycle-tools.ts";
import type { AgentConfiguration } from "./agent-config.ts";
import type { FrozenModel } from "./models.ts";
import type { HostPi } from "./host-models.ts";
import type { CoordinatorState, RequestRecord } from "./coordinator-state.ts";

const restartAdvice = "An unfinished tool may already have had side effects; inspect the current state before repeating it.";

export interface RunOptions {
  db: CoordinatorState; request: RequestRecord; configuration: AgentConfiguration;
  pi: HostPi; models: FrozenModel[]; signal: AbortSignal; execution: ScheduledExecution; checkpoint?: WorkflowCheckpoint;
  onControl?: (control: { workflow: AgentWorkflow; skipUnstarted: () => void }) => void;
  checkBudget?: () => void;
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
    const saved = options.checkpoint?.recovery;
    const config = saved?.configuration ?? structuredClone(options.configuration);
    const cwd = saved?.cwd ?? options.pi.defaultWorkingDirectory;
    if (!saved) for (const definition of config.agents) {
      definition.instructions = resolveWorkingDirectoryInstructions(definition.instructions, cwd);
    }
    const workflow = flow = new AgentWorkflow(db, request, config, cwd, options.checkpoint);
    // @relation(RF-SW-FLOOR-041, scope=line, role=Implementation)
    const host = new HostAdapter(options.pi, workflow, cwd, options.execution, options.models, options.checkBudget);
    const branches = new Map<string, AbortController>();
    options.onControl?.({ workflow, skipUnstarted: () => {
      for (const [id, branch] of branches) if (workflow.instance(id).status === "skipped") branch.abort();
    } });
    controller.signal.throwIfAborted();
    // Reserve a recovered running root's place before launching the rest of
    // the queue, but only after checking its saved grace deadline.
    if (workflow.instance("agent-001").status !== "waiting" && !workflow.state.pending["agent-001"]) {
      await options.execution.initialSlot.acquire(controller.signal);
    }
    const runBranch = async (id: string): Promise<void> => {
      let conversation: HostConversation | undefined;
      const branch = new AbortController();
      branches.set(id, branch);
      const branchSignal = AbortSignal.any([controller.signal, branch.signal]);
      try {
        branchSignal.throwIfAborted();
        const instance = workflow.instance(id);
        const definition = config.agents.find(agent => agent.id === instance.agent)!;
        if (instance.status === "completed" || instance.status === "skipped") return;
        if (!definition) throw new Error("Missing saved agent definition");
        let resumeFile: string | undefined;
        let children = instance.status === "waiting" ? instance.waitingFor! : [];
        const pending = workflow.state.pending[id];
        if (instance.sessionId) {
          if (!instance.sessionFile) throw new Error("Missing saved Pi session path");
          try {
            const persisted = await readPersistedTurn(instance.sessionFile, instance.sessionId, cwd, true,
              instance.handoff, { v: 1, sessionId: instance.sessionId, runId: workflow.state.runId,
                requestId: request.id, agentId: id });
            branchSignal.throwIfAborted();
            resumeFile = instance.sessionFile;
            if (pending) {
              if (pending.kind === "assign" && !instance.handoff) throw new Error("Unverified Pi handoff");
              options.checkBudget?.();
              branchSignal.throwIfAborted();
              children = workflow.settle(id, persisted.results);
              if (!children.length) return;
            }
          } catch (error) {
            // Pi lazily creates its file. A worker that never started inference can be recreated.
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || instance.inferenceStarted || pending) throw error;
          }
        }
        const runChildren = async (ids: string[]) => {
          await Promise.allSettled(ids.map(runBranch));
          branchSignal.throwIfAborted();
        };
        const childPrompt = (results: ReturnType<AgentWorkflow["resume"]>, restarting = false): LifecycleInput => ({
          event: "spawnFinished", message: restarting ? { ...definition.prompts.spawnFinished,
            text: `FLOOR restarted. ${definition.prompts.spawnFinished.text || "Continue with the saved child reports."} ${restartAdvice}` }
            : definition.prompts.spawnFinished,
          data: { event: "spawnFinished", ...(results.length === 1 ? results[0] : { children: results }) },
        });
        let prompt: LifecycleInput;
        if (children.length) {
          await runChildren(children);
          prompt = childPrompt(workflow.resume(id), true);
        } else if (instance.waitingFor) {
          prompt = childPrompt(instance.waitingFor.map(childId => workflow.childResult(childId)), true);
        } else if (resumeFile) {
          prompt = { event: "restart", message: { tools: [],
            text: `FLOOR restarted. Continue the current assignment from the saved conversation. ${restartAdvice}` } };
        } else {
          prompt = { event: "firstPrompt", message: { text: instance.assignment, tools: [] } };
        }
        // @relation(RF-SW-FLOOR-013, scope=range_start, role=Implementation)
        if (id === "agent-001") await options.execution.initialSlot.acquire(branchSignal);
        conversation = await host.create(definition, `${id}-001`, {
          instanceId: id, lifecycle: definition.prompts, resumeFile,
          action: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args),
          injectedAction: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args, true),
          yielded: () => !!workflow.state.pending[id],
        }, branchSignal);
        conversations.add(conversation);
        // Only never-started branches are individually aborted; a queue or startup
        // race cannot let one begin inference after its skip was committed.
        if (branch.signal.aborted) return;
        const skip = () => { void conversation?.abort().catch(() => {}); };
        branch.signal.addEventListener("abort", skip, { once: true });
        branchSignal.throwIfAborted();
        if (!instance.sessionId) workflow.startSession(id, conversation.sessionId, conversation.sessionFile);
        else if (!resumeFile) workflow.rebindUnstartedSession(id, conversation.sessionFile);
        for (;;) {
          await conversation.prompt(prompt, config.runtime.promptTimeoutMs);
          options.checkBudget?.();
          branchSignal.throwIfAborted();
          const children = workflow.settle(id, conversation.settlementMessages);
          if (!children.length) return;
          // Every branch acquires its own seat; the waiting parent already released its lease.
          await runChildren(children);
          prompt = childPrompt(workflow.resume(id));
        }
        // @relation(RF-SW-FLOOR-013, scope=range_end)
      } catch (error) {
        if (workflow.instance(id).status === "skipped") return;
        stop(error);
        throw error;
      } finally {
        branches.delete(id);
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
    if (flow && !db.degraded && (signal.reason !== coordinatorShutdown || db.get(request.id)?.cancelRequested)) flow.interrupt();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    await Promise.allSettled([...conversations].map(conversation => conversation.close()));
  }
  // @relation(RF-SW-FLOOR-037, scope=range_end)
}
