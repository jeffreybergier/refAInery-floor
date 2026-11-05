import { createHash } from "node:crypto";
import { Store, now, identity, requestIdentity, localIdentity, numbered, requireText, readJSON, names, safeRead } from "./storage.ts";
import type { LegacyConfiguration } from "./legacy-config.ts";
import type { Inference } from "./pi.ts";
import { validateCheckpoint, validateRequest } from "./validation.ts";
import { Journal, applyChanges, changes, digest, readJournal } from "./journal.ts";
import { readSession, validatePublication, type SessionPublication } from "./sessions.ts";
import { readRunMetadata } from "./run-metadata.ts";
import { agentSessions, agentDocuments, type AgentCheckpoint } from "./agent-workflow.ts";
import { validateAgentCheckpoint } from "./agent-validation.ts";

export type RunCheckpoint = Checkpoint | AgentCheckpoint;
export const runSessions = (state: RunCheckpoint) => state.schemaVersion === 3
  ? agentSessions(state) : [...orchestratorSessions(state), ...state.tasks.flatMap(task => task.attempts)];
export const runExecutions = (state: RunCheckpoint) => state.schemaVersion === 3
  ? state.agents : [...state.orchestrator.turns, ...state.tasks.flatMap(task => task.attempts)];

export type TranscriptState = { state: "not-due" | "pending" | "saved" | "failed"; path: string | null; error: string | null };
export const notDue = (): TranscriptState => ({ state: "not-due", path: null, error: null });
export interface Execution {
  id: string; title: string; status: string; startedAt: string; endedAt: string | null;
}
export interface Attempt extends Execution {
  number: number; model: string; personality: string; sessionId: string; sessionPath: string;
  handover: string | null; transcript: TranscriptState; stopReason: string | null;
  review: string; reviewedAt: string | null; retryReason: null; planRevision?: string | null;
}
export interface Goal {
  objective: string;
  status: "active" | "complete" | "failed" | "blocked" | "paused";
}
export interface OrchestratorSession {
  sessionId: string; sessionPath: string; transcript: TranscriptState;
  startedAt: string; endedAt: string | null;
  stopReason: "context-limit" | "final-response" | "interrupted" | null;
  handover: string | null;
}
export interface OrchestratorTurn extends Execution {
  /** Optional only for historical single-session runs. */
  sessionId?: string; stopReason?: "context-limit";
}
/** Materialized control state, not a file. Configuration is frozen only once. */
export interface Checkpoint {
  schemaVersion: 2; runId: string; requestId: string; number: number; savedAt: string;
  status: string; phase: string; startedAt: string; endedAt: string | null;
  configuration: LegacyConfiguration & { id: string; models: { id: string; provider: string; modelId: string; contextWindow: number; compactionReserveTokens?: number }[]; orchestratorModel: string };
  /** Absent only in historical runs predating the goal protocol. */
  goal?: Goal;
  /** Read-only pre-v11 plan history. New runs omit these fields. */
  plan?: string | null; plans?: { path: string; turnId: string; at: string }[];
  orchestrator: { sessionId: string; sessionPath: string; transcript: TranscriptState;
    turns: OrchestratorTurn[]; sessions?: OrchestratorSession[] };
  tasks: { id: string; title: string; model: string; personality?: string; assignment: string; attempts: Attempt[] }[];
  decisions: { attemptId: string | null; at: string; action: string; summary: string; plan?: string | null }[];
  receipts: Record<string, { action: string; argsHash: string; result: unknown }>;
  pendingAction: { kind: "assign" | "finish"; outcome?: string; summary?: string } | null;
  failure: string | null; resultSummary: string | null;
}
export interface RequestRecord { schemaVersion: 1 | 2; id: string; prompt: string; receivedAt: string; source: string;
  rootAgent?: string; priority?: import("./scheduler.ts").Priority; sourceRequestId?: string }
/** Historical single-session records remain valid without synthesizing history. */
export const orchestratorSessions = (state: Checkpoint) => state.orchestrator.sessions ?? [state.orchestrator];
const withoutConfiguration = ({ configuration: _, ...state }: RunCheckpoint) => state;
const markdownPath = (path: string) => /^(plans|handovers)\/[a-zA-Z0-9_-]+\.md$/.test(path);

