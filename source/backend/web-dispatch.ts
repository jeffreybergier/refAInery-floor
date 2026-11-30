import { createServer, connect } from "node:net";
import { chmod, rm, lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { Store } from "./storage.ts";
import { GitPublisher } from "./git-publisher.ts";
import { RequestQueue, IntakeConflict, type QueueItem, type QueueStatus } from "./request-queue.ts";
import { ProviderScheduler, priorityRank, type Priority, type SchedulingEvent } from "./scheduler.ts";
import { modelBinding, type FrozenModel } from "./models.ts";
import { loadAgentConfiguration, selectableRootCatalog, type AgentConfiguration } from "./agent-config.ts";
import { runAgentTree, type RunOptions } from "./agent-runner.ts";
import { configRoot, storageRoot, workspaceRoot, controlDirectory } from "../environment.ts";
import { discoverHostPi, type HostPi } from "./host-models.ts";

export const controlSocket = join(controlDirectory, "control.sock");
export interface Acceptance { requestId: string; runId: string | null; status?: QueueStatus }
export interface SubmitOptions { priority?: Priority; sourceRequestId?: string; source?: string }
export interface WebDispatch {
  enabled(): boolean;
  busy(): boolean;
  submit(prompt: string, rootAgent?: string, options?: SubmitOptions): Promise<Acceptance>;
  snapshot?(): { providers: ReturnType<ProviderScheduler["snapshot"]>; requests: QueueItem[];
    activity: SchedulingEvent[]; halted: boolean };
  cancel?(requestId: string): Promise<void>;
  catalog?(): ReturnType<typeof selectableRootCatalog> | undefined;
}
export class SubmissionError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** One coordinator owns storage, intake and all provider capacity pools. */
export class RequestDispatcher implements WebDispatch {
  private runtime?: { pi: HostPi; queue: RequestQueue; scheduler: ProviderScheduler; agents: AgentConfiguration;
    models: FrozenModel[]; publisher: GitPublisher };
  private active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private activity = new Map<string, SchedulingEvent>();
  private stopping = false;
  private failed = false;
  private shutdown?: Promise<void>;
  private ownsStore = false;
  private store = new Store(storageRoot);

  enabled() { return !!this.runtime && !this.stopping && !this.failed; }
  busy() { return this.active.size > 0; }
  catalog() { return this.runtime && selectableRootCatalog(this.runtime.agents); }
  snapshot() {
    return { providers: this.runtime?.scheduler.snapshot() ?? [], requests: this.runtime?.queue.snapshot() ?? [],
      activity: structuredClone([...this.activity.values()]), halted: this.failed };
  }
  async start() {
    const agents = await loadAgentConfiguration(configRoot);
    const pi = await discoverHostPi(configRoot);
    const { agents: definitions, models } = pi.resolve(agents.agents);
    const publisher = new GitPublisher(this.store.root);
    await this.store.acquire(); this.ownsStore = true;
    const queue = new RequestQueue(this.store, publisher, () => this.halt());
    await publisher.preflight();
    await queue.open();
    const scheduler = new ProviderScheduler(pi.capacity, event => {
      if (event.phase === "finished") this.activity.delete(event.requestId);
      else this.activity.set(event.requestId, event);
    });
    this.runtime = { pi, queue, scheduler, agents: { ...agents, agents: definitions }, models, publisher };
    // A process that stopped after claiming work is never replayed.
    for (const item of queue.snapshot()) if (["starting", "running"].includes(item.status)) {
      await queue.transition(item.request.id, "interrupted", undefined,
        "Previous coordinator stopped after claiming this request. Inspect its saved work; no automatic replay.");
    }
  }
  resumeQueue() {
    for (const item of this.snapshot().requests.filter(i => i.status === "queued").sort((a, b) =>
      priorityRank(a.request.priority!) - priorityRank(b.request.priority!) || a.request.receivedAt.localeCompare(b.request.receivedAt))) {
      this.launch(item);
    }
  }
  private halt() {
    this.failed = true;
    this.runtime?.scheduler.stop();
    for (const task of this.active.values()) task.controller.abort();
  }
  async submit(prompt: string, rootAgent?: string, options: SubmitOptions = {}): Promise<Acceptance> {
    if (!this.enabled()) throw new SubmissionError(503, "The coordinator is not ready to accept submissions.");
    const catalog = this.catalog()!;
    rootAgent ??= catalog.rootAgent ?? undefined;
    if (!rootAgent || !catalog.agents.some(agent => agent.id === rootAgent)) {
      throw new SubmissionError(400, "Choose a selectable root agent from the current catalog.");
    }
    const { queue } = this.runtime!;
    try {
      const item = await queue.submit({ prompt, rootAgent, source: options.source ?? "web",
        priority: options.priority, sourceRequestId: options.sourceRequestId });
      if (item.status === "queued") this.launch(item);
      return { requestId: item.request.id, runId: item.runId, status: item.status };
    } catch (error) {
      if (error instanceof IntakeConflict) throw new SubmissionError(409, error.message);
      if (queue.degraded) throw new SubmissionError(503, "Queue publication failed. Execution halted; inspect storage before retrying.");
      throw new SubmissionError(400, "Invalid request, priority, or source request ID.");
    }
  }
  private launch(item: QueueItem) {
    if (!this.enabled() || this.active.has(item.request.id)) return;
    const controller = new AbortController();
    const task = { controller, done: Promise.resolve() };
    this.active.set(item.request.id, task);
    task.done = this.execute(item, controller.signal).catch(() => this.halt()).finally(() => {
      this.active.delete(item.request.id); this.activity.delete(item.request.id);
    });
  }
  private async execute({ request }: QueueItem, signal: AbortSignal) {
    const { pi, queue, scheduler, agents, models, publisher } = this.runtime!;
    let slot: ReturnType<ProviderScheduler["session"]> | undefined;
    try {
      const definition = agents.agents.find(a => a.id === request.rootAgent);
      if (!definition) throw new Error("Queued root agent no longer exists");
      const binding = modelBinding(definition.model, pi.defaultModel);
      slot = scheduler.session({ requestId: request.id, agentId: "agent-001", provider: binding.provider,
        model: binding.model, priority: request.priority! });
      // Queued jobs do not construct Pi sessions or workspaces until admitted.
      await slot.acquire(signal);
      if (!this.enabled() || signal.aborted) return;
      await queue.transition(request.id, "starting");
      const options: RunOptions = { store: this.store, workspaceRoot, request, pi, models, publisher, signal,
        configuration: agents, execution: { scheduler, priority: request.priority!, initialSlot: slot },
        onStorageFailure: () => this.halt(),
        onAccepted: async runId => { await queue.transition(request.id, "running", runId); },
      };
      const result = await runAgentTree(options);
      await queue.transition(request.id, result.outcome, result.runId);
    } catch {
      // Never expose arbitrary provider/tool errors (they can echo secrets).
      if (!this.failed && !queue.degraded) {
        const state = queue.item(request.id);
        if (state?.status === "queued" && !signal.aborted) {
          await queue.transition(request.id, "starting");
          await queue.transition(request.id, "failed", undefined, "Queued configuration is no longer executable. Inspect configuration and resubmit deliberately.");
        } else if (state && ["starting", "running"].includes(state.status)) {
          await queue.transition(request.id, signal.aborted || state.runId ? "interrupted" : "failed", undefined,
            "Execution stopped. Inspect saved records; no automatic retry or tool replay.");
        }
      }
    } finally { slot?.close(); }
  }
  async cancel(requestId: string) {
    if (!this.enabled()) throw new SubmissionError(503, "The coordinator is not ready to cancel jobs.");
    const { queue } = this.runtime!;
    if (!queue.item(requestId)) throw new SubmissionError(404, "Unknown request.");
    const task = this.active.get(requestId);
    task?.controller.abort();
    await task?.done;
    if (queue.item(requestId)?.status === "queued") await queue.transition(requestId, "cancelled");
  }
  stop(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.stopping = true;
    this.shutdown = (async () => {
      this.runtime?.scheduler.stop();
      for (const task of this.active.values()) task.controller.abort();
      await Promise.allSettled([...this.active.values()].map(t => t.done));
      await this.runtime?.queue.idle();
      if (this.ownsStore && !this.failed && !this.runtime?.queue.degraded) await this.store.release();
    })();
    return this.shutdown;
  }
}

/** Private local CLI channel. One JSON frame per socket. */
export async function listenForControl(dispatcher: RequestDispatcher, path = controlSocket) {
  if (path === controlSocket) {
    await mkdir(controlDirectory, { mode: 0o700, recursive: true });
    const directory = await lstat(controlDirectory);
    if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) {
      throw new Error("Host control directory must be private and owned by this user");
    }
  }
  try {
    const existing = await lstat(path);
    if (!existing.isSocket()) throw new Error("Refusing to replace a non-socket control path");
    const stale = await new Promise<boolean>((resolve, reject) => {
      const probe = connect(path);
      probe.once("connect", () => { probe.destroy(); resolve(false); });
      probe.once("error", error => (error as NodeJS.ErrnoException).code === "ECONNREFUSED" ? resolve(true) : reject(error));
    });
    if (!stale) throw new Error("A coordinator already owns the control socket");
    const checked = await lstat(path);
    if (checked.ino !== existing.ino || checked.dev !== existing.dev) throw new Error("Control socket changed during startup");
    await rm(path);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const server = createServer(socket => {
    let text = "", handled = false;
    socket.setEncoding("utf8"); socket.on("error", () => {});
    socket.on("data", chunk => {
      if (handled) return;
      text += chunk;
      if (Buffer.byteLength(text) > 512 * 1024) { socket.destroy(); return; }
      const end = text.indexOf("\n"); if (end < 0) return;
      handled = true;
      void (async () => {
        const frame = text.slice(0, end); text = "";
        let data: any;
        try { data = JSON.parse(frame); } catch { data = undefined; }
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          socket.end("rejected: Malformed control frame\n"); return;
        }
        try {
          if (data.type === "submit") {
            const accepted = await dispatcher.submit(data.prompt, data.rootAgent,
              { priority: data.priority, sourceRequestId: data.sourceRequestId, source: "cli" });
            socket.end(JSON.stringify(accepted) + "\n");
          } else if (data.type === "status") {
            socket.end(JSON.stringify(dispatcher.snapshot().requests.find(i => i.request.id === data.requestId) ?? null) + "\n");
          } else if (data.type === "cancel") {
            await dispatcher.cancel(data.requestId); socket.end("cancelled\n");
          } else socket.end("rejected: Unknown control command\n");
        } catch (error) {
          socket.end(`rejected: ${error instanceof SubmissionError ? error.message : "Control request failed"}\n`);
        }
      })();
    });
  });
  server.listen(path); await once(server, "listening");
  try { await chmod(path, 0o600); }
  catch (error) { server.close(); throw error; }
  return server;
}
export function controlRequest(message: unknown, path = controlSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(path); let text = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify(message) + "\n"));
    socket.on("data", chunk => { text += chunk; });
    socket.on("end", () => resolve(text.trim())); socket.on("error", reject);
  });
}
