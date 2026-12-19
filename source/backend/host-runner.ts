import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { identity } from "./storage.ts";
import { readPersistedTurn } from "./pi-persistence.ts";
import { PiRpc } from "./pi-rpc.ts";
import { listenForWorker } from "./pi-worker-protocol.ts";
import { hostResourceFlags, type HostPi } from "./host-models.ts";
import { listProfileSkills, skillFlags } from "./pi-skills.ts";
import { modelBinding } from "./models.ts";
import { childReturnedEvent, hasMessage, lifecycleTools, type LifecycleInput, type LifecyclePrompts } from "./lifecycle-tools.ts";
import type { ExecutionSlot, Priority, ProviderScheduler } from "./scheduler.ts";
import type { AgentDefinition } from "./agent-config.ts";
import type { AgentWorkflow, PersistedMessage } from "./agent-workflow.ts";
import type { FrozenModel } from "./models.ts";
import type { HostWorkerOptions } from "../extensions/host-pi.ts";

type BoundAction = (sessionId: string, callId: string, name: string, args: Record<string, unknown>) => Promise<unknown>;
interface AgentSessionBinding {
  instanceId: string;
  lifecycle: LifecyclePrompts;
  action: BoundAction;
  injectedAction: BoundAction;
  yielded: () => boolean;
  resumeFile?: string;
}
export interface ScheduledExecution { scheduler: ProviderScheduler; priority: Priority; initialSlot: ExecutionSlot }
const extension = fileURLToPath(new URL("../extensions/host-pi.ts", import.meta.url));
interface SessionState { sessionId: string; sessionFile: string; model?: { provider: string; id: string; contextWindow: number } }