export class Workflow {
  state: Checkpoint;
  private poisoned = false;
  private committed?: Checkpoint;
  readonly store: Store;
  readonly journal: Journal;
  readonly publications = new Map<string, SessionPublication>();
  private documents = new Map<string, string>();
  /** Runner-owned, awaited boundaries. Never attach persistence to public listeners. */
  flushSessions: () => Promise<void> = async () => {};
  publishCheckpoint: () => Promise<void> = async () => {};
  constructor(store: Store, request: RequestRecord, configuration: Checkpoint["configuration"], runId = identity("run")) {
    this.store = store;
    const at = now();
    this.state = { schemaVersion: 2, runId, requestId: request.id, number: 0, savedAt: at,
      status: "running", phase: "created", startedAt: at, endedAt: null, configuration,
      goal: { objective: request.prompt, status: "active" },
      orchestrator: { sessionId: "", sessionPath: "", transcript: notDue(), turns: [] },
      tasks: [], decisions: [], receipts: {}, pendingAction: null, failure: null, resultSummary: null };
    this.journal = new Journal(store, this.prefix);
  }
  get prefix() { return `runs/${this.state.runId}`; }
  get requiresRecovery() { return this.poisoned || this.journal.degraded; }
  async save() {
    if (this.poisoned) throw new Error("Storage degraded; dispatch forbidden");
    const next = { ...structuredClone(this.state), number: this.state.number + 1, savedAt: now() };
    try {
      validateCheckpoint(next, this.committed);
      if (!this.committed) await this.store.save(`${this.prefix}/config/frozen.json`, next.configuration);
      await this.flushSessions();
      await this.journal.append("checkpoint", {
        configurationHash: digest(JSON.stringify(next.configuration)),
        changes: changes(this.committed ? withoutConfiguration(this.committed) : null, withoutConfiguration(next)),
      });
      this.state = next;
      this.committed = structuredClone(next);
      await this.publishCheckpoint();
    } catch (error) { this.poisoned = true; throw error; }
  }
  async recordSession(publication: SessionPublication) {
    validatePublication(publication);
    const previous = this.publications.get(publication.path);
    if (JSON.stringify(previous) === JSON.stringify(publication)) return;
    if (previous && (previous.sessionId !== publication.sessionId || previous.bytes > publication.bytes)) throw new Error("Session history changed");
    if (previous) await readSession(this.store, this.prefix, previous);
    await this.journal.append("session", publication);
    this.publications.set(publication.path, publication);
  }
  async recordInference(record: Inference) { await this.journal.append("inference", record); }
  async document(path: string, text: string) {
    if (!markdownPath(path) || this.documents.has(path)) throw new Error("Invalid or duplicate document");
    const content = requireText(text, Number.MAX_SAFE_INTEGER);
    try { await this.journal.append("document", { path, text: content }); }
    catch (error) { this.poisoned = true; throw error; }
    this.documents.set(path, text);
  }
  readDocument(path: string) {
    const text = this.documents.get(path);
    if (text === undefined) throw new Error("Missing accepted document");
    return text;
  }
  /** Register a fresh conversation only after a durable, closed predecessor. */
  async startOrchestrator(sessionId: string, sessionPath: string) {
    if (this.poisoned) throw new Error("Storage degraded");
    const orchestrator = this.state.orchestrator, previous = orchestrator.sessions?.at(-1);
    if (this.state.status !== "running" || this.state.pendingAction ||
        (orchestrator.sessionId && (!previous || previous.stopReason !== "context-limit" ||
         !previous.endedAt || !previous.handover || previous.transcript.state !== "saved" ||
         this.state.phase !== "rotating-orchestrator"))) throw new Error("Orchestrator predecessor is not durable");
    orchestrator.sessions ??= [];
    orchestrator.sessions.push({ sessionId, sessionPath, transcript: notDue(),
      startedAt: now(), endedAt: null, stopReason: null, handover: null });
    orchestrator.sessionId = sessionId;
    orchestrator.sessionPath = sessionPath;
    orchestrator.transcript = notDue();
    await this.save();
  }
  setOrchestratorTranscript(transcript: TranscriptState) {
    this.state.orchestrator.transcript = transcript;
    const session = this.state.orchestrator.sessions?.at(-1);
    if (session) session.transcript = structuredClone(transcript);
  }
  /** Retire only a clean context-limit response, never a pending goal action. */
  async handoffOrchestrator(sessionId: string, markdown: string) {
    if (this.poisoned) throw new Error("Storage degraded");
    const orchestrator = this.state.orchestrator, session = orchestrator.sessions?.at(-1);
    const turn = orchestrator.turns.at(-1);
    if (this.state.status !== "running" || this.state.goal?.status !== "active" ||
        this.state.phase !== "planning" || this.state.pendingAction || !session ||
        session.sessionId !== sessionId || session.endedAt || !turn || turn.endedAt ||
        turn.sessionId !== sessionId || !this.publications.has(session.sessionPath)) {
      throw new Error("Invalid orchestrator handoff");
    }
    const path = `handovers/orchestrator-${numbered(orchestrator.sessions!.length)}.md`;
    await this.document(path, requireText(markdown, Number.MAX_SAFE_INTEGER));
    const at = now();
    session.handover = path; session.stopReason = "context-limit"; session.endedAt = at;
    turn.endedAt = at; turn.status = "completed"; turn.stopReason = "context-limit";
    this.setOrchestratorTranscript({ state: "saved", path: session.sessionPath, error: null });
    this.state.phase = "rotating-orchestrator";
    await this.save();
  }
  /** Current control state, not a lossy reconstruction from the model handover. */
  orchestratorContext(): Record<string, unknown> {
    const state = this.state, attempt = state.tasks.at(-1)?.attempts.at(-1);
    return structuredClone({ runId: state.runId, requestId: state.requestId,
      checkpoint: state.number, status: state.status, phase: state.phase, goal: state.goal,
      tasks: state.tasks, decisions: state.decisions,
      receipts: state.receipts, pendingAction: state.pendingAction,
      orchestratorSessions: state.orchestrator.sessions,
      latestWorkerHandover: attempt?.handover
        ? { attemptId: attempt.id, review: attempt.review, text: this.readDocument(attempt.handover) } : null });
  }
  async beginTurn() {
    if (this.state.status !== "running") throw new Error("Run is not active");
    if (this.state.pendingAction) throw new Error("Unconsumed action");
    if (this.state.orchestrator.sessions?.at(-1)?.endedAt) throw new Error("Orchestrator session is closed");
    this.state.phase = "planning";
    this.state.orchestrator.turns.push({ id: identity("turn"), title: this.state.tasks.length ? "Review handover" : "Plan goal",
      status: "running", startedAt: now(), endedAt: null,
      ...(this.state.orchestrator.sessions ? { sessionId: this.state.orchestrator.sessionId } : {}) });
    await this.save();
  }
  async endTurn() {
    const turn = this.state.orchestrator.turns.at(-1)!;
    turn.endedAt = now(); turn.status = "completed";
    await this.save();
  }
  async finishGoal(summary: string) {
    const decision = this.state.pendingAction;
    if (this.state.status !== "running" || decision?.kind !== "finish" ||
        this.state.orchestrator.turns.at(-1)?.endedAt == null || this.state.orchestrator.transcript.state !== "saved") {
      throw new Error("Goal outcome is not durable");
    }
    const statuses: Record<string, string> = { complete: "completed", blocked: "blocked", paused: "paused" };
    const status = statuses[decision.outcome ?? ""];
    if (!status) throw new Error("Invalid outcome");
    this.state.resultSummary = requireText(summary, Number.MAX_SAFE_INTEGER);
    this.state.status = status;
    this.state.phase = status === "completed" ? "ended" : "waiting-for-user";
    this.state.endedAt = status === "completed" ? now() : null;
    this.state.pendingAction = null;
    const session = this.state.orchestrator.sessions?.at(-1);
    if (session) { session.endedAt = now(); session.stopReason = "final-response"; }
    await this.save();
  }
  /** Capture a settled worker response; never exposed as a model-callable tool. */
  async handback(sessionId: string, markdown: string, reason: "final-response" | "context-limit") {
    if (this.poisoned) throw new Error("Storage degraded");
    const attempt = this.state.tasks.at(-1)?.attempts.at(-1);
    if (this.state.status !== "running" || this.state.phase !== "executing" ||
        !attempt || attempt.sessionId !== sessionId || attempt.handover ||
        !["final-response", "context-limit"].includes(reason)) throw new Error("Invalid worker handback");
    const path = `handovers/${attempt.id}.md`;
    await this.document(path, requireText(markdown, Number.MAX_SAFE_INTEGER));
    attempt.handover = path;
    attempt.stopReason = reason;
    this.state.phase = "stopping-worker";
    await this.save();
  }
  async action(role: "orchestrator" | "subagent", sessionId: string, callId: string, name: string, args: Record<string, unknown>) {
    if (this.poisoned) throw new Error("Storage degraded");
    if (name === "get_goal") {
      const attempt = this.state.tasks.at(-1)?.attempts.at(-1);
      const authorized = role === "orchestrator"
        ? !!sessionId && sessionId === this.state.orchestrator.sessionId
        : this.state.phase === "executing" && attempt?.sessionId === sessionId && attempt.status === "running" && !attempt.handover;
      if (!authorized || !this.state.goal) throw new Error("Goal read not authorized");
      if (Object.keys(args).length) throw new Error("get_goal takes no arguments");
      return structuredClone(this.state.goal);
    }
    const key = `${sessionId}:${callId}`;
    const argsHash = createHash("sha256").update(JSON.stringify(args)).digest("hex");
    const previous = this.state.receipts[key];
    if (previous) {
      if (previous.action !== name || previous.argsHash !== argsHash) throw new Error("Call identity reused");
      return previous.result;
    }
    if (this.state.status !== "running") throw new Error("Run is not active");
    let result: unknown;
    if (role === "orchestrator") {
      const turn = this.state.orchestrator.turns.at(-1);
      if (sessionId !== this.state.orchestrator.sessionId || this.state.phase !== "planning" ||
          !turn || turn.endedAt || this.state.pendingAction) throw new Error("Not an active planning turn");
      if (name === "spawn_agent" || name === "update_goal") {
        if (this.state.goal?.status !== "active") throw new Error("Goal is not active");
        const summary = name === "spawn_agent" ? requireText(args.rationale) : `Goal marked ${String(args.status)}`;
        const last = this.state.tasks.at(-1)?.attempts.at(-1);
        if (last && (last.transcript.state !== "saved" || !last.endedAt)) throw new Error("Handback is not durable");
        if (name === "spawn_agent") {
          const allowed = this.state.configuration.subagentIds ?? ["worker"];
          if (typeof args.personality !== "string" || !allowed.includes(args.personality) || args.model !== "default") throw new Error("Selection outside frozen allowlist");
          const title = requireText(args.title, 512), assignment = requireText(args.assignment);
          this.state.tasks.push({ id: localIdentity("task", this.state.tasks.length + 1), title, model: "default", personality: args.personality, assignment, attempts: [] });
          this.state.pendingAction = { kind: "assign" };
        } else {
          if (Object.keys(args).length !== 1 || !["complete", "blocked", "paused"].includes(String(args.status))) throw new Error("Invalid goal status");
          this.state.goal.status = args.status as Goal["status"];
          this.state.pendingAction = { kind: "finish", outcome: String(args.status) };
        }
        if (last) { last.review = "decided"; last.reviewedAt = now(); }
        this.state.decisions.push({ attemptId: last?.id ?? null, at: now(), action: name, summary });
        result = { saved: true, action: name,
          // Preserve the legacy update_goal response shape without maintaining plan state.
          ...(name === "update_goal" ? { planRevision: null, goal: structuredClone(this.state.goal), next: "Return your final customer-facing summary." } : { yield: true }) };
      } else throw new Error("Tool not authorized for orchestrator");
    } else throw new Error("Tool not authorized for this attempt");
    this.state.receipts[key] = { action: name, argsHash, result };
    await this.save();
    return result;
  }
}

