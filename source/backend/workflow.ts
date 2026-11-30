import { Store, now, requireText, readJSON, names, safeRead } from "./storage.ts";
import { validateRequest } from "./validation.ts";
import { applyChanges, digest, readJournal } from "./journal.ts";
import { readSession, validatePublication, type SessionPublication } from "./sessions.ts";
import { readRunMetadata } from "./run-metadata.ts";
import { agentSessions, agentDocuments, type AgentCheckpoint } from "./agent-workflow.ts";
import { validateAgentCheckpoint } from "./agent-validation.ts";
import { toolCatalogVersion } from "./agent-config.ts";
import type { Priority } from "./scheduler.ts";

export type TranscriptState = { state: "not-due" | "saved"; path: string | null; error: null };
export interface Goal { objective: string; status: "active" | "complete" | "failed" | "blocked" }
export interface RequestRecord { schemaVersion: 2; id: string; prompt: string; receivedAt: string; source: string;
  rootAgent: string; priority: Priority; sourceRequestId?: string }
const withoutConfiguration = ({ configuration: _, ...state }: AgentCheckpoint) => state;

export class UnsupportedRunError extends Error {
  readonly status = 422;
  constructor() { super("Unsupported run format. This viewer reads current Pi RPC runs only."); }
}

/** Verify the committed journal without loading Pi. An index reader can verify
 * native prefixes separately before publishing its projection. */
export async function loadRun(store: Store, id: string,
  verifySession?: (publication: SessionPublication) => Promise<void>) {
  if (!/^run-[a-zA-Z0-9-]+$/.test(id)) throw new Error("Invalid run directory");
  const prefix = `runs/${id}`;
  const configuration = JSON.parse(await safeRead(store.root, `${prefix}/config/frozen.json`));
  if (configuration?.schemaVersion !== 3 || configuration.toolCatalogVersion !== toolCatalogVersion ||
      !/^1\.7\.\d+$/.test(configuration.piVersion ?? "")) throw new UnsupportedRunError();
  const configurationHash = digest(JSON.stringify(configuration));
  const { entries, incomplete } = await readJournal(store, prefix);
  let state: AgentCheckpoint | undefined;
  const documents = new Map<string, string>(), sessions = new Map<string, SessionPublication>();
  let execution: { mode: "host-pi-rpc"; tools: "pi-built-in"; workspace: string } | null = null;
  for (const entry of entries) {
    const data = entry.data as Record<string, any>;
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid journal data");
    if (entry.type === "checkpoint") {
      if (data.configurationHash !== configurationHash) throw new Error("Frozen configuration changed");
      const projection = applyChanges(state ? withoutConfiguration(state) : null, data.changes) as object;
      if (Object.hasOwn(projection, "configuration")) throw new Error("Configuration in checkpoint delta");
      const next = { ...projection, configuration } as AgentCheckpoint;
      validateAgentCheckpoint(next, state);
      if (next.runId !== id || next.number !== (state?.number ?? 0) + 1) throw new Error("Invalid checkpoint chain");
      state = next;
    } else if (!state) throw new Error("Journal must start with a checkpoint");
    else if (entry.type === "document") {
      if (typeof data.path !== "string" || !/^handovers\/[a-zA-Z0-9_-]+\.md$/.test(data.path) || documents.has(data.path)) throw new Error("Invalid journal document");
      documents.set(data.path, requireText(data.text, Number.MAX_SAFE_INTEGER));
    } else if (entry.type === "session") {
      validatePublication(data);
      const previous = sessions.get(data.path);
      if (previous && (previous.sessionId !== data.sessionId || previous.bytes > data.bytes || previous.entries > data.entries)) throw new Error("Session history changed");
      sessions.set(data.path, data);
    } else if (entry.type === "execution") {
      if (execution || data.mode !== "host-pi-rpc" || data.tools !== "pi-built-in" || typeof data.workspace !== "string" ||
          !data.workspace.startsWith("/") || Object.keys(data).length !== 3) throw new Error("Invalid execution record");
      execution = { mode: data.mode, tools: data.tools, workspace: data.workspace };
    } else throw new Error("Unexpected run journal record");
  }
  if (!state) throw new Error("Missing committed checkpoint");
  const referenced = agentDocuments(state);
  for (const path of referenced) if (!documents.has(path)) throw new Error("Missing accepted document");
  for (const agent of state.agents) {
    const path = agent.result ?? (state.pendingAction?.kind === "finish" &&
      state.pendingAction.report === `handovers/${agent.id}-001.md` ? state.pendingAction.report : null);
    if (!path) continue;
    const receipt = Object.entries(state.receipts).find(([key, receipt]) => receipt.action === "update_goal" &&
      key.startsWith(`${agent.sessions.at(-1)?.sessionId}:`))?.[1].result as { report?: string } | undefined;
    if (!receipt || receipt.report !== documents.get(path) ||
        (agent.parentId === null && agent.result && state.resultSummary !== receipt.report)) {
      throw new Error("Submitted report differs from its accepted receipt");
    }
  }
  const identities = agentSessions(state);
  for (const publication of sessions.values()) {
    if (!identities.some(s => s.sessionId === publication.sessionId && s.sessionPath === publication.path)) throw new Error("Unlinked session publication");
    if (verifySession) await verifySession(publication);
    else await readSession(store, prefix, publication);
  }
  for (const identity of identities) if (identity.transcript.state === "saved" &&
      (!sessions.has(identity.sessionPath) || identity.transcript.path !== identity.sessionPath)) throw new Error("Missing durable session");
  const metadata = await readRunMetadata(store, prefix);
  if (metadata.isArchived && (incomplete || metadata.journalHash !== entries.at(-1)!.hash || state.status === "running" ||
      identities.some(session => !session.endedAt) || state.agents.some(agent => !agent.endedAt))) {
    throw new Error("Archived run has active or changed history");
  }
  return { state, metadata, journalEntries: entries, execution,
    documents: referenced.map(path => ({ path, text: documents.get(path)! })), sessions: [...sessions.values()],
    journal: { sequence: entries.at(-1)!.sequence, hash: entries.at(-1)!.hash, incomplete } };
}

/** Dashboard summaries need the committed workflow, not every transcript byte. */
export async function loadRequestHistory(store: Store) {
  const requests = new Map<string, RequestRecord>();
  for (const name of await names(store.path("requests"))) {
    if (!name.endsWith(".json")) continue;
    const request = await readJSON<{ schemaVersion?: number }>(store.path("requests", name));
    if (request?.schemaVersion === 1) continue;
    validateRequest(request);
    if (name !== `${request.id}.json` || requests.has(request.id)) throw new Error("Invalid request identity");
    requests.set(request.id, request);
  }
  const runs = new Map<string, Awaited<ReturnType<typeof loadRun>>>();
  for (const id of await names(store.path("runs"))) {
    if (id === ".DS_Store") continue;
    let run;
    try { run = await loadRun(store, id, async () => {}); }
    catch (error) { if (error instanceof UnsupportedRunError) continue; throw error; }
    const request = requests.get(run.state.requestId);
    if (!request || run.state.goal.objective !== request.prompt || run.state.agents[0]?.agent !== request.rootAgent || runs.has(request.id)) {
      throw new Error("Invalid run linkage");
    }
    runs.set(request.id, run);
  }
  return { asOf: now(), requests: [...requests.values()], runs };
}
