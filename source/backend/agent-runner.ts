import { setMaxListeners } from "node:events";
import { AgentWorkflow, coordinatorShutdown, type WorkflowCheckpoint } from "./agent-workflow.ts";
import { readPersistedTurn } from "./pi-persistence.ts";
import { resolveWorkingDirectoryInstructions } from "./agent-prompts.ts";
import { HostAdapter, UnexpectedPiAbort, type HostConversation, type ScheduledExecution } from "./host-runner.ts";
import { childReturnedEvent, type LifecycleInput } from "./lifecycle-tools.ts";
import type { AgentConfiguration } from "./agent-config.ts";
import type { FrozenModel } from "./models.ts";
import type { HostPi } from "./host-models.ts";
import type { CoordinatorState, RequestRecord } from "./coordinator-state.ts";

const restartAdvice = "An unfinished tool may already have had side effects; inspect the current state before repeating it.";
/** One delivered child report, as shaped by AgentWorkflow.childResult. */
type ChildReport = NonNullable<ReturnType<AgentWorkflow["deliverReady"]>>[number];

export interface RunOptions {
  db: CoordinatorState; request: RequestRecord; configuration: AgentConfiguration;
  pi: HostPi; models: FrozenModel[]; signal: AbortSignal; execution: ScheduledExecution; checkpoint?: WorkflowCheckpoint;
  onControl?: (control: { workflow: AgentWorkflow; skipUnstarted: () => void; interruptBranch: (id: string) => void }) => void;
  checkBudget?: () => void;
  // @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
  /** Intake-selected thinking level overrides, keyed by agent kind. */
  thinkingLevels?: Record<string, string>;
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
    // @relation(RF-SW-FLOOR-183, scope=range_start, role=Implementation)
    // An intake override replaces the configured level for this run only; the
    // shared configuration and other requests keep their own levels.
    if (options.thinkingLevels !== undefined) for (const definition of config.agents) {
      const level = options.thinkingLevels[definition.id];
      if (level !== undefined) definition.thinkingLevel = level;
    }
    // @relation(RF-SW-FLOOR-183, scope=range_end)
    const workflow = flow = new AgentWorkflow(db, request, config, cwd, options.checkpoint);
    // @relation(RF-SW-FLOOR-041, scope=line, role=Implementation)
    const host = new HostAdapter(options.pi, workflow, cwd, options.execution, options.models, options.checkBudget);
    const branches = new Map<string, AbortController>();
    options.onControl?.({ workflow, skipUnstarted: () => {
      for (const [id, branch] of branches) if (workflow.instance(id).status === "skipped") branch.abort();
    }, interruptBranch: id => { branches.get(id)?.abort(new Error("Branch budget expired")); } });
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
        const verifySession = async () => {
          if (!instance.sessionId || !instance.sessionFile) throw new Error("Missing saved Pi session");
          const pending = workflow.state.pending[id];
          if (pending?.kind === "assign" && !instance.handoff) throw new Error("Unverified Pi handoff");
          const persisted = await readPersistedTurn(instance.sessionFile, instance.sessionId, cwd, true,
            instance.handoff, { v: 1, sessionId: instance.sessionId, runId: workflow.state.runId,
              requestId: request.id, agentId: id }, pending?.kind === "finish");
          options.checkBudget?.();
          branchSignal.throwIfAborted();
          resumeFile = instance.sessionFile;
          return persisted.results;
        };
        const pending = workflow.state.pending[id];
        if (instance.sessionId) {
          try {
            const results = await verifySession();
            if (pending) {
              children = workflow.settle(id, results);
              if (!children.length) return;
            }
          } catch (error) {
            // Pi lazily creates its file. A worker that never started inference can be recreated.
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || instance.inferenceStarted || pending) throw error;
          }
        }
        // @relation(RF-SW-FLOOR-013, scope=range_start, role=Implementation)
        // The configured `spawnFinished` prompt slot is the guidance text for an
        // `agent_returned` wake-up; the event name is what the model and the
        // harness see. One wake-up carries every report that is ready at that
        // moment, in spawn order, so a batch never wakes the parent repeatedly.
        const childPrompt = (results: ChildReport[], restarting = false): LifecycleInput => ({
          event: childReturnedEvent, message: restarting ? { ...definition.prompts.spawnFinished,
            text: `FLOOR restarted. ${definition.prompts.spawnFinished.text || "Continue with the saved child reports."} ${restartAdvice}` }
            : definition.prompts.spawnFinished,
          data: { event: childReturnedEvent, ...(results.length === 1 ? results[0] : { children: results }) },
        });
        // @relation(RF-SW-FLOOR-013, scope=range_end)
        const launched = new Set<string>();
        const childTasks = new Map<string, Promise<void>>();
        const launchChildren = (ids: string[]) => {
          for (const childId of ids) if (!launched.has(childId)) {
            launched.add(childId);
            childTasks.set(childId, runBranch(childId).catch(() => {})); // failures stop the tree via stop()
          }
        };
        // A parent may submit while siblings are still running; their branches
        // finish and record their reports before this one returns.
        const drainChildren = async () => { await Promise.allSettled([...childTasks.values()]); };
        // @relation(RF-SW-FLOOR-189, scope=range_start, role=Implementation)
        /** Launch the owed children, then resume with the first batch of reports
         * that arrives. There is no whole-batch barrier: a parent that finishes
         * early simply stops collecting, and drainChildren() still joins it. */
        const deliverReports = async (ids: string[], restarting: boolean): Promise<LifecycleInput> => {
          launchChildren(ids);
          for (;;) {
            branchSignal.throwIfAborted();
            // Register the waiter before checking state: a child settling in
            // between must wake this loop, not slip past it.
            const waiting = workflow.waitDelivery(id, branchSignal);
            const results = workflow.deliverReady(id);
            if (results) { waiting.cancel(); return childPrompt(results, restarting); }
            const outstanding = (workflow.instance(id).waitingFor ?? [])
              .filter(childId => !["completed", "skipped"].includes(workflow.instance(childId).status));
            if (!outstanding.length) { waiting.cancel(); throw new Error("Child delivery found no outstanding child reports"); }
            await waiting;
          }
        };
        // @relation(RF-SW-FLOOR-189, scope=range_end)
        let prompt: LifecycleInput;
        if (children.length) {
          prompt = await deliverReports(children, true);
        } else if (instance.waitingFor) {
          // Recovered between deliveries: the queue is durable, so replay the
          // undelivered reports instead of dropping them.
          workflow.resumeDelivery(id);
          prompt = await deliverReports(instance.waitingFor, true);
        } else if (resumeFile) {
          prompt = { event: "restart", message: { tools: [],
            text: `FLOOR restarted. Continue the current assignment from the saved conversation. ${restartAdvice}` } };
        } else {
          prompt = { event: "firstPrompt", message: { text: instance.assignment, tools: [] } };
        }
        // @relation(RF-SW-FLOOR-013, scope=range_start, role=Implementation)
        const openConversation = async () => {
          if (id === "agent-001") await options.execution.initialSlot.acquire(branchSignal);
          const worker = await host.create(definition, `${id}-001`, {
            instanceId: id, lifecycle: definition.prompts, resumeFile,
            action: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args),
            injectedAction: (sessionId, callId, name, args) => workflow.action(id, sessionId, callId, name, args, true),
            yielded: () => !!workflow.state.pending[id],
          }, branchSignal);
          conversation = worker;
          conversations.add(worker);
          branchSignal.throwIfAborted();
          if (!instance.sessionId) workflow.startSession(id, worker.sessionId, worker.sessionFile);
          else if (!resumeFile) workflow.rebindUnstartedSession(id, worker.sessionFile);
          return worker;
        };
        // Only never-started branches are individually aborted; a queue or startup
        // race cannot let one begin inference after its skip was committed.
        branch.signal.addEventListener("abort", () => { void conversation?.abort().catch(() => {}); }, { once: true });
        for (;;) {
          const worker = conversation ?? await openConversation();
          let messages = worker.settlementMessages;
          try {
            if (prompt.event === "continue") {
              options.checkBudget?.();
              branchSignal.throwIfAborted();
              if (workflow.state.budget?.expiredAt !== undefined) throw new Error("Goal time bound expired during Pi abort recovery");
            }
            await worker.prompt(prompt, config.runtime.promptTimeoutMs);
            messages = worker.settlementMessages;
          } catch (error) {
            options.checkBudget?.();
            branchSignal.throwIfAborted();
            if (!(error instanceof UnexpectedPiAbort) || workflow.requiresRecovery) throw error;
            const hasPending = !!workflow.state.pending[id];
            if (!hasPending && (instance.abortRecovery || workflow.state.budget?.expiredAt !== undefined)) throw error;
            if (!instance.abortRecovery) workflow.recordAbortRecovery(id);
            // Stop the old writer before verifying its history. The dispatcher
            // still owns the root slot, so only release its seat for a replacement.
            await worker.close(id === "agent-001");
            conversations.delete(worker);
            conversation = undefined;
            messages = await verifySession();
            if (!hasPending) {
              prompt = { event: "continue", message: { text: "Please continue", tools: [] } };
              continue;
            }
          }
          options.checkBudget?.();
          branchSignal.throwIfAborted();
          const children = workflow.settle(id, messages);
          if (!children.length) { await drainChildren(); return; }
          // Every branch acquires its own seat; the waiting parent already released its lease.
          prompt = await deliverReports(children, false);
        }
        // @relation(RF-SW-FLOOR-013, scope=range_end)
      } catch (error) {
        const settled = workflow.instance(id);
        if (settled.status === "skipped") return;
        // A branch-budget expiry ends only this branch; the timed_out report
        // reaches the parent through the normal delivery path.
        if (settled.status === "completed" && settled.result?.status === "timed_out") return;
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
