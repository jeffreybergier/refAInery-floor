import { access, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { digest } from "./journal.ts";
import { now, identity, type Store } from "./storage.ts";
import { parseSession, readSessionBytes, type SessionPublication } from "./sessions.ts";
import { PiRpc } from "./pi-rpc.ts";
import { listenForWorker } from "./pi-worker-protocol.ts";
import { isolatedResources, type HostPi } from "./host-models.ts";
import { modelBinding } from "./providers.ts";
import { hasMessage, lifecycleTools } from "./lifecycle-tools.ts";
import type { AgentDefinition } from "./agent-config.ts";
import type { AgentWorkflow } from "./agent-workflow.ts";
import type { AgentSessionBinding, LifecycleInput, ScheduledExecution } from "./pi.ts";
import type { HostWorkerOptions } from "../extensions/host-pi.ts";

const extension = fileURLToPath(new URL("../extensions/host-pi.ts", import.meta.url));
export const hostExtensionSource = () => readFile(extension, "utf8");
interface SessionState { sessionId: string; sessionFile: string; model?: { provider: string; id: string; contextWindow: number } }

/** Each Pi process owns the live session. The run journal refers only to durable
 * copies of prefixes in storage, never to the user's mutable history directory.
 */
export class HostAdapter {
  private workers = new Set<HostConversation>();
  private pi: HostPi;
  private store: Store;
  private workflow: AgentWorkflow;
  private workspace: string;
  private execution?: ScheduledExecution;
  constructor(pi: HostPi, store: Store, workflow: AgentWorkflow, workspace: string, execution?: ScheduledExecution) {
    this.pi = pi; this.store = store; this.workflow = workflow; this.workspace = workspace; this.execution = execution;
    workflow.flushSessions = async () => { for (const worker of this.workers) await worker.persist(); };
  }
  async create(agent: AgentDefinition, name: string, binding: AgentSessionBinding) {
    const chosen = modelBinding(agent.model, this.pi.defaultModel);
    const scope = this.workflow.state.configuration;
    const model = scope.models.find(m => m.provider === chosen.provider && m.modelId === chosen.model)!;
    const slot = binding.instanceId === "agent-001" && this.execution?.initialSlot?.phase !== "closed"
      ? this.execution?.initialSlot : this.execution?.scheduler.session({ requestId: this.workflow.state.requestId,
        agentId: binding.instanceId, provider: model.provider, model: model.modelId, priority: this.execution.priority });
    const tmp = await mkdtemp(join(tmpdir(), "refainery-pi-"));
    const sessionId = `${this.workflow.state.runId}-${name}`;
    const path = `sessions/${name}.jsonl`;
    const socket = join(tmp, "worker.sock");
    let ready = false;
    let worker: HostConversation | undefined;
    let server: Awaited<ReturnType<typeof listenForWorker>> | undefined;
    let rpc: PiRpc | undefined;
    try {
      const expectedExtension = scope.extensions.find(e => e.name === "host-pi");
      if (!expectedExtension || digest(await hostExtensionSource()) !== expectedExtension.sha256) throw new Error("Host Pi extension changed; reauthorize");
      const tools: HostWorkerOptions["tools"] = Object.create(null);
      const named = Object.entries(scope.hostTools ?? {}).filter(([key]) => agent.availableTools.includes(key));
      if (named.length) {
        const mapping: Record<string, unknown> = JSON.parse(await readFile(this.pi.toolAllowlist, "utf8"));
        for (const [key, tool] of named) {
          const executable = Object.hasOwn(mapping, key) && mapping[key];
          if (typeof executable !== "string" || !isAbsolute(executable) || executable.includes("\0")) throw new Error(`No local executable declared for ${key}`);
          await access(executable, constants.X_OK);
          tools[key] = { executable, description: tool.description };
        }
      }
      const file = join(tmp, "worker.json"), instructions = join(tmp, "instructions.md");
      const options: HostWorkerOptions = { socket, agent, tools, home: this.pi.env.HOME || homedir(),
        workflowPath: this.store.path(this.workflow.prefix, "config/extensions/workflow.ts"),
        skillsPath: this.store.path(this.workflow.prefix, "config/extensions/skills.ts"),
        skills: scope.skills.filter(skill => agent.allowedSkills.includes(skill.filename)), guidance: scope.guidance };
      await writeFile(file, JSON.stringify(options), { mode: 0o600 });
      await writeFile(instructions, agent.instructions, { mode: 0o600 });
      const expected = JSON.stringify([...agent.availableTools].sort());
      server = await listenForWorker(socket, async request => {
        if (request.type === "ready" && !ready) {
          if (request.sessionId !== sessionId || !Array.isArray(request.activeTools) ||
              JSON.stringify([...request.activeTools].sort()) !== expected) throw new Error("Unexpected host Pi worker loadout");
          ready = true; return;
        }
        if (!ready || !worker) throw new Error("Pi worker is not initialized");
        if (request.type === "checkpoint") { await worker.persist(); return; }
        if (request.type === "phase") return worker.startPhase();
        if (request.type === "tool" && typeof request.callId === "string" && typeof request.name === "string" &&
            request.args && typeof request.args === "object" && !Array.isArray(request.args)) {
          worker.assertActive();
          try { return await binding.action(sessionId, request.callId, request.name, request.args as Record<string, unknown>); }
          catch (error) {
            if (this.workflow.requiresRecovery) void worker.abort();
            throw error;
          }
        }
        throw new Error("Unknown worker request");
      });
      rpc = new PiRpc(this.pi.executable, [...isolatedResources,
        "--provider", model.provider, "--model", model.modelId, "--session-id", sessionId,
        "--name", `refAInery · ${agent.name} · ${this.workflow.state.requestId} · ${name}`,
        ...(agent.instructions.trim() ? ["--append-system-prompt", instructions] : []),
        ...(agent.availableTools.length ? ["--tools", agent.availableTools.join(",")] : ["--no-tools"]),
        "-e", extension], this.workspace, { ...this.pi.env, REFAINERY_WORKER_FILE: file });
      const state = await rpc.command<SessionState>("get_state");
      if (!ready || state.sessionId !== sessionId || typeof state.sessionFile !== "string" || !isAbsolute(state.sessionFile) ||
          state.model?.provider !== model.provider || state.model.id !== model.modelId || state.model.contextWindow !== model.contextWindow) {
        throw new Error("Host Pi did not load the expected session, tools, or model");
      }
      await rpc.command("set_auto_retry", { enabled: false });
      worker = new HostConversation(this.store, this.workflow, this.workspace, state.sessionFile, sessionId, path,
        agent, binding, rpc, server, tmp, slot);
      this.workers.add(worker);
      return worker;
    } catch (error) {
      slot?.close();
      await rpc?.close(true);
      await server?.close();
      await rm(tmp, { recursive: true, force: true });
      throw error;
    }
  }
  async dispose(worker: HostConversation) {
    this.workers.delete(worker); await worker.close();
  }
}

class HostConversation {
  private snapshot?: SessionPublication;
  private cursor?: string;
  private last: any;
  private latestWrite: Promise<unknown> = Promise.resolve();
  private aborting?: Promise<void>;
  private captureClosed = false;
  private phase?: LifecycleInput;
  private first = true;
  private active = false;
  private controller = new AbortController();
  private store: Store;
  private flow: AgentWorkflow;
  private workspace: string;
  private sessionFile: string;
  readonly sessionId: string;
  readonly path: string;
  private agent: AgentDefinition;
  private binding: AgentSessionBinding;
  private rpc: PiRpc;
  private server: Awaited<ReturnType<typeof listenForWorker>>;
  private tmp: string;
  private slot?: ScheduledExecution["initialSlot"];
  constructor(store: Store, flow: AgentWorkflow, workspace: string, sessionFile: string,
    sessionId: string, path: string, agent: AgentDefinition, binding: AgentSessionBinding,
    rpc: PiRpc, server: Awaited<ReturnType<typeof listenForWorker>>, tmp: string, slot?: ScheduledExecution["initialSlot"]) {
    this.store = store; this.flow = flow; this.workspace = workspace; this.sessionFile = sessionFile;
    this.sessionId = sessionId; this.path = path; this.agent = agent; this.binding = binding;
    this.rpc = rpc; this.server = server; this.tmp = tmp; this.slot = slot;
  }
  get schedulingWaitMs() { return this.slot?.waitingMs ?? 0; }
  get lastMessage() { return this.last; }
  assertActive() {
    if (!this.active || this.controller.signal.aborted || this.flow.requiresRecovery) throw new Error("Pi worker is not active");
  }
  async startPhase() {
    this.assertActive();
    if (!this.phase) throw new Error("No pending Pi workflow phase");
    const phase = this.phase;
    this.phase = undefined;
    const scope = this.flow.state.configuration;
    const tools = lifecycleTools(this.workspace, (id, name, args) => {
      this.assertActive();
      if (!this.binding.injectedAction) throw new Error("No lifecycle tool host");
      return this.binding.injectedAction(this.sessionId, id, name, args);
    }, scope.skills, this.agent.allowedSkills);
    const text: string[] = [];
    if (phase.data !== undefined) text.push(scope.guidance.childResultPrefix + JSON.stringify(phase.data));
    const injected: { event: string; name: string; callId: string; result: unknown; isError: boolean }[] = [];
    const groups = [{ event: phase.event, tools: phase.message.tools, text: "" }];
    if (this.first) {
      this.first = false;
      groups.push({ event: "firstReply", ...this.binding.lifecycle.firstReply });
    }
    for (const group of groups) {
      if (group.text.trim()) text.push(`Configured first-reply guidance:\n${group.text}`);
      for (const name of group.tools) {
        this.assertActive();
        const callId = identity("injected");
        try {
          const tool = tools.get(name);
          if (!tool) throw new Error("Unknown lifecycle tool");
          const output = await tool.execute(callId, {}, this.controller.signal);
          injected.push({ event: group.event, name, callId, result: output.details ?? output.content, isError: output.isError === true });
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
      details: { source: "harness-event", event: phase.event, ...(phase.data === undefined ? {} : { result: phase.data }), injected } } : null;
  }
  persist(): Promise<SessionPublication | null> {
    const task = this.latestWrite.then(() => this.capture());
    this.latestWrite = task.catch(() => {});
    return task;
  }
  private async capture() {
    if (this.captureClosed) return this.snapshot ?? null;
    let file;
    try { file = await open(this.sessionFile, "r"); }
    catch (error) {
      if (!this.snapshot && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      await file.sync();
      const bytes = await file.readFile();
      const { entries, leafId } = await this.rpc.command<{ entries: { id: string }[]; leafId: string | null }>(
        "get_entries", this.cursor ? { since: this.cursor } : {});
      if (this.snapshot && (bytes.length < this.snapshot.bytes || digest(bytes.subarray(0, this.snapshot.bytes)) !== this.snapshot.sha256)) {
        throw new Error("Live Pi history changed after publication");
      }
      const publication = { path: this.path, sessionId: this.sessionId, bytes: bytes.length, sha256: digest(bytes), leafId,
        entries: (this.snapshot?.entries ?? 0) + entries.length };
      const parsed = parseSession(bytes.toString("utf8"), publication);
      if (parsed.header.cwd !== this.workspace) throw new Error("Unexpected Pi session workspace");
      this.last = parsed.entries.slice().reverse().find(e => e.type === "message")?.message;
      if (JSON.stringify(publication) === JSON.stringify(this.snapshot)) return publication;
      if (this.snapshot) await readSessionBytes(this.store, this.flow.prefix, this.snapshot);
      // Publish bytes before their journal record. Atomic replacement preserves the old prefix for readers.
      await this.store.replaceDocument(`${this.flow.prefix}/${this.path}`, bytes);
      await this.flow.recordSession(publication);
      this.snapshot = publication;
      this.cursor = entries.at(-1)?.id ?? this.cursor;
      return publication;
    } finally { await file.close(); }
  }
  async prompt(input: string | LifecycleInput, deadline?: number) {
    // Host seats are held for a whole prompted phase (including tool calls and
    // native compaction); no provider hook is relied on to enforce admission.
    const waiting = this.schedulingWaitMs;
    await this.slot?.beforeModel(this.controller.signal);
    const timeout = deadline === undefined ? undefined : deadline - Date.now() + this.schedulingWaitMs - waiting;
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.active = true;
    try {
      if (timeout !== undefined) {
        if (timeout <= 0) throw new Error("Host Pi prompt deadline expired");
        timer = setTimeout(() => { void this.abort(); }, timeout);
      }
      const send = async (phase: LifecycleInput) => {
        this.assertActive();
        this.phase = phase;
        const message = phase.message.text.trim() ? phase.message.text
          : phase.event === "spawnFinished" ? "The delegated assignment returned. Continue the current goal."
            : "Continue the current goal using the configured lifecycle context.";
        const result = await this.rpc.prompt(message);
        await this.persist();
        this.assertActive();
        if (result.aborted || this.phase || (this.last?.role === "assistant" && ["error", "aborted", "length"].includes(this.last.stopReason))) {
          throw new Error("Host Pi did not settle successfully");
        }
      };
      await send(typeof input === "string" ? { event: "firstPrompt", message: { text: input, tools: [] } } : input);
      const reminder = this.binding.lifecycle.finalAnswer;
      while (!this.binding.yielded() && hasMessage(reminder) && this.last?.role === "assistant" && this.last.stopReason === "stop") {
        await send({ event: "finalAnswer", message: reminder });
      }
    } finally {
      clearTimeout(timer); this.active = false; this.phase = undefined;
      this.slot?.release(this.binding.yielded() ? "assignment-handoff" : "prompt-settled");
    }
  }
  abort() {
    this.controller.abort();
    return this.aborting ??= (async () => {
      try { await this.rpc.abort(); }
      finally {
        await this.server.drain();
        // Interrupted sessions retain the last committed prefix even if the
        // process exited and no longer answers get_entries. Live Pi history
        // may contain additional uncommitted work for manual inspection.
        this.captureClosed = true;
        await this.latestWrite;
      }
    })();
  }
  waitForIdle() { return this.aborting ?? Promise.resolve(); }
  async close() {
    this.controller.abort(); this.slot?.close();
    try { await this.rpc.close(); }
    finally { await this.server.close(); await rm(this.tmp, { recursive: true, force: true }); }
  }
}
