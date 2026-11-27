import { mkdir, readFile, open, lstat } from "node:fs/promises";
import { relative, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { InMemoryCredentialStore, InMemoryModelsStore, type ImageContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Store, now, identity, publish, syncDirectory } from "./storage.ts";
import type { Registry } from "./registry.ts";
import type { AgentDefinition } from "./agent-config.ts";
import type { AgentWorkflow } from "./agent-workflow.ts";
import { piExportDocument } from "./pi-export.ts";
import { captureSession } from "./sessions.ts";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ScriptedResponses } from "./scenario.ts";
import { resolveModelLimits } from "./model-limits.ts";
import { ToolOnlyRounds, toolOnlyRoundInterval } from "./tool-only-rounds.ts";
import { apiFor, bindingKey, modelBinding, type FrozenModel } from "./providers.ts";
import type { ProviderScheduler, ExecutionSlot, Priority, SchedulingEvent } from "./scheduler.ts";
import { diagnosticFetch, observeRequest, observeFailure, observeStreamFailure,
  type ModelDiagnostics } from "./model-diagnostics.ts";
import { lifecycleTools, hasMessage, type LifecyclePrompts, type LifecycleMessage, type LifecycleName } from "./lifecycle-tools.ts";

export interface LifecycleInput { event: LifecycleName; message: LifecycleMessage; data?: unknown }

export interface AgentSessionBinding {
  instanceId: string;
  root: boolean;
  allowedAgents: string[];
  prompts: Record<string, string>;
  lifecycle?: LifecyclePrompts;
  action: (sessionId: string, callId: string, name: string, args: Record<string, unknown>) => Promise<unknown>;
  injectedAction?: (sessionId: string, callId: string, name: string, args: Record<string, unknown>) => Promise<unknown>;
  yielded: () => boolean;
}

type Raw = Record<string, unknown>;
type AgentMessage = AgentSession["messages"][number];
export interface Inference {
  schemaVersion: 1 | 2; id: string; runId: string; sessionId: string;
  /** v1 compatibility only. Catalog runs use agentId and agentInstanceId. */
  personalityId?: string; agentId?: string; agentInstanceId?: string;
  revision: number; startedAt: string; endedAt: string | null; status: string;
  provider: string; requestedModel: string; actualModel: string | null;
  actualModelSource: string | null; providerResponseId: string | null;
  registrySnapshotId: string | null; registryFreshness: string;
  providerUsage: unknown; reportedCost: unknown; normalizedUsage: unknown;
  purpose?: "agent" | "compaction";
  diagnostics?: ModelDiagnostics;
  estimatedCost?: { amount: number; currency: "USD"; source: "frozen-pricing" } | null;
}
export function observeProvider(record: Inference, event: unknown) {
  if (!event || typeof event !== "object") return;
  const raw = event as Raw;
  const data = raw.response && typeof raw.response === "object" ? raw.response as Raw
    : raw.type === "message_start" && raw.message && typeof raw.message === "object" ? raw.message as Raw : raw;
  if (typeof data.model === "string" && data.model) {
    record.actualModel = data.model;
    record.actualModelSource = raw.type === "message_start" ? "provider-stream.message.model" : "provider-stream.model";
  } else if (typeof data.modelVersion === "string" && data.modelVersion) {
    record.actualModel = data.modelVersion; record.actualModelSource = "provider-stream.modelVersion";
  }
  if (typeof data.id === "string") record.providerResponseId = data.id;
  else if (typeof data.responseId === "string") record.providerResponseId = data.responseId;
  const usage = data.usage ?? data.usageMetadata;
  if (usage && typeof usage === "object") {
    const u = usage as Raw;
    const allowed: Raw = {};
    for (const key of ["prompt_tokens", "completion_tokens", "total_tokens", "input_tokens", "output_tokens", "cost",
      "cache_read_input_tokens", "cache_creation_input_tokens", "promptTokenCount", "candidatesTokenCount",
      "cachedContentTokenCount", "thoughtsTokenCount", "totalTokenCount"]) {
      if (typeof u[key] === "number" && Number.isFinite(u[key]) && (u[key] as number) >= 0) allowed[key] = u[key];
    }
    record.providerUsage = { ...(record.providerUsage as Raw ?? {}), ...allowed };
    if (typeof allowed.cost === "number") record.reportedCost = { amount: String(allowed.cost), currency: "USD", source: "provider-stream.usage.cost" };
  }
}

export class ContextCapacityError extends Error {}

/** Final transport boundary: SDK availability placeholders are never sent as
 * credentials. Secrets remain scoped to this provider runtime, not process.env.
 */
