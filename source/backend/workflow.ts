import { createHash } from "node:crypto";
import { Store, now, identity, requestIdentity, localIdentity, numbered, requireText, readJSON, names, safeRead } from "./storage.ts";
import type { Configuration } from "./config.ts";
import type { Inference } from "./pi.ts";
import { validateCheckpoint, validateRequest } from "./validation.ts";
import { Journal, applyChanges, changes, digest, readJournal } from "./journal.ts";
import { readSession, validatePublication, type SessionPublication } from "./sessions.ts";
import { readRunMetadata } from "./run-metadata.ts";

export type TranscriptState = { state: "not-due" | "pending" | "saved" | "failed"; path: string | null; error: string | null };
export const notDue = (): TranscriptState => ({ state: "not-due", path: null, error: null });
export interface Execution {
  id: string; title: string; status: string; startedAt: string; endedAt: string | null;
}
export interface Attempt extends Execution {
  number: number; model: string; personality: string; sessionId: string; sessionPath: string;
  handover: string | null; transcript: TranscriptState; stopReason: string | null;
  review: string; reviewedAt: string | null; retryReason: null; planRevision: string | null;
}
/** Materialized control state, not a file. Configuration is frozen only once. */
export interface Checkpoint {
  schemaVersion: 2; runId: string; requestId: string; number: number; savedAt: string;
  status: string; phase: string; startedAt: string; endedAt: string | null;
  configuration: Configuration & { id: string; models: { id: string; provider: string; modelId: string; contextWindow: number; compactionReserveTokens?: number }[]; orchestratorModel: string };
  plan: string | null; plans: { path: string; turnId: string; at: string }[];
  orchestrator: { sessionId: string; sessionPath: string; transcript: TranscriptState; turns: Execution[] };
  tasks: { id: string; title: string; model: string; personality?: string; assignment: string; attempts: Attempt[] }[];
  decisions: { attemptId: string | null; at: string; action: string; summary: string; plan: string | null }[];
  receipts: Record<string, { action: string; argsHash: string; result: unknown }>;
  pendingAction: { kind: "assign" | "finish"; outcome?: string; summary?: string } | null;
  failure: string | null; resultSummary: string | null;
}
export interface RequestRecord { schemaVersion: 1; id: string; prompt: string; receivedAt: string; source: "manual" }
const withoutConfiguration = ({ configuration: _, ...state }: Checkpoint) => state;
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
      plan: null, plans: [], orchestrator: { sessionId: "", sessionPath: "", transcript: notDue(), turns: [] },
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
    const content = requireText(text);
    try { await this.journal.append("document", { path, text: content }); }
    catch (error) { this.poisoned = true; throw error; }
    this.documents.set(path, text);
  }
  readDocument(path: string) {
    const text = this.documents.get(path);
    if (text === undefined) throw new Error("Missing accepted document");
    return text;
  }
  async beginTurn() {
    if (this.state.status !== "running") throw new Error("Run is not active");
    if (this.state.pendingAction) throw new Error("Unconsumed action");
    this.state.phase = "planning";
    this.state.orchestrator.turns.push({ id: identity("turn"), title: this.state.tasks.length ? "Review handover" : "Plan request",
      status: "running", startedAt: now(), endedAt: null });
    await this.save();
  }
  async endTurn() {
    const turn = this.state.orchestrator.turns.at(-1)!;
    turn.endedAt = now(); turn.status = "completed";
    await this.save();
  }
  async finishRequest() {
    const decision = this.state.pendingAction;
    if (this.state.status !== "running" || decision?.kind !== "finish" ||
        this.state.orchestrator.turns.at(-1)?.endedAt == null || this.state.orchestrator.transcript.state !== "saved") {
      throw new Error("Request outcome is not durable");
    }
    const statuses: Record<string, string> = { success: "completed", failure: "failed", question: "waiting-for-user" };
    const status = statuses[decision.outcome ?? ""];
    if (!status) throw new Error("Invalid outcome");
    this.state.status = status;
    this.state.resultSummary = decision.summary!;
    this.state.phase = status === "waiting-for-user" ? "waiting-for-user" : "ended";
    this.state.endedAt = status === "waiting-for-user" ? null : now();
    this.state.pendingAction = null;
    await this.save();
  }
  async action(role: "orchestrator" | "subagent", sessionId: string, callId: string, name: string, args: Record<string, unknown>) {
    if (this.poisoned) throw new Error("Storage degraded");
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
      if (name === "update_plan") {
        const path = `plans/${numbered(this.state.plans.length + 1)}.md`;
        await this.document(path, requireText(args.markdown));
        this.state.plan = path;
        this.state.plans.push({ path, turnId: turn.id, at: now() });
        result = { saved: true, planRevision: path };
      } else if (name === "spawn_subagent" || name === "finish_request") {
        const summary = requireText(args.rationale);
        const last = this.state.tasks.at(-1)?.attempts.at(-1);
        if (last && (last.transcript.state !== "saved" || !last.endedAt)) throw new Error("Handback is not durable");
        if (name === "spawn_subagent") {
          const allowed = this.state.configuration.subagentIds ?? ["worker"];
          if (typeof args.personality !== "string" || !allowed.includes(args.personality) || args.model !== "default") throw new Error("Selection outside frozen allowlist");
          const title = requireText(args.title, 512), assignment = requireText(args.assignment);
          this.state.tasks.push({ id: localIdentity("task", this.state.tasks.length + 1), title, model: "default", personality: args.personality, assignment, attempts: [] });
          this.state.pendingAction = { kind: "assign" };
        } else {
          if (!["success", "failure", "question"].includes(String(args.outcome))) throw new Error("Invalid outcome");
          this.state.pendingAction = { kind: "finish", outcome: String(args.outcome), summary: requireText(args.summary) };
        }
        if (last) { last.review = "decided"; last.reviewedAt = now(); }
        this.state.decisions.push({ attemptId: last?.id ?? null, at: now(), action: name, summary, plan: this.state.plan });
        result = { saved: true, action: name, planRevision: this.state.plan, yield: true };
      } else throw new Error("Tool not authorized for orchestrator");
    } else {
      const attempt = this.state.tasks.at(-1)?.attempts.at(-1);
      if (name !== "finish_task" || !attempt || attempt.sessionId !== sessionId ||
          this.state.phase !== "executing" || attempt.handover) throw new Error("Tool not authorized for this attempt");
      if (!["success", "failure", "context-limit"].includes(String(args.stopReason))) throw new Error("Invalid stop reason");
      const path = `handovers/${attempt.id}.md`;
      await this.document(path, requireText(args.markdown));
      attempt.handover = path; attempt.stopReason = String(args.stopReason);
      this.state.phase = "stopping-worker";
      result = { saved: true, handover: path, yield: true };
    }
    this.state.receipts[key] = { action: name, argsHash, result };
    await this.save();
    return result;
  }
}