/** Pi owns the session file; the coordinator only verifies persisted results. */
export class HostAdapter {
  private pi: HostPi;
  private workflow: AgentWorkflow;
  private workspace: string;
  private execution: ScheduledExecution;
  private models: FrozenModel[];
  private checkBudget: () => void;
  constructor(pi: HostPi, workflow: AgentWorkflow, workspace: string, execution: ScheduledExecution, models: FrozenModel[],
    checkBudget = () => {}) {
    this.pi = pi; this.workflow = workflow; this.workspace = workspace; this.execution = execution; this.models = models;
    this.checkBudget = checkBudget;
  }
  async create(agent: AgentDefinition, name: string, binding: AgentSessionBinding, signal?: AbortSignal) {
    // @relation(RF-SW-FLOOR-073, scope=range_start, role=Implementation)
    const chosen = modelBinding(agent.model, this.pi.defaultModel);
    const model = this.models.find(m => m.provider === chosen.provider && m.modelId === chosen.model)!;
    const rootId = this.workflow.rootId ?? 'agent-001';
    const slot = binding.instanceId === rootId
      ? this.execution.initialSlot : this.execution.scheduler.session({ requestId: this.workflow.state.requestId,
        agentId: binding.instanceId, provider: model.provider, model: model.modelId, priority: this.execution.priority });
    let tmp: string | undefined;
    const instance = this.workflow.instance(binding.instanceId);
    const sessionId = instance.sessionId ?? `${this.workflow.state.runId}-${name}`;
    let ready = false;
    let worker: HostConversation | undefined;
    let server: Awaited<ReturnType<typeof listenForWorker>> | undefined;
    let rpc: PiRpc | undefined;
    const abortStartup = () => { void rpc?.close(true).catch(() => {}); };
    signal?.addEventListener("abort", abortStartup, { once: true });
    try {
      // Queue children before starting their processes; queued siblings need no Pi worker.
      if (binding.instanceId !== rootId) await slot.acquire(signal);
      signal?.throwIfAborted();
      // @relation(RF-SW-FLOOR-082, scope=range_start, role=Implementation)
      tmp = await mkdtemp(join(tmpdir(), "refainery-pi-"));
      const socket = join(tmp, "worker.sock");
      const file = join(tmp, "worker.json"), instructions = join(tmp, "instructions.md");
      const options: HostWorkerOptions = { socket, agent,
        provenance: { v: 1, sessionId, runId: this.workflow.state.runId,
          requestId: this.workflow.state.requestId, agentId: binding.instanceId },
        guidance: this.workflow.configuration.guidance, resumed: binding.resumeFile !== undefined };
      await writeFile(file, JSON.stringify(options), { mode: 0o600 });
      await writeFile(instructions, agent.instructions, { mode: 0o600 });
      // @relation(RF-SW-FLOOR-082, scope=range_end)
      const expected = JSON.stringify([...agent.availableTools].sort());
      server = await listenForWorker(socket, async request => {
        if (request.type === "ready" && !ready) {
          if (request.sessionId !== sessionId || !Array.isArray(request.activeTools) ||
              JSON.stringify([...request.activeTools].sort()) !== expected) throw new Error("Unexpected host Pi worker loadout");
          ready = true; return;
        }
        // @relation(RF-SW-FLOOR-082, scope=range_start, role=Implementation)
        if (!ready || !worker) throw new Error("Pi worker is not initialized");
        if (["phase", "steering", "steeringContext", "tool"].includes(request.type)) this.checkBudget();
        if (request.type === "phase") return worker.startPhase();
        // @relation(RF-SW-FLOOR-179, scope=range_start, role=Implementation)
        if (request.type === "steering" || request.type === "steeringContext") {
          worker.assertActive();
          if (request.type === "steering") {
            const root = this.workflow.budgetNotice();
            const branch = this.workflow.branchNotice(binding.instanceId);
            const budgetNotice = root && branch ? { sequence: `${root.sequence}|${branch.sequence}`, text: `${root.text}\n\n${branch.text}` }
              : root ?? branch;
            return { instructions: this.workflow.instructions(binding.instanceId), budgetNotice };
          }
          if (!Array.isArray(request.operations) || !request.operations.every(id => typeof id === "string")) {
            throw new Error("Invalid steering acknowledgement");
          }
          this.workflow.confirmSteering(binding.instanceId, request.operations as string[]);
          return;
        }
        // @relation(RF-SW-FLOOR-179, scope=range_end)
        if (request.type === "handoff" && typeof request.assistantEntryId === "string" && request.assistantEntryId &&
            typeof request.controlledAbort === "boolean") {
          worker.stageHandoff(request.assistantEntryId, request.controlledAbort); return;
        }
        if (request.type === "tool" && typeof request.callId === "string" && typeof request.name === "string" &&
            request.args && typeof request.args === "object" && !Array.isArray(request.args)) {
          worker.assertActive();
          try { return await binding.action(sessionId, request.callId, request.name, request.args as Record<string, unknown>); }
          catch (error) {
            if (this.workflow.requiresRecovery) void worker.abort().catch(() => {});
            throw error;
          }
        }
        throw new Error("Unknown worker request");
        // @relation(RF-SW-FLOOR-082, scope=range_end)
      });
      signal?.throwIfAborted();
      // An explicit skill grant closes the set; an undefined grant keeps the profile default.
      const skills = agent.skills === undefined ? [] : skillFlags(agent.skills, await listProfileSkills());
      signal?.throwIfAborted();
      rpc = new PiRpc(this.pi.executable, [...hostResourceFlags, ...skills,
        "--provider", model.provider, "--model", model.modelId,
        // @relation(RF-SW-FLOOR-183, scope=range_start, role=Implementation)
        // The effective level (intake override or agent configuration) starts the session;
        // Pi clamps it to the model's capabilities.
        ...(agent.thinkingLevel === undefined ? [] : ["--thinking", agent.thinkingLevel]),
        // @relation(RF-SW-FLOOR-183, scope=range_end)
        ...(binding.resumeFile ? ["--session", binding.resumeFile] : ["--session-id", sessionId,
          "--name", `refAInery · ${agent.name} · ${this.workflow.state.requestId} · ${name}`]),
        ...(agent.instructions.trim() ? ["--append-system-prompt", instructions] : []),
        ...(agent.availableTools.length ? ["--tools", agent.availableTools.join(",")] : ["--no-tools"]),
        "-e", extension], this.workspace, { ...this.pi.env, REFAINERY_FLOOR: "1", REFAINERY_WORKER_FILE: file }, this.workflow.workerLock);
      const state = await rpc.command<SessionState>("get_state");
      signal?.throwIfAborted();
      if (!ready || state.sessionId !== sessionId || typeof state.sessionFile !== "string" || !isAbsolute(state.sessionFile) ||
          (binding.resumeFile !== undefined && state.sessionFile !== binding.resumeFile) ||
          state.model?.provider !== model.provider || state.model.id !== model.modelId || state.model.contextWindow !== model.contextWindow) {
        throw new Error("Host Pi did not load the expected session, tools, or model");
      }
      await rpc.command("set_auto_retry", { enabled: false });
      signal?.throwIfAborted();
      worker = new HostConversation(this.workflow, this.workspace, state.sessionFile, sessionId, binding, rpc, server, tmp, slot,
        this.checkBudget);
      return worker;
      // @relation(RF-SW-FLOOR-073, scope=range_end)
    } catch (error) {
      // @relation(RF-SW-FLOOR-072, scope=range_start, role=Implementation)
      slot.close();
      await rpc?.close(true);
      await server?.close();
      if (tmp) await rm(tmp, { recursive: true, force: true });
      // @relation(RF-SW-FLOOR-072, scope=range_end)
      throw error;
    } finally { signal?.removeEventListener("abort", abortStartup); }
  }
}

