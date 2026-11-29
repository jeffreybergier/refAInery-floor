import { Store, now, identity, requestIdentity, requireText, readJSON, names, safeRead } from "./storage.ts";
import type { Inference } from "./pi.ts";
import { validateRequest } from "./validation.ts";
import { Journal, applyChanges, changes, digest, readJournal } from "./journal.ts";
import { readSession, validatePublication, type SessionPublication } from "./sessions.ts";
import { readRunMetadata } from "./run-metadata.ts";
import { agentSessions, agentDocuments, type AgentCheckpoint } from "./agent-workflow.ts";
import { validateAgentCheckpoint } from "./agent-validation.ts";

export type RunCheckpoint = AgentCheckpoint;
export const runSessions = (state: RunCheckpoint) => agentSessions(state);
export const runExecutions = (state: RunCheckpoint) => state.agents;

export type TranscriptState = { state: "not-due" | "pending" | "saved" | "failed"; path: string | null; error: string | null };
export const notDue = (): TranscriptState => ({ state: "not-due", path: null, error: null });
export interface Execution {
  id: string; title: string; status: string; startedAt: string; endedAt: string | null;
}
export interface Goal {
  objective: string;
  status: "active" | "complete" | "failed" | "blocked";
}
export interface RequestRecord { schemaVersion: 1 | 2; id: string; prompt: string; receivedAt: string; source: string;
  rootAgent?: string; priority?: import("./scheduler.ts").Priority; sourceRequestId?: string }
const withoutConfiguration = ({ configuration: _, ...state }: RunCheckpoint) => state;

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
  return data.requests.filter(r => !used.has(r.id)).sort((a, b) => a.receivedAt.localeCompare(a.receivedAt) || a.id.localeCompare(b.id));
}

export class UnsupportedRunError extends Error {
  readonly status = 422;
  constructor() {
    super("Unsupported run format. The chat viewer requires storage v3 with refainery-tools-v14; pre-production history is not migrated.");
  }
}