export async function enqueue(store: Store, prompt: string, rootAgent?: string): Promise<RequestRecord> {
  const request: RequestRecord = { schemaVersion: 1, id: requestIdentity(), prompt: requireText(prompt), receivedAt: now(), source: "manual",
    ...(rootAgent === undefined ? {} : { rootAgent }) };
  validateRequest(request);
  await store.save(`requests/${request.id}.json`, request);
  return request;
}
export async function queuedRequests(store: Store): Promise<RequestRecord[]> {
  const data = await loadProduction(store);
  for (const run of data.runs) {
    const state = run.checkpoints.at(-1)!;
    if (run.journal.incomplete) throw new Error("Incomplete journal requires explicit recovery");
    if (!run.metadata.isArchived && (!["completed", "failed"].includes(state.status) || state.phase !== "ended")) {
      throw new Error(`Unfinished run ${run.id} requires explicit recovery or archiving`);
    }
  }
  const used = new Set(data.runs.map(run => run.requestId));
  return data.requests.filter(r => !used.has(r.id)).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id));
}

export class UnsupportedRunError extends Error {
  readonly status = 422;
  constructor() {
    super("Unsupported run format. The chat viewer requires storage v3 with refainery-tools-v14; pre-production history is not migrated.");
  }
}

/** Current chat contract. Legacy execution/inspection APIs are separate from
 * the viewer and do not opt into this boundary. */