export async function enqueue(store: Store, prompt: string): Promise<RequestRecord> {
  const request: RequestRecord = { schemaVersion: 1, id: requestIdentity(), prompt: requireText(prompt), receivedAt: now(), source: "manual" };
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

/** Rebuild control state without loading Pi or executing frozen extensions. */
export async function loadRun(store: Store, id: string) {
  if (!/^run-[a-zA-Z0-9-]+$/.test(id)) throw new Error("Invalid run directory");
  const prefix = `runs/${id}`;
  const { entries, incomplete } = await readJournal(store, prefix);
  const configuration = JSON.parse(await safeRead(store.root, `${prefix}/config/frozen.json`));
  let state: Checkpoint | undefined;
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
      const next = { ...projection, configuration } as Checkpoint;
      validateCheckpoint(next, state);
      if (next.runId !== id || next.number !== history.length + 1) throw new Error("Invalid checkpoint chain");
      state = next;
      history.push({ number: next.number, savedAt: next.savedAt, phase: next.phase, status: next.status, sequence: entry.sequence });
    } else if (!state) throw new Error("Journal must start with a checkpoint");
    else if (entry.type === "document") {
      if (typeof data.path !== "string" || !markdownPath(data.path) || documents.has(data.path)) throw new Error("Invalid journal document");
      documents.set(data.path, requireText(data.text));
    } else if (entry.type === "session") {
      validatePublication(data);
      const previous = sessions.get(data.path);
      if (previous && (previous.sessionId !== data.sessionId || previous.bytes > data.bytes || previous.entries > data.entries)) throw new Error("Session history changed");
      sessions.set(data.path, data);
    } else if (entry.type === "inference") {
      const record = data as Inference, previous = inferences.get(record.id);
      const identities = [state.orchestrator, ...state.tasks.flatMap(task => task.attempts)];
      if (record.schemaVersion !== 1 || record.runId !== id || typeof record.id !== "string" || !/^call-[\w-]+$/.test(record.id) ||
          !identities.some(identity => identity.sessionId === record.sessionId) ||
          [record.personalityId, record.provider, record.requestedModel].some(value => typeof value !== "string" || !value) ||
          [record.actualModel, record.actualModelSource, record.providerResponseId, record.registrySnapshotId].some(value => value !== null && typeof value !== "string") ||
          !["fresh", "stale", "unavailable"].includes(record.registryFreshness) ||
          (record.revision === 2 && !["stop", "length", "toolUse", "error", "aborted", "deferred"].includes(record.status)) ||
          ![1, 2].includes(record.revision) || record.revision !== (previous ? 2 : 1) || previous?.revision === 2 ||
          typeof record.sessionId !== "string" || typeof record.startedAt !== "string" || !Number.isFinite(Date.parse(record.startedAt)) ||
          (record.revision === 1 ? record.endedAt !== null || record.status !== "started" : !Number.isFinite(Date.parse(record.endedAt ?? ""))) ||
          (previous && ["runId", "sessionId", "personalityId", "startedAt", "provider", "requestedModel", "registrySnapshotId", "registryFreshness"].some(key => data[key] !== (previous as unknown as Record<string, unknown>)[key]))) throw new Error("Invalid inference record");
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
  const referenced = new Set([state.plan, ...state.plans.map(p => p.path), ...state.tasks.flatMap(t => t.attempts.map(a => a.handover))].filter((p): p is string => p !== null));
  for (const path of referenced) if (!documents.has(path)) throw new Error("Missing accepted document");
  const identities = [state.orchestrator, ...state.tasks.flatMap(t => t.attempts)];
  for (const publication of sessions.values()) {
    if (!identities.some(s => s.sessionId === publication.sessionId && s.sessionPath === publication.path)) throw new Error("Unlinked session publication");
    await readSession(store, prefix, publication);
  }
  for (const identity of identities) if (identity.transcript.state === "saved" &&
      (!sessions.has(identity.sessionPath) || identity.transcript.path !== identity.sessionPath)) throw new Error("Missing durable session");
  const metadata = await readRunMetadata(store, prefix);
  if (metadata.isArchived && (incomplete || metadata.journalHash !== entries.at(-1)!.hash ||
      state.status === "running" || identities.some(identity =>
        "endedAt" in identity && !identity.endedAt) ||
      state.orchestrator.turns.some(turn => !turn.endedAt))) {
    throw new Error("Archived run has active or changed history");
  }
  return { state, metadata, history, documents: [...referenced].map(path => ({ runId: id, path, kind: "markdown", text: documents.get(path)!, url: `/production/v1/documents/${id}/${path}` })),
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
    if (!requests.some(r => r.id === run.state.requestId)) throw new Error("Missing run request");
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
