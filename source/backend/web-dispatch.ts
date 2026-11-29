import { createServer, connect } from "node:net";
import { chmod, rm, lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { Store } from "./storage.ts";
import { GitPublisher } from "./git-publisher.ts";
import { RequestQueue, IntakeConflict, type QueueItem, type QueueStatus } from "./request-queue.ts";
import { ProviderScheduler, priorityRank, type Priority, type SchedulingEvent } from "./scheduler.ts";
import { providerConfiguration, ProviderCatalogs, validateCredentials, modelBinding, type ProviderConfiguration } from "./providers.ts";
import { loadAgentConfiguration, selectableRootCatalog, type AgentConfiguration } from "./agent-config.ts";
import { runOnce, type RunOptions } from "./runner.ts";
import { configureGitHubEnvironment } from "./credentials.ts";
import { configRoot, storageRoot, workspaceRoot, controlDirectory } from "../environment.ts";
import { discoverHostPi, type HostPi, type HostPiOptions } from "./host-models.ts";

export const activationSocket = controlDirectory ? join(controlDirectory, "control.sock") : "/tmp/refainery-submission.sock";
export interface Acceptance { requestId: string; runId: string | null; status?: QueueStatus }
export interface SubmitOptions { priority?: Priority; sourceRequestId?: string; source?: string }
export interface WebDispatch {
  enabled(): boolean;
  busy(): boolean;
  submit(prompt: string, rootAgent?: string, options?: SubmitOptions): Promise<Acceptance>;
  snapshot?(): { providers: ReturnType<ProviderScheduler["snapshot"]>; requests: QueueItem[];
    activity: SchedulingEvent[]; halted: boolean };
  cancel?(requestId: string): Promise<void>;
  catalog?(): { rootAgent: string | null; agents: { id: string; name: string }[] } | undefined;
}
export class SubmissionError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export interface DispatcherOptions {
  storage?: string; config?: string; workspace?: string; git?: boolean;
  host?: HostPiOptions;
  /** Runner/fetch overrides are for disposable tests only. */
  runner?: typeof runOnce; fetcher?: typeof fetch; configureTools?: boolean;
  /** Offline assertions only; never persist or expose arbitrary error prose. */
  onError?: (error: unknown, requestId: string) => void;
}

/** One service owns storage and all provider pools. Intake is transport-neutral;
 * web and the existing CLI are clients, never independent execution workers.
 * Native production initializes execution on startup; the legacy SDK waits for
 * a credential hand-off. Test mode never starts execution.
 */
export class RequestDispatcher implements WebDispatch {
  private credentials?: Record<string, string>;
  private hostPi?: HostPi;
  private queue?: RequestQueue;
  private scheduler?: ProviderScheduler;
  private catalogs?: ProviderCatalogs;
  private providers?: ProviderConfiguration;
  private agents?: AgentConfiguration;
  private active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private activity = new Map<string, SchedulingEvent>();
  private stopping = false;
  private failed = false;
  private authorizing = false;
  private authorization?: Promise<void>;
  private shutdown?: Promise<void>;
  private ownsStore = false;
  private store: Store;
  private mode: "test" | "prod";
  private options: DispatcherOptions;
  constructor(mode: "test" | "prod", options: DispatcherOptions = {}) {
    if (options instanceof URL) throw new Error("Dispatcher tests must supply explicit disposable paths, not a subprocess URL");
    this.mode = mode; this.options = options;
    this.store = new Store(options.storage ?? storageRoot);
  }
  enabled() { return this.mode === "prod" && !!(this.credentials || this.hostPi) && !this.stopping && !this.failed; }
  usesHostPi() { return this.options.host !== undefined; }
  busy() { return this.active.size > 0; }
  catalog() {
    return this.agents && selectableRootCatalog(this.agents);
  }
  snapshot() {
    return { providers: this.scheduler?.snapshot() ?? [], requests: this.queue?.snapshot() ?? [],
      activity: structuredClone([...this.activity.values()]), halted: this.failed };
  }
  async enable(supplied: Record<string, string> = {}) {
    if (this.mode !== "prod" || this.stopping || this.failed) throw new Error("Cannot enable submission");
    if (this.authorizing) {
      await this.authorization;
      if (this.stopping || this.failed) throw new Error("Cannot enable submission");
    }
    if (this.options.host && Object.keys(supplied).length) throw new Error("Host Pi does not accept service credential values");
    if (this.hostPi) return;
    if (this.credentials) {
      const proposed = validateCredentials(this.providers!, supplied);
      if (Object.keys(proposed).every(key => proposed[key] === this.credentials![key])) return;
      throw new Error("Restart before replacing execution credentials");
    }
    this.authorizing = true;
    this.authorization = this.authorize(supplied);
    try { await this.authorization; } finally { this.authorizing = false; }
  }
  private async authorize(supplied: Record<string, string>) {
    if (process.env.REFAINERY_MODE === "test" && this.store.root === storageRoot) {
      throw new Error("Test mode cannot authorize shared storage; supply disposable fixture paths");
    }
    const root = this.options.config ?? configRoot;
    const agents = await loadAgentConfiguration(root);
    const host = this.options.host && await discoverHostPi(root, this.options.host);
    if (host) {
      if (agents.runtime.maxInferenceCalls !== 0) throw new Error("Host Pi cannot enforce maxInferenceCalls; set it to 0 or use the legacy runner");
      host.resolve(agents.agents); // Detect missing desktop model bindings before enabling intake.
    }
    const providers = host ? undefined : await providerConfiguration(root);
    const credentials = providers && validateCredentials(providers, supplied);
    const publisher = this.options.git === false ? undefined : new GitPublisher(this.store.root);
    try {
      await this.store.acquire(); this.ownsStore = true;
      await publisher?.preflight();
      this.queue = new RequestQueue(this.store, publisher, () => this.halt());
      await this.queue.open();
      if (providers) {
        this.catalogs = new ProviderCatalogs(providers, this.store, publisher, this.options.fetcher);
        await this.catalogs.start();
        this.catalogs.resolve(agents.agents);
      }
      if (this.stopping) throw new Error("Authorization cancelled");
      this.providers = providers; this.agents = agents;
      this.scheduler = new ProviderScheduler(host ? host.capacity : Object.fromEntries(providers!.providers.map(p => [p.id, p.allowedSimultaneousSessions])),
        providers?.scheduler, event => {
          if (event.phase === "finished") this.activity.delete(event.requestId);
          else this.activity.set(event.requestId, { ...event });
        });
      // A previous process may have stopped after claiming work. Never replay it.
      for (const item of this.queue.snapshot()) if (["starting", "running"].includes(item.status)) {
        await this.queue.transition(item.request.id, "interrupted", undefined,
          "Previous coordinator stopped after claiming this request. Inspect its saved work; no automatic replay.");
      }
      if (credentials && this.options.configureTools !== false) {
        process.env.GITHUB_TOKEN = credentials.GITHUB_TOKEN;
        configureGitHubEnvironment("prod");
      }
      this.credentials = credentials; this.hostPi = host;
      for (const item of this.queue.snapshot().filter(i => i.status === "queued").sort((a, b) =>
        priorityRank(a.request.priority!) - priorityRank(b.request.priority!) || a.request.receivedAt.localeCompare(b.request.receivedAt))) {
        this.launch(item);
      }
    } catch (error) {
      await this.catalogs?.stop();
      if (this.ownsStore && !this.failed && !this.queue?.degraded) { await this.store.release(); this.ownsStore = false; }
      throw error;
    }
  }
  private halt() {
    this.failed = true;
    this.scheduler?.stop();
    for (const task of this.active.values()) task.controller.abort();
  }
  async submit(prompt: string, rootAgent?: string, options: SubmitOptions = {}): Promise<Acceptance> {
    if (!this.enabled()) throw new SubmissionError(503, this.usesHostPi() ? "The native coordinator is not ready to accept submissions."
      : "Submission is disabled. Explicit execution authorization is required.");
    const catalog = this.catalog()!;
    rootAgent ??= catalog.rootAgent ?? undefined;
    if (!rootAgent || !catalog.agents.some(agent => agent.id === rootAgent)) {
      throw new SubmissionError(400, "Choose a selectable root agent from the current catalog.");
    }
    try {
      const item = await this.queue!.submit({ prompt, rootAgent, source: options.source ?? "web",
        priority: options.priority, sourceRequestId: options.sourceRequestId });
      if (item.status === "queued") this.launch(item);
      return { requestId: item.request.id, runId: item.runId, status: item.status };
    } catch (error) {
      if (error instanceof IntakeConflict) throw new SubmissionError(409, error.message);
      if (this.queue?.degraded) throw new SubmissionError(503, "Queue publication failed. Execution halted; inspect storage before retrying.");
      throw new SubmissionError(400, "Invalid request, priority, or source request ID.");
    }
  }
  private launch(item: QueueItem) {
    if (!this.enabled() || this.active.has(item.request.id)) return;
    const controller = new AbortController();
    // Install identity before starting async admission; a retry cannot double-run.
    const task = { controller, done: Promise.resolve() };
    this.active.set(item.request.id, task);
    task.done = this.execute(item, controller.signal).catch(() => this.halt()).finally(() => {
      this.active.delete(item.request.id); this.activity.delete(item.request.id);
    });
  }
  private async execute(item: QueueItem, signal: AbortSignal) {
    const request = item.request;
    let slot: ReturnType<ProviderScheduler["session"]> | undefined;
    try {
      const definition = this.agents!.agents.find(a => a.id === request.rootAgent);
      if (!definition) throw new Error("Queued root agent no longer exists");
      const fallback = this.hostPi?.defaultModel ?? this.providers!.defaultModel;
      const binding = modelBinding(definition.model, fallback);
      slot = this.scheduler!.session({ requestId: request.id, agentId: "agent-001", provider: binding.provider,
        model: binding.model, priority: request.priority! });
      // Lazy admission: queued jobs do not construct Pi sessions or workspaces.
      await slot.beforeWork(signal);
      if (!this.enabled() || signal.aborted) return;
      await this.queue!.transition(request.id, "starting");
      const resolved = (this.hostPi ?? this.catalogs!).resolve(this.agents!.agents);
      const options: RunOptions = { storage: this.store.root, config: this.options.config ?? configRoot,
        workspaceRoot: this.options.workspace ?? workspaceRoot, prompt: request.prompt, rootAgent: request.rootAgent,
        selectedModel: fallback.model, registryURL: "https://openrouter.ai/api/v1/models", apiKey: "", hostPi: this.hostPi,
        signal, ...(this.options.git === false ? {} : { git: { root: this.store.root } }),
        managed: { request, configuration: { ...structuredClone(this.agents!), agents: resolved.agents }, models: resolved.models,
          execution: { scheduler: this.scheduler!, priority: request.priority!, credentials: this.credentials ?? {}, initialSlot: slot },
          onStorageFailure: () => this.halt() },
        onAccepted: async ({ runId }) => { await this.queue!.transition(request.id, "running", runId); },
      };
      const result = await (this.options.runner ?? runOnce)(options);
      await this.queue!.transition(request.id, result.outcome, result.runId);
    } catch (error) {
      this.options.onError?.(error, request.id);
      // Never expose arbitrary provider/tool error prose (it can echo secrets).
      if (!this.failed && !this.queue?.degraded) {
        const state = this.queue!.item(request.id);
        if (state?.status === "queued") {
          if (!signal.aborted) {
            await this.queue!.transition(request.id, "starting");
            await this.queue!.transition(request.id, "failed", undefined, "Queued configuration is no longer executable. Inspect configuration and resubmit deliberately.");
          }
        } else if (state && ["starting", "running"].includes(state.status)) {
          await this.queue!.transition(request.id, signal.aborted || state.runId ? "interrupted" : "failed", undefined,
            "Execution stopped. Inspect saved records; no automatic retry or tool replay.");
        }
      }
    } finally {
      slot?.onEvent(undefined); slot?.close();
    }
  }
  async cancel(requestId: string) {
    if (!this.enabled()) throw new SubmissionError(503, this.usesHostPi() ? "The native coordinator is not ready to cancel jobs."
      : "Execution is not authorized.");
    const item = this.queue!.item(requestId);
    if (!item) throw new SubmissionError(404, "Unknown request.");
    this.active.get(requestId)?.controller.abort();
    await this.active.get(requestId)?.done;
    if (this.queue!.item(requestId)?.status === "queued") await this.queue!.transition(requestId, "cancelled");
  }
  stop(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.stopping = true;
    this.shutdown = (async () => {
      await this.authorization?.catch(() => {});
      this.scheduler?.stop();
      for (const task of this.active.values()) task.controller.abort();
      await Promise.allSettled([...this.active.values()].map(t => t.done));
      await this.queue?.idle(); await this.catalogs?.stop();
      this.credentials = undefined; this.hostPi = undefined;
      if (!this.usesHostPi() && this.options.configureTools !== false) { delete process.env.GITHUB_TOKEN; delete process.env.GH_TOKEN; }
      if (this.ownsStore && !this.failed && !this.queue?.degraded) { await this.store.release(); this.ownsStore = false; }
    })();
    return this.shutdown;
  }
}

/** Private same-container control channel. Secrets travel only in activation,
 * never HTTP, argv, or the persistent Compose environment. One frame per socket.
 */
export async function listenForActivation(dispatcher: RequestDispatcher, path = activationSocket) {
  if (controlDirectory && path === activationSocket) {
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
        // JSON.parse failures can quote their input; activation frames carry secrets.
        try { data = JSON.parse(frame); } catch { data = undefined; }
        if (typeof data !== "object" || data === null) {
          console.error("refAInery activation channel rejected a malformed control frame.");
          socket.end("rejected: Malformed control frame\n");
          return;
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
          } else {
            if (dispatcher.usesHostPi()) {
              if (data.type !== "enable" || Object.keys(data).length !== 1) throw new Error("Unknown host control command");
              await dispatcher.enable();
            } else await dispatcher.enable(data);
            socket.end("enabled\n");
          }
        } catch (error) {
          // Surface the real cause in container logs and to the activation client;
          // dispatcher errors describe state (locks, credentials by name), never values.
          const reason = (error instanceof Error ? error.message : String(error))
            .replace(/\s+/g, " ").trim().slice(0, 400) || "Unknown error";
          console.error(`refAInery activation channel rejected a request: ${reason}`);
          socket.end(`rejected: ${reason}\n`);
        }
      })();
    });
  });
  server.listen(path); await once(server, "listening"); await chmod(path, 0o600);
  return server;
}
export function controlRequest(message: unknown, path = activationSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(path); let text = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify(message) + "\n"));
    socket.on("data", chunk => { text += chunk; });
    socket.on("end", () => resolve(text.trim())); socket.on("error", reject);
  });
}