export class UnexpectedPiAbort extends Error {
  constructor() { super("Pi aborted unexpectedly"); }
}

export class HostConversation {
  private last?: PersistedMessage;
  private handoff?: { assistantEntryId: string; controlledAbort: boolean };
  private settled: readonly PersistedMessage[] = [];
  private aborting?: Promise<void>;
  private phase?: LifecycleInput;
  private first = true;
  private active = false;
  private controller = new AbortController();
  private flow: AgentWorkflow;
  private workspace: string;
  readonly sessionFile: string;
  readonly sessionId: string;
  private binding: AgentSessionBinding;
  private rpc: PiRpc;
  private server: Awaited<ReturnType<typeof listenForWorker>>;
  private tmp: string;
  private slot: ExecutionSlot;
  private checkBudget: () => void;
  constructor(flow: AgentWorkflow, workspace: string, sessionFile: string, sessionId: string, binding: AgentSessionBinding,
    rpc: PiRpc, server: Awaited<ReturnType<typeof listenForWorker>>, tmp: string, slot: ExecutionSlot, checkBudget = () => {}) {
    this.flow = flow; this.workspace = workspace; this.sessionFile = sessionFile;
    this.sessionId = sessionId; this.binding = binding;
    this.rpc = rpc; this.server = server; this.tmp = tmp; this.slot = slot; this.checkBudget = checkBudget;
    this.first = !binding.resumeFile;
  }
  get settlementMessages() { return this.settled; }
  get endedWithText() { return this.last?.role === "assistant" && this.last.stopReason === "stop"; }
  stageHandoff(assistantEntryId: string, controlledAbort: boolean) {
    this.assertActive();
    if (this.handoff || !this.binding.yielded()) throw new Error("Unexpected Pi handoff");
    this.flow.recordHandoff(this.binding.instanceId, assistantEntryId);
    this.handoff = { assistantEntryId, controlledAbort };
  }
  assertActive() {
    // @relation(RF-SW-FLOOR-082, scope=line, role=Implementation)
    if (!this.active || this.controller.signal.aborted || this.flow.requiresRecovery) throw new Error("Pi worker is not active");
  }
  // @relation(RF-SW-FLOOR-074, scope=range_start, role=Implementation)
  async startPhase() {
    this.assertActive();
    if (!this.phase) throw new Error("No pending Pi workflow phase");
    const phase = this.phase;
    this.phase = undefined;
    this.flow.recordInference(this.binding.instanceId);
    const scope = this.flow.configuration;
    const tools = lifecycleTools((id, name, args) => {
      this.assertActive();
      return this.binding.injectedAction(this.sessionId, id, name, args);
    });
    const harnessPrompt = phase.harness ? phase.message.text : undefined;
    const text: string[] = harnessPrompt === undefined ? [] : [harnessPrompt];
    if (phase.event === 'reply') text.push('The operator has sent a new message in this managed conversation. Address it as the current assignment.');
    if (phase.data !== undefined) text.push(scope.guidance.childResultPrefix + JSON.stringify(phase.data));
    const injected: { event: string; name: string; callId: string; result: unknown; isError: boolean;
      roster?: { event: string; caller: string; children: string[] } }[] = [];
    const groups = [{ event: phase.event, tools: phase.message.tools, text: "" }];
    if (this.first) {
      this.first = false;
      groups.push({ event: "firstReply", ...this.binding.lifecycle.firstReply });
    }
    const appendRoster = (entries: unknown) => Array.isArray(entries) ? {
      event: "list_agents", caller: this.binding.instanceId, children: entries.map(child => child.instanceId),
    } : undefined;
    for (const group of groups) {
      if (group.text.trim()) text.push(`Configured first-reply guidance:\n${group.text}`);
      for (const name of group.tools) {
        this.assertActive();
        const callId = identity("injected");
        try {
          const tool = tools.get(name);
          if (!tool) throw new Error("Unknown lifecycle tool");
          const output = await tool.execute(callId, {}, this.controller.signal);
          const result = output.details ?? output.content;
          injected.push({ event: group.event, name, callId, result, isError: output.isError === true,
            ...(name === "list_agents" && !output.isError ? { roster: appendRoster(result) } : {}) });
          text.push(`Configured ${name} result:\n${JSON.stringify(output.content)}`);
        } catch {
          this.assertActive();
          injected.push({ event: group.event, name, callId, result: null, isError: true });
          text.push(`Configured ${name} call failed.`);
        }
      }
    }
    return text.length ? { customType: phase.data !== undefined ? "refainery-child-result" : "refainery-lifecycle",
      content: text.join("\n\n"), display: true,
      details: { source: "harness-event", event: phase.event, caller: this.binding.instanceId,
        ...(harnessPrompt === undefined ? {} : { harnessPrompt }),
        ...(phase.replyOperationId === undefined ? {} : { replyOperationId: phase.replyOperationId }),
        ...(phase.data === undefined ? {} : { result: phase.data }), injected } } : null;
  }
  // @relation(RF-SW-FLOOR-074, scope=range_end)