export async function loadCurrentRun(store: Store, id: string,
  verifySession?: (publication: SessionPublication) => Promise<void>) {
  const run = await loadRun(store, id, verifySession, true);
  if (run.state.schemaVersion !== 3) throw new UnsupportedRunError();
  return { ...run, state: run.state };
}

/** Rebuild control state without loading Pi or executing frozen extensions.
 * Internal index readers can supply a prefix verifier to defer native parsing;
 * they must validate the native tree/history before publishing their projection.
 * Ordinary execution/readers always use the complete native validator. */
export async function loadRun(store: Store, id: string,
  verifySession?: (publication: SessionPublication) => Promise<void>, currentOnly = false) {
  if (!/^run-[a-zA-Z0-9-]+$/.test(id)) throw new Error("Invalid run directory");
  const prefix = `runs/${id}`;
  const configuration = JSON.parse(await safeRead(store.root, `${prefix}/config/frozen.json`));
  if (currentOnly && (configuration.schemaVersion !== 3 ||
      configuration.toolCatalogVersion !== "refainery-tools-v14")) throw new UnsupportedRunError();
  const { entries, incomplete } = await readJournal(store, prefix);
  let state: RunCheckpoint | undefined;
  const history: { number: number; savedAt: string; phase: string; status: string; sequence: number }[] = [];
  const documents = new Map<string, string>(), sessions = new Map<string, SessionPublication>(), inferences = new Map<string, Inference>();
  let sandbox: unknown = null;
  let execution: { mode: string; tools: string; workspace: string } | null = null;
  for (const entry of entries) {
    const data = entry.data as Record<string, any>;
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid journal data");
    if (entry.type === "checkpoint") {
      if (data.configurationHash !== digest(JSON.stringify(configuration))) throw new Error("Frozen configuration changed");
      const projection = applyChanges(state ? withoutConfiguration(state) : null, data.changes) as object;
      if (Object.hasOwn(projection, "configuration")) throw new Error("Configuration in checkpoint delta");
      const next = { ...projection, configuration } as RunCheckpoint;
      if (currentOnly && next.schemaVersion !== 3) throw new UnsupportedRunError();
      if (state && state.schemaVersion !== next.schemaVersion) throw new Error("Changed checkpoint version");
      if (next.schemaVersion === 3) validateAgentCheckpoint(next, state as AgentCheckpoint | undefined);
      else validateCheckpoint(next, state as Checkpoint | undefined);
      if (next.runId !== id || next.number !== history.length + 1) throw new Error("Invalid checkpoint chain");
      state = next;
      history.push({ number: next.number, savedAt: next.savedAt, phase: next.phase, status: next.status, sequence: entry.sequence });
    } else if (!state) throw new Error("Journal must start with a checkpoint");
    else if (entry.type === "document") {
      if (typeof data.path !== "string" || !markdownPath(data.path) || documents.has(data.path)) throw new Error("Invalid journal document");
      documents.set(data.path, requireText(data.text, Number.MAX_SAFE_INTEGER));
    } else if (entry.type === "session") {
      validatePublication(data);
      const previous = sessions.get(data.path);
      if (previous && (previous.sessionId !== data.sessionId || previous.bytes > data.bytes || previous.entries > data.entries)) throw new Error("Session history changed");
      sessions.set(data.path, data);
    } else if (entry.type === "inference") {
      const record = data as Inference, previous = inferences.get(record.id);
      const identities = runSessions(state);
      const agent = state.schemaVersion === 3 ? state.agents.find(agent => agent.id === record.agentInstanceId) : null;
      if (Object.hasOwn(record, "estimatedCost") && record.estimatedCost !== null) {
        const estimate = record.estimatedCost;
        if (!estimate || typeof estimate !== "object" || Object.keys(estimate).sort().join() !== "amount,currency,source" ||
            estimate.currency !== "USD" || estimate.source !== "frozen-pricing" || record.revision !== 2 ||
            typeof estimate.amount !== "number" || !Number.isFinite(estimate.amount) || estimate.amount < 0) throw new Error("Invalid inference estimate");
      }
      if ((state.schemaVersion === 3 ? record.schemaVersion !== 2 || !agent || agent.agent !== record.agentId ||
            !agent.sessions.some(session => session.sessionId === record.sessionId) || record.personalityId !== undefined
          : record.schemaVersion !== 1 || typeof record.personalityId !== "string" || !record.personalityId) ||
          record.runId !== id || typeof record.id !== "string" || !/^call-[\w-]+$/.test(record.id) ||
          !identities.some(identity => identity.sessionId === record.sessionId) ||
          [record.provider, record.requestedModel].some(value => typeof value !== "string" || !value) ||
          [record.actualModel, record.actualModelSource, record.providerResponseId, record.registrySnapshotId].some(value => value !== null && typeof value !== "string") ||
          (record.purpose !== undefined && !["agent", "compaction"].includes(record.purpose)) ||
          !["fresh", "stale", "unavailable", "frozen"].includes(record.registryFreshness) ||
          (record.revision === 2 && !["stop", "length", "toolUse", "error", "aborted", "deferred"].includes(record.status)) ||
          ![1, 2].includes(record.revision) || record.revision !== (previous ? 2 : 1) || previous?.revision === 2 ||
          typeof record.sessionId !== "string" || typeof record.startedAt !== "string" || !Number.isFinite(Date.parse(record.startedAt)) ||
          (record.revision === 1 ? record.endedAt !== null || record.status !== "started" : !Number.isFinite(Date.parse(record.endedAt ?? ""))) ||
          (previous && ["schemaVersion", "runId", "sessionId", "personalityId", "agentId", "agentInstanceId", "purpose", "startedAt", "provider", "requestedModel", "registrySnapshotId", "registryFreshness"].some(key => data[key] !== (previous as unknown as Record<string, unknown>)[key]))) throw new Error("Invalid inference record");
      inferences.set(record.id, record);
    } else if (entry.type === "sandbox") {
      if (sandbox !== null || execution !== null) throw new Error("Duplicate execution record");
      sandbox = data; // Historical separate-worker runs remain readable.
    } else if (entry.type === "execution") {
      if (execution !== null || sandbox !== null || data.mode !== "shared-container" ||
          data.tools !== "pi-built-in" || typeof data.workspace !== "string" ||
          !data.workspace.startsWith("/") || Object.keys(data).length !== 3) {
        throw new Error("Invalid execution record");
      }
      execution = { mode: data.mode, tools: data.tools, workspace: data.workspace };
    }
  }
  if (!state) throw new Error("Missing committed checkpoint");
  const referenced = new Set(state.schemaVersion === 3 ? agentDocuments(state) : [state.plan, ...(state.plans ?? []).map(p => p.path),
    ...(state.orchestrator.sessions ?? []).map(session => session.handover),
    ...state.tasks.flatMap(t => t.attempts.map(a => a.handover))].filter((p): p is string => typeof p === "string"));
  for (const path of referenced) if (!documents.has(path)) throw new Error("Missing accepted document");
  if (state.schemaVersion === 3 && state.configuration.toolCatalogVersion === "refainery-tools-v14") {
    for (const agent of state.agents) {
      const path = agent.result ?? (state.pendingAction?.kind === "finish" &&
        state.pendingAction.report === `handovers/${agent.id}-${String(agent.sessions.length).padStart(3, "0")}.md`
          ? state.pendingAction.report : null);
      if (!path) continue;
      const receipt = Object.entries(state.receipts).find(([key, receipt]) => receipt.action === "update_goal" &&
        key.startsWith(`${agent.sessions.at(-1)?.sessionId}:`))?.[1].result as { report?: string } | undefined;
      if (!receipt || receipt.report !== documents.get(path) ||
          (agent.parentId === null && agent.result && state.resultSummary !== receipt.report)) {
        throw new Error("Submitted report differs from its accepted receipt");
      }
    }
  }
  const identities = runSessions(state);
  for (const publication of sessions.values()) {
    if (!identities.some(s => s.sessionId === publication.sessionId && s.sessionPath === publication.path)) throw new Error("Unlinked session publication");
    if (verifySession) await verifySession(publication);
    else await readSession(store, prefix, publication);
  }
  for (const identity of identities) if (identity.transcript.state === "saved" &&
      (!sessions.has(identity.sessionPath) || identity.transcript.path !== identity.sessionPath)) throw new Error("Missing durable session");
  const metadata = await readRunMetadata(store, prefix);
  if (metadata.isArchived && (incomplete || metadata.journalHash !== entries.at(-1)!.hash ||
      state.status === "running" || identities.some(identity =>
        "endedAt" in identity && !identity.endedAt) ||
      runExecutions(state).some(execution => !execution.endedAt))) {
    throw new Error("Archived run has active or changed history");
  }
  return { state, metadata, history, journalEntries: entries, documents: [...referenced].map(path => ({ runId: id, path, kind: "markdown", text: documents.get(path)!, url: `/production/v1/documents/${id}/${path}` })),
    sessions: [...sessions.values()], inferences: [...inferences.values()], sandbox, execution,
    journal: { sequence: entries.at(-1)!.sequence, hash: entries.at(-1)!.hash, incomplete } };
}

