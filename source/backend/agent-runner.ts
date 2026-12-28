import { setMaxListeners } from "node:events";
import { AgentWorkflow, coordinatorShutdown, finalAnswer, type WorkflowCheckpoint } from "./agent-workflow.ts";
import { readPersistedTurn } from "./pi-persistence.ts";
import { resolveWorkingDirectoryInstructions } from "./agent-prompts.ts";
import { HostAdapter, UnexpectedPiAbort, type HostConversation, type ScheduledExecution } from "./host-runner.ts";
import { childReturnedEvent, type LifecycleInput } from "./lifecycle-tools.ts";
import type { AgentConfiguration } from "./agent-config.ts";
import type { FrozenModel } from "./models.ts";
import type { HostPi } from "./host-models.ts";
import type { CoordinatorState, RequestRecord } from "./coordinator-state.ts";

const resumeAnswer: LifecycleInput = { event: 'restart', harness: true,
  message: { tools: [], text: 'Your goal status was recorded. Provide only your final answer.' } };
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
    // @relation(RF-SW-FLOOR-196, scope=range_start, role=Implementation)
    // A resumed run adopts the live configuration's spawn-time Pi resources —
    // the granted skill set and the instructions — for every agent that still
    // exists in it, so a resumed worker runs with the current skill grant and
    // guidance. The saved configuration keeps the structural fields (tool
    // grants, model binding, lifecycle prompts) that the verified session and
    // its bindings were established with. An agent the live configuration no
    // longer carries resumes with its saved definition.
    else for (const definition of config.agents) {
      const current = options.configuration.agents.find(agent => agent.id === definition.id);
      if (!current) continue;
      definition.skills = current.skills === undefined ? undefined : [...current.skills];
      definition.instructions = resolveWorkingDirectoryInstructions(current.instructions, cwd);
    }
    // @relation(RF-SW-FLOOR-196, scope=range_end)
    // @relation(RF-SW-FLOOR-183, scope=range_start, role=Implementation)
    // An intake override replaces the configured level for this run only; the
    // shared configuration and other requests keep their own levels.
    if (options.thinkingLevels !== undefined) for (const definition of config.agents) {
      const level = options.thinkingLevels[definition.id];
      if (level !== undefined) definition.thinkingLevel = level;
    }
    // @relation(RF-SW-FLOOR-183, scope=range_end)
    const workflow = flow = new AgentWorkflow(db, request, config, cwd, options.checkpoint);
    const rootId = workflow.rootId;
    // @relation(RF-SW-FLOOR-041, scope=line, role=Implementation)
    const host = new HostAdapter(options.pi, workflow, cwd, options.execution, options.models, options.checkBudget);
    const branches = new Map<string, AbortController>();
    const tasks = new Map<string, Promise<void>>();
    // @relation(RF-SW-FLOOR-195, scope=line, role=Implementation)
    const abortRetired = () => {
      for (const [id, branch] of branches) {
        if (["skipped", "interrupted"].includes(workflow.instance(id).status)) branch.abort();
      }
    };
    options.onControl?.({ workflow, skipUnstarted: abortRetired, interruptBranch: id => {
      branches.get(id)?.abort(new Error("Branch budget expired"));
      abortRetired();
    } });
    controller.signal.throwIfAborted();
    // Reserve a recovered running root's place before launching the rest of
    // the queue, but only after checking its saved grace deadline.
    if (workflow.instance(rootId).status !== "waiting" && !workflow.state.pending[rootId] &&
        !workflow.instance(rootId).waitingFor?.length) {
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
        if (["completed", "skipped", "interrupted"].includes(instance.status)) return;
        if (!definition) throw new Error("Missing saved agent definition");
        const reply = id === rootId ? workflow.state.reply : undefined;
        const sendReply = !instance.inferenceStarted ? reply : undefined;
        let resumeFile: string | undefined;
        let children = instance.status === "waiting" ? instance.waitingFor! : [];
        const verifySession = async () => {
          if (!instance.sessionId || !instance.sessionFile) throw new Error("Missing saved Pi session");
          const pending = workflow.state.pending[id];
          if (pending && pending.kind !== 'finish' && !instance.handoff) throw new Error("Unverified Pi handoff");
          const persisted = await readPersistedTurn(instance.sessionFile, instance.sessionId, cwd, true,
            instance.handoff, { v: 1, sessionId: instance.sessionId, runId: workflow.state.runId,
              requestId: request.id, agentId: id }, pending?.kind === "finish", instance.delivering,
              reply && instance.inferenceStarted ? reply.operationId : undefined,
              pending?.kind === 'finish' && pending.report === undefined ? pending.callId : undefined);
          if (reply && instance.inferenceStarted && !persisted.replyRecorded) {
            throw new Error('Could not verify the managed reply; it will not be replayed.');
          }
          options.checkBudget?.();
          branchSignal.throwIfAborted();
          resumeFile = instance.sessionFile;
          workflow.recoverDelivery(id, persisted.deliveryRecorded === true);
          return persisted.results;
        };
        const pending = workflow.state.pending[id];
        if (instance.sessionId) {
          try {
            const results = await verifySession();
            if (pending?.kind === 'finish' && pending.report === undefined && !finalAnswer(results.at(-1))) {
              // Only a verified status can resume the answer-only phase.
              workflow.verifyReceipt(id, pending.callId, results);
            } else if (pending || (!workflow.ownsGoal(id) && !sendReply && !children.length && !instance.waitingFor?.length && finalAnswer(results.at(-1)))) {
              children = workflow.settle(id, results);
              if (!children.length) { abortRetired(); return; }
            }
          } catch (error) {
            // Pi lazily creates its file. A worker that never started inference can be recreated.
            if (reply || (error as NodeJS.ErrnoException).code !== "ENOENT" || instance.inferenceStarted || pending) throw error;
          }
        }
        // @relation(RF-SW-FLOOR-013, scope=range_start, role=Implementation)
        const childPrompt = (results: ChildReport[], restarting = false): LifecycleInput => ({
          event: childReturnedEvent, harness: true, message: { tools: [], text: restarting ? `FLOOR restarted. ${restartAdvice}` : "" },
          data: { event: childReturnedEvent, ...(results.length === 1 ? results[0] : { children: results }) },
        });
        // @relation(RF-SW-FLOOR-013, scope=range_end)
        // @relation(RF-SW-FLOOR-189, scope=range_start, role=Implementation)
        /** Wake when any report is ready, but take the batch only after the
         * scheduler admits the parent. Reports can accumulate while it queues. */
        const launchChildren = (ids: string[]) => {
          for (const childId of ids) if (!tasks.has(childId)) {
            tasks.set(childId, runBranch(childId).catch(error => { stop(error); }));
          }
        };
        const deliverReports = (ids: string[], restarting: boolean) => {
          if (instance.status === 'running') {
            // Queue the parent before its new children, but never await the
            // next parent inference before starting independent child work.
            return async () => {
              const worker = conversation ?? await openConversation();
              const turn = worker.prompt(() => {
                const ready = workflow.deliverReady(id);
                if (ready) return childPrompt(ready, restarting);
                return { event: 'continue', harness: true, message: { tools: [], text: restarting ? restartAdvice : '' } };
              }, config.runtime.promptTimeoutMs);
              launchChildren(ids);
              return turn;
            };
          }
          launchChildren(ids);
          return async () => {
            for (;;) {
              branchSignal.throwIfAborted();
              const waiting = workflow.waitDelivery(id, branchSignal);
              if (workflow.hasReadyDelivery(id)) { waiting.cancel(); break; }
              await waiting;
            }
            const worker = conversation ?? await openConversation();
            return worker.prompt(() => {
              branchSignal.throwIfAborted();
              const results = workflow.deliverReady(id);
              if (!results) throw new Error("Child delivery found no outstanding child reports");
              return childPrompt(results, restarting);
            }, config.runtime.promptTimeoutMs);
          };
        };
        // @relation(RF-SW-FLOOR-189, scope=range_end)
        // @relation(RF-SW-FLOOR-013, scope=range_start, role=Implementation)
        const openConversation = async () => {
          if (id === rootId) await options.execution.initialSlot.acquire(branchSignal);
          const worker = await host.create({ ...definition, availableTools: definition.availableTools.filter(tool =>
            tool !== "agent_type_list" && (workflow.ownsGoal(id) || !["get_goal", "update_goal"].includes(tool))) }, `${id}-001`, {
            instanceId: id, resumeFile,
            reports: () => {
              const ready = workflow.deliverReady(id);
              return ready ? childPrompt(ready).data : undefined;
            },
            action: (sessionId, callId, name, args) => workflow.modelAction(id, sessionId, callId, name, args),
            yielded: () => !!workflow.state.pending[id],
          }, branchSignal);
          conversation = worker;
          conversations.add(worker);
          branchSignal.throwIfAborted();
          if (!instance.sessionId) workflow.startSession(id, worker.sessionId, worker.sessionFile);
          else if (!resumeFile) workflow.rebindUnstartedSession(id, worker.sessionFile);
          return worker;
        };
        // Abort a retired branch whether it's holding a provider seat or still queued.
        branch.signal.addEventListener("abort", () => { void conversation?.abort().catch(() => {}); }, { once: true });
        let delivery: (() => Promise<void>) | undefined;
        let prompt: LifecycleInput = sendReply ? { event: 'reply', replyOperationId: sendReply.operationId,
          message: { text: sendReply.message, tools: [] } } : resumeFile ? { event: "restart", harness: true, message: { tools: [],
          text: `FLOOR restarted. Continue the current assignment from the saved conversation. ${restartAdvice}` } }
          : { event: "firstPrompt", message: { text: instance.assignment, tools: [] } };
        if (pending?.kind === 'finish') {
          prompt = resumeAnswer;
        } else if (children.length || instance.waitingFor?.length) {
          if (!definition.availableTools.includes('wait_agent')) workflow.resumeDelivery(id);
          delivery = deliverReports(children.length ? children : instance.waitingFor!, true);
        }
        for (;;) {
          let messages: HostConversation["settlementMessages"];
          try {
            if (!delivery && prompt.event === "continue") {
              options.checkBudget?.();
              branchSignal.throwIfAborted();
              if (workflow.state.budget?.expiredAt !== undefined) throw new Error("Goal time bound expired during Pi abort recovery");
            }
            if (delivery) await delivery();
            else await (conversation ?? await openConversation()).prompt(() => {
              // Mark intent before handing the text to Pi. If a crash leaves no
              // verified reply in the transcript, fail closed rather than resend.
              if (prompt.event === 'reply') workflow.recordInference(id);
              return prompt;
            }, config.runtime.promptTimeoutMs);
            messages = conversation!.settlementMessages;
          } catch (error) {
            options.checkBudget?.();
            branchSignal.throwIfAborted();
            if (!(error instanceof UnexpectedPiAbort) || workflow.requiresRecovery) throw error;
            const alreadyRetried = !!instance.abortRecovery;
            const hasPending = !!workflow.state.pending[id];
            if (!hasPending && (instance.abortRecovery || workflow.state.budget?.expiredAt !== undefined)) throw error;
            if (!instance.abortRecovery) workflow.recordAbortRecovery(id);
            // Stop the old writer before verifying its history. The dispatcher
            // still owns the root slot, so only release its seat for a replacement.
            if (conversation) {
              await conversation.close(id === rootId);
              conversations.delete(conversation);
              conversation = undefined;
            }
            delivery = undefined;
            messages = await verifySession();
            const finishing = workflow.state.pending[id];
            if (finishing?.kind === 'finish' && finishing.report === undefined && !finalAnswer(messages.at(-1))) {
              workflow.verifyReceipt(id, finishing.callId, messages);
              if (alreadyRetried) throw error;
              prompt = resumeAnswer;
              continue;
            }
            if (!hasPending && (workflow.ownsGoal(id) || instance.waitingFor?.length || !finalAnswer(messages.at(-1)))) {
              prompt = { event: "continue", message: { text: "Please continue", tools: [] } };
              if (instance.waitingFor?.length) {
                if (!definition.availableTools.includes('wait_agent')) workflow.resumeDelivery(id);
                delivery = deliverReports(instance.waitingFor, false);
              }
              continue;
            }
          }
          options.checkBudget?.();
          branchSignal.throwIfAborted();
          const park = conversation?.shouldPark;
          const children = !workflow.state.pending[id] && (conversation?.endedWithText || park) && instance.waitingFor?.length
            ? workflow.parkForChildren(id) : workflow.settle(id, messages);
          if (park && children.length && instance.status === 'running') workflow.parkForChildren(id);
          if (!children.length) { abortRetired(); return; }
          // Every branch acquires its own seat; the waiting parent already released its lease.
          delivery = deliverReports(children, false);
        }
        // @relation(RF-SW-FLOOR-013, scope=range_end)
      } catch (error) {
        const settled = workflow.instance(id);
        if (["skipped", "interrupted"].includes(settled.status) || settled.result?.status === "timed_out") return;
        if (id !== rootId && settled.parentId && !branchSignal.aborted && !workflow.requiresRecovery && workflow.state.status === "running") {
          workflow.failBranch(id);
          abortRetired();
          return;
        }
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
    try { await runBranch(rootId); }
    finally { await Promise.allSettled(tasks.values()); }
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