/** Current chat contract. Internal inspection APIs do not opt into this boundary. */
export async function loadCurrentRun(store: Store, id: string,
  verifySession?: (publication: SessionPublication) => Promise<void>) {
  const run = await loadRun(store, id, verifySession, true);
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
  let state: AgentCheckpoint | undefined;
  const history: { number: number; savedAt: string; phase: string; status: string; sequence: number }[] = [];
  const documents = new Map<string, string>(), sessions = new Map<string, SessionPublication>(), inferences = new Map<string, Inference>();
  let execution: { mode: string; tools: string; workspace: string } | null = null;
  for (const entry of entries) {
    const data = entry.data as Record<string, any>;
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid journal data");
    if (entry.type === "checkpoint") {
      if (data.configurationHash !== digest(JSON.stringify(configuration))) throw new Error("Frozen configuration changed");
      const projection = applyChanges(state ? withoutConfiguration(state) : null, data.changes) as object;
      if (Object.hasOwn(projection, "configuration")) throw new Error("Configuration in checkpoint delta");
      const next = { ...projection, configuration } as AgentCheckpoint;
      if (currentOnly && (next.schemaVersion !== 3 ||
          next.configuration.toolCatalogVersion !== "refainery-tools-v14")) throw new UnsupportedRunError();
      if (state && next.number !== 1 && next.schemaVersion !== state.schemaVersion) throw new Error("Changed checkpoint version");
      validateAgentCheckpoint(next, state);
      if (next.runId !== id || next.number !== history.length + 1) throw new Error("Invalid checkpoint chain");
      state = next;
      history.push({ number: next.number, savedAt: next.savedAt, phase: next.phase, status: next.status, sequence: entry.sequence });
    } else if (!state) throw new Error("Journal must start with a checkpoint");
    else if (entry.type === "document") {
      if (typeof data.path !== "string" || !/^(plans|handovers)\/[a-zA-Z0-9_-]+\.md$/.test(data.path) || documents.has(data.path)) throw new Error("Invalid journal document");
      documents.set(data.path, requireText(data.text, Number.MAX_SAFE_INTEGER));
    } else if (entry.type === "session") {
      validatePublication(data);
      const previous = sessions.get(data.path);
      if (previous && (previous.sessionId !== data.sessionId || previous.bytes > data.bytes || previous.entries > data.entries)) throw new Error("Session history changed");
      sessions.set(data.path, data);
    } else if (entry.type === "inference") {
      const record = data as Inference, previous = inferences.get(record.id);
      const identities = runSessions(state);
      const agent = state.agents.find(agent => agent.id === record.agentInstanceId);
      if (Object.hasOwn(record, "estimatedCost") && record.estimatedCost !== null) {
        const estimate = record.estimatedCost;
        if (!estimate || typeof estimate !== "object" || Object.keys(estimate).sort().join() !== "amount,currency,source" ||
            estimate.currency !== "USD" || estimate.source !== "frozen-pricing" || record.revision !== 2 ||
            typeof estimate.amount !== "number" || !Number.isFinite(estimate.amount) || estimate.amount < 0) throw new Error("Invalid inference estimate");
      }
      if (record.schemaVersion !== 2 || !agent || agent.agent !== record.agentId ||
          !agent.sessions.some(session => session.sessionId === record.sessionId) ||
          record.runId !== id || typeof record.id !== "string" || !/^call-[\w-]+$/.test(record.id) ||
          !identities.some(identity => identity.sessionId === record.sessionId) ||
          [record.provider, record.requestedModel].some(value => typeof value !== "string" || !value) ||
          [record.actualModel, record.actualModelSource, record.providerResponseId, record.registrySnapshotId].some(value => value !== null && typeof value !== "string") ||
          (record.purpose !== undefined && !["agent", "compaction"].includes(record.purpose)) ||
          !["fresh", "stale", "unavailable", "frozen"].includes(record.registryFreshness) ||
          (record.revision === 2 && !["stop", "length", "toolUse", "error", "aborted", "deferred"].includes(record.status)) ||
          record.revision !== (previous ? 2 : 1) || previous?.revision === 2 ||
          typeof record.sessionId !== "string" || typeof record.startedAt !== "string" || !Number.isFinite(Date.parse(record.startedAt)) ||
          (record.endedAt !== null && !Number.isFinite(Date.parse(record.endedAt))) ||
          (previous && ["schemaVersion", "runId", "sessionId", "agentId", "agentInstanceId", "purpose", "startedAt", "provider", "requestedModel", "registrySnapshotId", "registryFreshness"].some(key => data[key] !== (previous as unknown as Record<string, unknown>)[key]))) throw new Error("Invalid inference record");
      inferences.set(record.id, record);
    } else if (entry.type === "execution") {
      if (execution !== null || !["shared-container", "host-pi-rpc"].includes(data.mode) ||
          data.tools !== "pi-built-in" || typeof data.workspace !== "string" ||
          !data.workspace.startsWith("/") || Object.keys(data).length !== 3) {
        throw new Error("Invalid execution record");
      }
      execution = { mode: data.mode, tools: data.tools, workspace: data.workspace };
    }
  }
  if (!state) throw new Error("Missing committed checkpoint");
  const referenced = new Set(agentDocuments(state));
  for (const path of referenced) if (!documents.has(path)) throw new Error("Missing accepted document");
  if (state.configuration.toolCatalogVersion === "refainery-tools-v14") {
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
    sessions: [...sessions.values()], inferences: [...inferences.values()], execution,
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
    if (run.state.agents[0]?.agent !== request.rootAgent) throw new Error("Root agent differs from request");
    documents.push(...run.documents); inferences.push(...run.inferences);
    runs.push({ id, requestId: run.state.requestId, title: `Request ${run.state.requestId}`,
      checkpoints: [run.state], metadata: run.metadata, history: run.history, journal: run.journal,
      sessions: run.sessions.map(session => ({ ...session, url: `/sessions/${id}/${session.sessionId}` })) });
  }
  inferences.sort((a, b) => a.startedAt.localeCompare(a.startedAt));
  const used = new Set(runs.map(run => run.requestId));
  if (used.size !== runs.length) throw new Error("Duplicate run linkage");
  const registry = (await names(store.path("registry"))).includes("status.json") ? await readJSON(store.path("registry/status.json")) : null;
  return { mode: "production", schemaVersion: 2, asOf: now(), requests, runs, documents, inferences, registry,
    queue: requests.filter(r => !used.has(r.id)).sort((a, b) => a.receivedAt.localeCompare(a.receivedAt) || a.id.localeCompare(b.id)).map(r => r.id) };
}