export async function loadProduction(store: Store) {
  const requests = await Promise.all((await names(store.path("requests"))).filter(p => p.endsWith(".json"))
    .map(p => readJSON<RequestRecord>(store.path("requests", p))));
  for (const request of requests) validateRequest(request);
  if (new Set(requests.map(r => r.id)).size !== requests.length) throw new Error("Duplicate requests");
  const runs = [], documents = [], inferences = [];
  for (const id of await names(store.path("runs"))) {
    // Finder metadata is not a run. Other unexpected entries still fail closed.
    if (id === ".DS_Store") continue;
    const run = await loadRun(store, id);
    const request = requests.find(r => r.id === run.state.requestId);
    if (!request) throw new Error("Missing run request");
    if (run.state.goal && run.state.goal.objective !== request.prompt) throw new Error("Goal differs from original request");
    if (run.state.schemaVersion === 3 && run.state.agents[0]?.agent !== request.rootAgent) throw new Error("Root agent differs from request");
    documents.push(...run.documents); inferences.push(...run.inferences);
    runs.push({ id, requestId: run.state.requestId, title: `Request ${run.state.requestId}`,
      checkpoints: [run.state], metadata: run.metadata, history: run.history, journal: run.journal,
      sessions: run.sessions.map(session => ({ ...session, url: `/sessions/${id}/${session.sessionId}` })) });
  }
  inferences.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const used = new Set(runs.map(run => run.requestId));
  if (used.size !== runs.length) throw new Error("Duplicate run linkage");
  const registry = (await names(store.path("registry"))).includes("status.json") ? await readJSON(store.path("registry/status.json")) : null;
  return { mode: "production", schemaVersion: 2, asOf: now(), requests, runs, documents, inferences, registry,
    queue: requests.filter(r => !used.has(r.id)).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id)).map(r => r.id) };
}