export function providerFetch(model: FrozenModel, credentials: Record<string, string>, transport: typeof fetch): typeof fetch {
  const auth = model.connection?.auth;
  if (!auth) return transport;
  if (auth.type === "api-key") return (input, init) => transport(input, { ...init, redirect: "error" });
  return (async (input, init) => {
    const request = new Request(input, init);
    const headers = new Headers(request.headers);
    for (const key of ["authorization", "x-api-key", "x-goog-api-key"]) headers.delete(key);
    if (auth.type === "header") {
      const value = credentials[auth.credentialRef];
      if (!value) throw new Error("Provider credential unavailable");
      headers.set(auth.headerName, (auth.prefix ?? "") + value);
    }
    const url = new URL(request.url);
    for (const key of ["key", "api_key"]) url.searchParams.delete(key);
    return transport(new Request(url, { method: request.method, headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer(),
      signal: request.signal, redirect: "error" }));
  }) as typeof fetch;
}

/** A clean text response is conversation, not a v14 goal submission. */
function finalText(message: AgentMessage | undefined): string | null {
  if (message?.role !== "assistant" || message.stopReason !== "stop" || message.errorMessage ||
      message.content.some(part => part.type === "toolCall")) return null;
  return message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
}

export interface ScheduledExecution {
  scheduler: ProviderScheduler; priority: Priority; credentials: Record<string, string>;
  initialSlot?: ExecutionSlot;
}