  private async readLastMessage() {
    // @relation(RF-SW-FLOOR-033, scope=line, role=Implementation)
    const { last, results } = await readPersistedTurn(this.sessionFile, this.sessionId, this.workspace,
      this.binding.yielded(), this.handoff?.assistantEntryId);
    this.last = last;
    this.settled = this.handoff ? results : results.filter(result => result.toolName !== "spawn_agent");
  }
  private isControlledYield() { return this.handoff?.controlledAbort === true; }
  async prompt(input: LifecycleInput | (() => LifecycleInput), timeout: number) {
    // Hold one provider seat throughout the prompt, tools and compaction.
    // @relation(RF-SW-FLOOR-011, scope=line, role=Implementation)
    await this.slot.acquire(this.controller.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    this.active = true;
    try {
      // @relation(RF-SW-FLOOR-178, scope=line, role=Implementation)
      // Seat acquired: the per-goal time-bound clock starts (or resumes) here.
      this.flow.budgetPhaseBegin?.();
      // @relation(RF-SW-FLOOR-012, scope=line, role=Implementation)
      if (timeout > 0) timer = setTimeout(() => {
        timedOut = true;
        void this.abort().catch(() => {});
      }, timeout);
      const sendOnce = async (phase: LifecycleInput) => {
        this.assertActive();
        this.phase = phase;
        this.handoff = undefined;
        this.settled = [];
        // Pi's RPC needs a prompt to start the turn. For harness phases the
        // empty trigger carries no instructions; startPhase injects those as a custom message.
        const message = phase.harness ? "" : phase.message.text.trim() ? phase.message.text
          : phase.event === childReturnedEvent ? "A delegated assignment returned. Continue the current goal."
            : "Continue the current goal using the configured lifecycle context.";
        // @relation(RF-SW-FLOOR-075, scope=range_start, role=Implementation)
        const result = await this.rpc.prompt(message);
        this.assertActive();
        if (this.phase) throw new Error("Host Pi did not enter the workflow phase");
        if (result.aborted && !this.isControlledYield()) throw new UnexpectedPiAbort();
        await this.readLastMessage();
        this.assertActive();
        if (!this.isControlledYield() && this.last?.role === "assistant") {
          if (this.last.stopReason === "aborted") throw new UnexpectedPiAbort();
          if (this.last.stopReason === "error") throw new Error("Host Pi did not settle successfully");
          return this.last.stopReason === "length";
        }
        return false;
      };
      let recoveredLength = false;
      const send = async (phase: LifecycleInput) => {
        if (!await sendOnce(phase)) return;
        // Retry in place under the original seat and timeout, without replaying
        // the original input, child delivery, or any completed tool calls.
        this.checkBudget();
        this.assertActive();
        if (recoveredLength || this.binding.yielded() || this.flow.state.budget?.expiredAt !== undefined) {
          throw new Error("Host Pi did not settle successfully: response limit reached");
        }
        recoveredLength = true;
        if (await sendOnce({ event: "responseLimit", harness: true, message: { tools: [],
          text: "Response limit reached. Please break up your tool calls, replies, and other responses into smaller chunks." } })) {
          throw new Error("Host Pi did not settle successfully: response limit reached after retry");
        }
      };
      await send(typeof input === "function" ? input() : input);
      const reminder = this.binding.lifecycle.finalAnswer;
      while (!this.binding.yielded() && hasMessage(reminder) && this.endedWithText &&
          !this.flow.instance?.(this.binding.instanceId).waitingFor?.length) {
        await send({ event: "finalAnswer", message: reminder });
      }
      // @relation(RF-SW-FLOOR-075, scope=range_end)
    } catch (error) {
      if (timedOut) throw new Error("Host Pi prompt timed out", { cause: error });
      throw error;
    } finally {
      // @relation(RF-SW-FLOOR-012, scope=line, role=Implementation)
      clearTimeout(timer); this.active = false; this.phase = undefined;
      // @relation(RF-SW-FLOOR-178, scope=line, role=Implementation)
      try {
        this.checkBudget(); // Record expiry before the last seated interval closes.
        this.flow.budgetPhaseEnd?.();
      } finally {
        // @relation(RF-SW-FLOOR-011, scope=line, role=Implementation)
        this.slot.release();
      }
    }
  }
  // @relation(RF-SW-FLOOR-072, scope=range_start, role=Implementation)
  abort() {
    this.controller.abort();
    return this.aborting ??= (async () => {
      try { await this.rpc.abort(); }
      finally { await this.server.drain(); }
    })();
  }
  async close(reuseSlot = false) {
    this.controller.abort();
    if (reuseSlot) { this.slot.cancelWait(); this.slot.release(); }
    else this.slot.close();
    try { await this.rpc.close(); }
    finally { await this.server.close(); await rm(this.tmp, { recursive: true, force: true }); }
  }
  // @relation(RF-SW-FLOOR-072, scope=range_end)
}