export class PiAdapter {
  private runtime!: ModelRuntime;
  private modelLimits = new Map<string, ReturnType<typeof resolveModelLimits>>();
  private calls = 0;
  private fatal = false;
  private sessions = new Set<AgentSession>();
  private slots = new Map<AgentSession, ExecutionSlot>();
  private schedulingEntries = new Map<AgentSession, SchedulingEvent[]>();
  private toolOnlyRounds = new Map<string, ToolOnlyRounds>();
  readonly store: Store;
  readonly workflow: AgentWorkflow;
  readonly registry: Registry;
  readonly selected: string;
  private apiKey: string;
  readonly workspace: string;
  readonly maxCalls: number;
  readonly promptTimeoutMs: number;
  readonly scripted?: ScriptedResponses;
  private execution?: ScheduledExecution;
  constructor(store: Store, workflow: AgentWorkflow, registry: Registry,
    selected: string, apiKey: string, workspace: string,
    maxCalls = 0,
    scripted?: ScriptedResponses, promptTimeoutMs = 0, execution?: ScheduledExecution) {
    this.execution = execution;
    this.scripted = scripted;
    this.promptTimeoutMs = promptTimeoutMs;
    this.store = store; this.workflow = workflow; this.registry = registry;
    this.selected = selected; this.apiKey = apiKey; this.workspace = workspace;
    this.maxCalls = maxCalls;
    this.workflow.flushSessions = async () => {
      for (const session of this.sessions) await this.persist(session);
    };
  }
  async persist(session: AgentSession) {
    // Timer callbacks must not mutate a native file while a checkpoint is being
    // captured/Git-published. Drain scheduling diagnostics at awaited boundaries.
    const scheduled = this.schedulingEntries.get(session);
    for (const event of scheduled?.splice(0) ?? []) session.sessionManager.appendCustomEntry("refainery-scheduling", event);
    const publication = await captureSession(this.store, this.workflow.prefix, session);
    if (publication) await this.workflow.recordSession(publication);
    return publication;
  }
  /** Release retired conversation memory after its final durable publication. */
  dispose(session: AgentSession) {
    session.dispose();
    this.slots.get(session)?.onEvent(undefined);
    this.slots.get(session)?.close(); this.slots.delete(session);
    this.schedulingEntries.delete(session); this.sessions.delete(session);
  }
  async initialize() {
    const catalog = this.registry.current;
    const frozen = this.workflow.state.configuration.models;
    const models = frozen.map(frozenModel => {
      const entry = catalog?.models.find(m => m.id === frozenModel.modelId);
      if (!frozenModel.connection && !entry?.supported_parameters?.includes("tools")) {
        throw new Error("Selected model lacks verified catalog capacity/tools");
      }
      const limits = resolveModelLimits(frozenModel, frozenModel.connection ? frozenModel.contextWindow : entry!.context_length);
      this.modelLimits.set(bindingKey({ provider: frozenModel.provider, model: frozenModel.modelId }), limits);
      const price = (key: string, normalized: "input" | "output" | "cacheRead" | "cacheWrite") => {
        if (frozenModel.connection) return frozenModel.pricing?.[normalized] ?? 0;
        const n = Number(entry?.pricing?.[key]);
        return Number.isFinite(n) && n >= 0 ? n * 1000000 : 0;
      };
      return { id: frozenModel.modelId, name: frozenModel.modelId,
        api: frozenModel.connection ? apiFor(frozenModel.connection.adapter) : "openai-completions" as const,
        reasoning: frozenModel.reasoning ?? true,
        input: frozenModel.input ?? ["text" as const], contextWindow: limits.contextWindow,
        maxTokens: frozenModel.maxOutputTokens ?? limits.contextWindow,
        cost: { input: price("prompt", "input"), output: price("completion", "output"),
          cacheRead: price("input_cache_read", "cacheRead"), cacheWrite: price("input_cache_write", "cacheWrite") } };
    });
    this.runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
    if (this.scripted) {
      const faux = fauxProvider({ provider: "faux", api: "refainery-scripted",
        models: models.map(({ id, contextWindow, maxTokens }) => ({ id, contextWindow,
          ...(this.workflow.state.configuration.models.find(model => model.modelId === id)?.maxOutputTokens !== undefined
            ? { maxTokens } : {}) })),
        tokenSize: { min: 4, max: 4 } });
      this.scripted.bind(faux);
      this.runtime.registerNativeProvider(faux.provider);
      return;
    }
    for (const provider of new Set(frozen.map(m => m.provider))) {
      const connection = frozen.find(m => m.provider === provider)?.connection;
      this.runtime.registerProvider(provider, {
        api: connection ? apiFor(connection.adapter) : "openai-completions",
        baseUrl: connection?.baseUrl ?? "https://openrouter.ai/api/v1",
        models: models.filter((_, index) => frozen[index].provider === provider),
      });
      const auth = connection?.auth;
      const key = auth && auth.type !== "none" ? this.execution?.credentials[auth.credentialRef] : undefined;
      if (auth && auth.type !== "none" && !key) throw new Error("Provider credential unavailable");
      // Pi requires an available credential. None/header transports remove this
      // non-secret placeholder at the final HTTP boundary below.
      await this.runtime.setRuntimeApiKey(provider, connection ? key ?? "refainery-no-auth" : this.apiKey);
    }
    this.apiKey = "";
  }
  async create(personality: Pick<AgentDefinition, "id" | "instructions" | "availableTools" | "allowedSkills">,
    name: string, binding: AgentSessionBinding) {
    if (this.workflow.state.schemaVersion !== 3 || !binding) throw new Error("Catalog agent binding required");
    const scoped = this.workflow.scopedGoals;
    const root = binding.root;
    const text = binding.prompts;
    const lifecycle = binding.lifecycle;
    // In current configs continuation is explicit guidance, not a root privilege.
    const continuesAfterFinal = lifecycle ? hasMessage(lifecycle.finalAnswer) : root;
    const firstReply = text.firstReply ?? "";
    const finalAnswer = text.finalAnswer ?? "";
    const contextHandbackPrompt = text.contextHandback ?? "";
    let contextHandback = false;
    let summarizing = false;
    let contextFailure: ContextCapacityError | undefined;
    const yielded = binding.yielded;
    const action = binding.action;
    const runRoot = this.store.path(this.workflow.prefix);
    const agentDir = this.store.path(this.workflow.prefix, "pi-private", personality.id);
    await mkdir(agentDir, { recursive: true, mode: 0o700 });
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error("Invalid session name");
    const manager = SessionManager.create(this.workspace, this.store.path(this.workflow.prefix, "sessions"));
    const sessionFile = this.store.path(this.workflow.prefix, "sessions", `${name}.jsonl`);
    if ([...this.sessions].some(session => session.sessionFile === sessionFile)) throw new Error("Session already exists");
    try { await lstat(sessionFile); throw new Error("Session already exists"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    manager.setSessionFile(sessionFile);
    const sessionId = manager.getSessionId();
    const path = relative(runRoot, manager.getSessionFile()!);
    const web = await import(pathToFileURL(this.store.path(this.workflow.prefix, "config/extensions/web-search.ts")).href);
    const workflow = await import(pathToFileURL(this.store.path(this.workflow.prefix, "config/extensions/workflow.ts")).href);
    const skills = await import(pathToFileURL(this.store.path(this.workflow.prefix, "config/extensions/skills.ts")).href);
    const configuration = this.workflow.state.configuration;
    const hostTools = configuration.hostTools && await import(
      pathToFileURL(this.store.path(this.workflow.prefix, "config/extensions/host-tools.ts")).href);
    const guidance = configuration.guidance;
    const fallback = configuration.models[0];
    const selected = modelBinding(configuration.agents.find(agent => agent.id === personality.id)?.model,
      { provider: fallback.provider, model: this.selected });
    const model = this.runtime.getModel(selected.provider, selected.model);
    const limits = this.modelLimits.get(bindingKey(selected));
    if (!model || !limits) throw new Error("Configured model unavailable");
    const frozenModel = configuration.models.find(entry => entry.provider === selected.provider && entry.modelId === selected.model)!;
    const outputCapacity = frozenModel.maxOutputTokens;
    let gate: ExecutionSlot | undefined;
    const settingsManager = SettingsManager.inMemory({
      // Current agents use Pi's native compaction and retained tail. Only v2
      // compatibility runs use detection plus conversation rollover.
      compaction: { enabled: true, reserveTokens: limits.compactionReserveTokens,
        ...(!scoped ? { keepRecentTokens: 0 } : {}) },
      cacheWarming: "off", defaultTools: [],
      retry: { enabled: false, provider: { maxRetries: 0 } },
      enableInstallTelemetry: false, enableAnalytics: false,
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: this.workspace, agentDir, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      systemPrompt: personality.instructions,
      extensionFactories: [
        // Faux has no provider-native web transport and must never contact live services.
        web.createWebSearchExtension(this.scripted ? [] : personality.availableTools,
          { ...model, nativeProvider: frozenModel.connection?.adapter === "openrouter" ? "openrouter"
            : frozenModel.connection?.adapter === "openai-responses" ? "openai" : model.provider },
          () => !contextHandback && this.workflow.state.pendingAction?.kind !== "finish"),
        skills.createSkillsExtension(Type, configuration.skills ?? [], personality.allowedSkills ?? [], guidance.toolDescriptions),
        ...(hostTools ? [hostTools.createHostToolsExtension(Type, configuration.hostTools, personality.availableTools,
          !this.scripted && process.env.REFAINERY_MODE === "prod" ? "/run/refainery-host-tools/bridge.sock" : undefined)] : []),
        workflow.createWorkflowExtension(Type, personality.availableTools,
          async (callId: string, name: string, args: Raw) => {
            if (this.fatal) throw new Error("Run halted");
            try {
              const result = await action(sessionId, callId, name, args);
              // No inference (including post-run compaction) after a terminal
              // action. A suspended parent reenables compaction when resumed.
              if (scoped && this.workflow.state.pendingAction) settingsManager.setCompactionEnabled(false);
              if (name === "update_goal") session.setActiveToolsByName([]);
              return result;
            } catch (error) {
              if (this.workflow.requiresRecovery) {
                this.fatal = true;
                session.agent.abort();
              }
              throw error;
            }
          }, binding.allowedAgents, guidance.toolDescriptions, scoped ? undefined : guidance.legacy!.unavailableToolDescription),
        (pi: ExtensionAPI) => {
          if (lifecycle) pi.on("before_agent_start", event => {
            // An explicitly empty base must not trigger Pi's default personality.
            event.systemPromptOptions.forceSystemPrompt = personality.instructions;
          });
          pi.on("session_compact", async () => {
            if (!scoped) return;
            summarizing = false;
            try { await this.persist(session); }
            catch { this.fatal = true; void session.abort(); }
          });
          pi.on("session_compact_failed", event => {
            if (!scoped) return;
            summarizing = false;
            contextFailure = new ContextCapacityError(event.errorMessage ?? "Context compaction was aborted.");
            this.fatal = true; void session.abort();
          });
          pi.on("session_before_compact", async (event) => {
            if (scoped) {
              if (this.fatal) return { cancel: true };
              summarizing = true;
              return; // Pi owns summary generation, context rebuilding and overflow recovery.
            }
            try {
              if (event.reason === "manual" || this.fatal || contextHandback || yielded() ||
                  (!continuesAfterFinal && finalText(session.messages.at(-1))?.trim())) return { cancel: true };
              // Latch once so the reserve can be used for handoff, not repeated
              // compaction notifications. Never prompt recursively in this hook.
              settingsManager.setCompactionEnabled(false);
              if (event.reason !== "threshold") {
                contextFailure = new ContextCapacityError("Provider context overflow reached before a safe handoff.");
                this.fatal = true;
                session.agent.abort();
              } else {
                contextHandback = true;
                session.sessionManager.appendCustomEntry("refainery-context-handback", {
                  reason: event.reason, tokensBefore: event.preparation.tokensBefore, ...limits,
                });
                session.setActiveToolsByName([]);
                // Pi persists system-role steering as application/developer
                // instructions. Its provider adapter chooses developer/system
                // wire roles; custom messages would instead become user text.
                session.agent.steer({ role: "system", content: contextHandbackPrompt, timestamp: Date.now() });
              }
            } catch {
              // Extension errors must never fall through to Pi's compactor.
              contextFailure = new ContextCapacityError("Could not prepare the context-limit handoff.");
              this.fatal = true;
              session.agent.abort();
            }
            return { cancel: true };
          });
        },
      ],
    });
    await resourceLoader.reload();
    if (resourceLoader.getExtensions().errors.length) throw new Error("Extension loading failed");
    const expected = personality.availableTools.filter((id) => !["web_search", "web_fetch"].includes(id)).sort();
    // Pi owns local file/shell execution, cancellation, image reads, and output
    // handling. Application extensions add workflow/skills, not replacement tools.
    const { session } = await createAgentSession({ cwd: this.workspace, agentDir, model,
      modelRuntime: this.runtime, sessionManager: manager, settingsManager, resourceLoader,
      thinkingLevel: "off", tools: expected });
    await session.bindExtensions({});
    this.sessions.add(session);
    gate = binding.instanceId === "agent-001" && this.execution?.initialSlot && this.execution.initialSlot.phase !== "closed"
      ? this.execution.initialSlot
      : this.execution?.scheduler.session({ requestId: this.workflow.state.requestId,
        agentId: binding.instanceId, provider: selected.provider, model: selected.model, priority: this.execution.priority });
    if (gate) {
      this.slots.set(session, gate);
      const entries: SchedulingEvent[] = []; this.schedulingEntries.set(session, entries);
      gate.onEvent(event => entries.push({ ...event }));
    }
    session.agent.toolExecution = "sequential";
    if (lifecycle) session.agent.steeringMode = "all";
    // Operator-configured calls use frozen extension/native Pi executors, not
    // the model's active-tool set. Never activate a tool just to inject it.
    const injectionTools = lifecycle ? lifecycleTools(this.workspace, async (callId, name, args) => {
      if (!binding?.injectedAction) throw new Error("No harness tool host configured");
      return binding.injectedAction(sessionId, callId, name, args);
    }, configuration.skills ?? [], personality.allowedSkills ?? [], {
      workflow: workflow.createWorkflowExtension, skills: skills.createSkillsExtension,
    }) : undefined;
    const injectionAbort = new AbortController();
    const originalAbort = session.agent.abort.bind(session.agent);
    session.agent.abort = () => { injectionAbort.abort(); originalAbort(); };
    const injectedMessages = async (event: LifecycleName, message: LifecycleMessage,
      role: "user" | "assistant" | "system", includeText = true): Promise<AgentMessage[]> => {
      const result: AgentMessage[] = [];
      const assistant = (content: any[], stopReason: "stop" | "toolUse"): AgentMessage => ({
        role: "assistant", content, stopReason, api: model.api, provider: "refainery",
        model: `lifecycle:${event}`, timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
      if (includeText && message.text.trim()) result.push(role === "assistant"
        ? assistant([{ type: "text", text: message.text }], "stop")
        : { role, content: message.text, timestamp: Date.now() });
      for (const name of message.tools) {
        if (this.fatal || injectionAbort.signal.aborted) throw new Error("Run halted");
        const tool = injectionTools!.get(name);
        if (!tool) throw new Error(`Configured tool missing: ${name}`);
        const callId = identity("injected");
        manager.appendCustomEntry("refainery-tool-injection", { event, name, callId });
        result.push(assistant([{ type: "toolCall", id: callId, name, arguments: {} }], "toolUse"));
        let output;
        try {
          await gate?.beforeTool(injectionAbort.signal);
          output = await tool.execute(callId, {}, injectionAbort.signal);
        } catch (error) {
          if (injectionAbort.signal.aborted || this.execution?.scheduler.halted) throw error;
          output = { content: [{ type: "text", text: error instanceof Error ? error.message : "Tool failed" }], isError: true };
        } finally { gate?.afterTool(); }
        result.push({ role: "toolResult", toolCallId: callId, toolName: name,
          content: output.content, isError: output.isError === true, timestamp: Date.now(),
          details: { source: "harness-injection", event, result: output.details } });
      }
      return result;
    };
    let pendingLifecycle: LifecycleInput | undefined;
    let firstLifecycle = true;
    // AgentSession prepares the system/user messages and retains its lifecycle.
    // Add the seed to that first message batch so Pi persists it in order and
    // sends it as assistant history, not as a custom (user-role) message.
    const agentPrompt = session.agent.prompt.bind(session.agent);
    let seedPending = root || !!firstReply.trim();
    session.agent.prompt = async (input, images?: ImageContent[]) => {
      if (lifecycle && Array.isArray(input) && pendingLifecycle) {
        const pending = pendingLifecycle;
        pendingLifecycle = undefined;
        const extra: AgentMessage[] = [];
        if (pending.data !== undefined) extra.push({ role: "custom", customType: "refainery-child-result",
          content: guidance.childResultPrefix + JSON.stringify(pending.data),
          display: true, details: { source: "harness-event", event: pending.event, result: pending.data }, timestamp: Date.now() });
        extra.push(...await injectedMessages(pending.event, pending.message, "user", false));
        if (firstLifecycle) {
          firstLifecycle = false;
          extra.push(...await injectedMessages("firstReply", lifecycle.firstReply, "assistant"));
        }
        await agentPrompt([...input, ...extra]);
      } else if (!lifecycle && seedPending && Array.isArray(input) && input.some((message) => message.role === "user")) {
        const seed: AgentMessage[] = [];
        const metadata = {
          api: model.api, provider: "refainery", timestamp: Date.now(),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        if (firstReply.trim()) seed.push({ ...metadata, role: "assistant", model: "firstReply",
          content: [{ type: "text", text: firstReply }], stopReason: "stop" });
        if (root && personality.availableTools.includes("get_goal")) {
          const callId = identity("seed-goal");
          const goal = await action(sessionId, callId, "get_goal", {});
          seed.push({ ...metadata, role: "assistant", model: "seeded-get-goal", stopReason: "toolUse",
            content: [{ type: "toolCall", id: callId, name: "get_goal", arguments: {} }] },
          { role: "toolResult", toolCallId: callId, toolName: "get_goal", isError: false,
            content: [{ type: "text", text: JSON.stringify(goal) }],
            details: { source: "harness-startup" }, timestamp: Date.now() });
          manager.appendCustomEntry("refainery-seeded-get-goal", { callId, source: "harness-startup" });
        }
        seedPending = false;
        await agentPrompt([...input, ...seed]);
      } else if (typeof input === "string") {
        await agentPrompt(input, images);
      } else {
        await agentPrompt(input);
      }
    };
    // Explicit tool selection overrides extension activation defaults in Pi.
    // Verify registration first: Pi otherwise silently ignores unknown names.
    const registered = session.getAllTools().map((tool) => tool.name);
    if (expected.some((name) => !registered.includes(name))) {
      this.dispose(session); throw new Error("Expected workflow tool not registered");
    }
    session.setActiveToolsByName(expected);
    if (JSON.stringify(session.getActiveToolNames().sort()) !== JSON.stringify(expected)) {
      this.dispose(session); throw new Error("Unexpected active tool set");
    }
    // Key by instance, not definition/session: siblings are independent, and
    // compaction, child handoff, or legacy rollover cannot erase the streak.
    const toolOnlyRounds = this.toolOnlyRounds.get(binding.instanceId) ?? new ToolOnlyRounds();
    this.toolOnlyRounds.set(binding.instanceId, toolOnlyRounds);
    const queueToolLoopCheck = () => {
      if (!toolOnlyRounds.due || this.fatal || contextHandback || injectionAbort.signal.aborted || yielded() ||
          this.workflow.state.status !== "running" || this.workflow.state.activeAgentId !== binding.instanceId ||
          this.workflow.instance(binding.instanceId).status !== "running") return;
      try {
        // Native custom steering is persisted and sent as user-role context.
        // System-role steering would be discarded by the v3 forced-system-prompt
        // projection. Never wake a terminated/delegating agent to deliver this.
        session.agent.steer({ role: "custom", customType: "refainery-tool-loop-check",
          content: guidance.toolOnlyLoopPrompt, display: true,
          details: { source: "harness-event", agentInstanceId: binding.instanceId, rounds: toolOnlyRoundInterval },
          timestamp: Date.now() });
        toolOnlyRounds.prompted();
      } catch {
        this.fatal = true; session.agent.abort();
        throw new Error("Cannot queue tool-only loop check");
      }
    };
    const oldBefore = session.agent.beforeToolCall;
    session.agent.beforeToolCall = async (context, signal) => {
      if (this.fatal || signal?.aborted) return { block: true, reason: "Run halted" };
      const terminal = ["spawn_agent", "update_goal"];
      const calls = context.assistantMessage.content.filter((c) => c.type === "toolCall");
      if (calls.some((c) => terminal.includes(c.name)) && calls.length !== 1) {
        return { block: true, reason: guidance.terminalCallRequired };
      }
      if (contextHandback) return { block: true, reason: guidance.legacy!.handbackRequired };
      if (this.workflow.state.pendingAction?.kind === "finish") return { block: true, reason: guidance.goalSummaryRequired };
      return oldBefore?.(context, signal);
    };
    let current: Inference | null = null;
    const recordResult = async (record: Inference, message: Extract<AgentMessage, { role: "assistant" }>) => {
      record.revision = 2; record.endedAt = now(); record.status = message.stopReason;
      record.normalizedUsage = { input: message.usage.input, output: message.usage.output,
        cacheRead: message.usage.cacheRead, cacheWrite: message.usage.cacheWrite,
        source: this.scripted ? "faux-estimate" : "pi-normalized", completeness: "not-independently-verified" };
      if (frozenModel.connection) {
        let total = 0, known = true;
        for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
          const count = message.usage[key], rate = frozenModel.pricing?.[key];
          if (count && rate == null) known = false;
          else if (rate != null) total += count * rate / 1e6;
        }
        record.estimatedCost = known && Number.isFinite(total) && frozenModel.pricing ? { amount: total, currency: "USD", source: "frozen-pricing" } : null;
      }
      try {
        if (record.diagnostics && ["error", "aborted"].includes(message.stopReason)) {
          observeFailure(record.diagnostics, message.errorMessage ?? "", "pi");
          // This custom entry stays outside model context and makes failures
          // inspectable even without a provider response ID for correlation.
          // The original Pi message is not rewritten.
          session.sessionManager.appendCustomEntry("refainery.model-failure", {
            inferenceId: record.id, ...record.diagnostics,
          });
        }
        await this.persist(session); await this.workflow.recordInference(record);
      } catch { this.fatal = true; void session.abort(); throw new Error("Cannot persist inference result"); }
    };
    const oldRaw = session.agent.onProviderStreamEvent;
    session.agent.onProviderStreamEvent = async (event, metadata) => {
      if (current) observeProvider(current, event);
      await oldRaw?.(event, metadata);
    };
    const original = session.agent.streamFunction;
    session.agent.streamFunction = async (requested, context, options) => {
      await gate?.beforeModel(options?.signal);
      if (this.fatal) throw new Error("Run halted");
      if (this.maxCalls > 0 && this.calls >= this.maxCalls) {
        throw new Error(`Inference budget exhausted (${this.calls}/${this.maxCalls} calls)`);
      }
      this.calls++;
      const record: Inference = { schemaVersion: 2, id: identity("call"), runId: this.workflow.state.runId,
        ...(scoped ? { purpose: summarizing ? "compaction" as const : "agent" as const } : {}),
        sessionId, agentId: personality.id, agentInstanceId: binding.instanceId,
        revision: 1, startedAt: now(), endedAt: null,
        status: "started", provider: requested.provider, requestedModel: requested.id,
        actualModel: null, actualModelSource: null, providerResponseId: null,
        ...(frozenModel.connection ? { registrySnapshotId: frozenModel.registrySnapshotId ?? null, registryFreshness: "frozen" }
          : this.registry.reference()), providerUsage: null, reportedCost: null, normalizedUsage: null,
        ...(frozenModel.connection ? { estimatedCost: null } : {}),
        diagnostics: { schemaVersion: 1, contextWindow: limits.contextWindow,
          compactionReserveTokens: limits.compactionReserveTokens } };
      const diagnostics = record.diagnostics!;
      current = record;
      try { await this.persist(session); await this.workflow.recordInference(record); }
      catch { current = null; this.fatal = true; throw new Error("Cannot persist inference intent"); }
      let stream: Awaited<ReturnType<typeof original>>;
      try { stream = await original(requested, context, {
        ...options,
        // Pi 1.5's Google transport rejects custom fetch. Keep its native API-key
        // client instead of swapping global fetch/credentials or inventing a proxy.
        // This transport consequently has stream/payload, not HTTP-body diagnostics.
        fetch: frozenModel.connection?.adapter === "google-generative-ai" ? undefined
          : diagnosticFetch(diagnostics, providerFetch(frozenModel, this.execution?.credentials ?? {}, options?.fetch ?? globalThis.fetch)),
        onProviderStreamEvent: async (event, model) => {
          observeStreamFailure(diagnostics, event);
          await options?.onProviderStreamEvent?.(event, model);
        },
        // Pi's simple streaming API derives a token budget from model metadata.
        // Remove it at the final wire boundary, after existing payload hooks,
        // rather than substituting a larger arbitrary cap. The provider owns
        // its capacity/defaults.
        onPayload: async (payload, model) => {
          const transformed = await options?.onPayload?.(payload, model);
          // Native summarization may budget against real output metadata. If
          // the catalog has none, retain the existing provider-managed policy.
          const outgoing = { ...(transformed ?? payload) as Raw };
          if ((!frozenModel.connection || ["openai-completions", "openai-responses"].includes(apiFor(frozenModel.connection.adapter))) &&
              (record.purpose !== "compaction" || outputCapacity === undefined)) {
            delete outgoing.max_tokens;
            delete outgoing.max_completion_tokens;
            delete outgoing.max_output_tokens;
          }
          if (frozenModel.connection?.adapter === "google-generative-ai" &&
              (record.purpose !== "compaction" || outputCapacity === undefined)) {
            const config = { ...outgoing.config as Raw }; delete config.maxOutputTokens; outgoing.config = config;
          }
          observeRequest(diagnostics, outgoing);
          return outgoing;
        },
      }); } catch (error) { gate?.afterModel(); throw error; }
      if (record.purpose === "compaction") {
        // Pi consumes summary streams through result(), not agent message_end.
        // Account for every summary call (including split summaries) in the same
        // run budget and durable inference journal, without treating it as a report.
        const result = stream.result.bind(stream);
        let recorded: ReturnType<typeof result> | undefined;
        stream.result = () => recorded ??= (async () => {
          const message = await result();
          if (current === record) current = null;
          gate?.afterModel(); // Streaming ended; persistence is not another model response.
          await recordResult(record, message);
          if (!finalText(message)?.trim()) {
            throw new ContextCapacityError(message.errorMessage || "Compaction did not produce a clean, nonempty summary.");
          }
          return message;
        })();
      }
      return stream;
    };
    // Agent listeners are awaited before executing tools; persistence failure
    // blocks state-changing calls and all subsequent model dispatches.
    session.agent.subscribe(async (event) => {
      if (event.type === "tool_execution_start") { await gate?.beforeTool(injectionAbort.signal); return; }
      if (event.type === "tool_execution_end") { gate?.afterTool(); return; }
      if (event.type === "turn_end") {
        try {
          if (event.message.role === "assistant") {
            toolOnlyRounds.observe(event.message);
            if (!["error", "aborted", "length"].includes(event.message.stopReason)) queueToolLoopCheck();
          }
          await this.persist(session);
        } catch { this.fatal = true; session.agent.abort(); throw new Error("Cannot persist Pi turn"); }
        return;
      }
      if (event.type !== "message_end" || event.message.role !== "assistant") return;
      // Legacy rollover cannot recover an overflow. Current native compaction
      // may omit an attempt from model context; raw history remains durable.
      if (!scoped && ["error", "aborted", "length"].includes(event.message.stopReason)) settingsManager.setCompactionEnabled(false);
      if (!current) return;
      const record = current; current = null;
      // Free/reassign execution ownership at the streaming boundary, before
      // durable bookkeeping. This awaited listener still forbids this agent's
      // tools from starting until its response has been safely published.
      gate?.afterModel();
      await recordResult(record, event.message);
    });
    return { session, sessionId, path, personality,
      get schedulingWaitMs() { return gate?.waitingMs ?? 0; },
      prompt: async (prompt: string | LifecycleInput, deadline?: number) => {
        if (this.scripted) this.scripted.agent = personality.id;
        if (scoped && !this.fatal) settingsManager.setCompactionEnabled(true);
        const timeout = deadline === undefined ? this.promptTimeoutMs : deadline - Date.now();
        if (deadline !== undefined && timeout <= 0) throw new Error("Prompt deadline expired during agent execution");
        let remaining = timeout, started = performance.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const arm = () => {
          if (timeout <= 0) return;
          started = performance.now();
          timer = setTimeout(() => { this.fatal = true; void session.abort(); }, Math.max(1, remaining));
        };
        arm();
        const unwatch = gate?.onWaiting(waiting => {
          if (timeout <= 0) return;
          if (waiting) { if (timer) clearTimeout(timer); timer = undefined; remaining -= performance.now() - started; }
          else arm();
        });
        try {
          const send = async (input: string | LifecycleInput) => {
            if (typeof input === "string") { await session.prompt(input); return; }
            pendingLifecycle = input;
            try { await session.prompt(input.message.text); }
            finally { pendingLifecycle = undefined; }
          };
          // A threshold reached on spawn_agent waits until the parent's next
          // prompted phase; the child's text/tools must not reset its counter.
          queueToolLoopCheck();
          await send(prompt);
          const reminder = lifecycle?.finalAnswer;
          if (!this.fatal && (reminder ? hasMessage(reminder) : finalAnswer.trim())) {
            if (lifecycle || root) {
              // Any configured v3 reminder requests another turn, at any depth.
              // The v14 scheduler still requires explicit submission when the
              // reminder is empty; a plain response cannot complete a goal.
              while (!this.fatal && !contextHandback && !yielded() && finalText(session.messages.at(-1)) !== null) {
                await send(reminder ? { event: "finalAnswer", message: reminder } : finalAnswer);
              }
            } else if (finalText(session.messages.at(-1))?.trim() === "") {
              // Workers need no completion ceremony; only retry an empty reply.
              await send(reminder ? { event: "finalAnswer", message: reminder } : finalAnswer);
            }
          }
          if (contextFailure) throw contextFailure;
          if (this.fatal) throw new Error("Run halted");
          const last = session.messages.filter((message) => message.role === "assistant").at(-1);
          if (last?.role === "assistant" && ["error", "aborted", "length"].includes(last.stopReason)) {
            throw new Error("Pi turn did not finish successfully", { cause: last.errorMessage });
          }
          return { text: finalText(session.messages.at(-1)),
            stopReason: contextHandback ? "context-limit" as const : "final-response" as const };
        } finally {
          unwatch?.();
          if (timer !== undefined) clearTimeout(timer);
          gate?.release(yielded() ? "assignment-handoff" : "prompt-settled");
          if (!this.fatal) await this.persist(session);
        }
      },
    };
  }
}

export async function exportSession(store: Store, prefix: string, session: AgentSession, name: string) {
  // Pi writes its export; only publish an immutable durable file after success.
  const temp = store.path(prefix, "pi-private", `${name}.html`);
  await session.exportToHtml(temp);
  const native = await readFile(temp, "utf8");
  if (piExportDocument(native)?.content !== native) throw new Error("Unsupported Pi export template");
  const path = `exports/${name}.html`;
  await publish(store.path(prefix, path), native);
  if (session.sessionFile) {
    const handle = await open(session.sessionFile, "r");
    try { await handle.sync(); } finally { await handle.close(); }
    await syncDirectory(dirname(session.sessionFile));
    await syncDirectory(dirname(dirname(session.sessionFile)));
  }
  return { state: "saved" as const, path, error: null };
}
