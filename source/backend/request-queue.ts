import { Journal, readJournal, digest } from "./journal.ts";
import { Store, now, requestIdentity, requireText, readJSON, json } from "./storage.ts";
import { validateRequest } from "./validation.ts";
import type { RequestRecord } from "./workflow.ts";
import { priorities, type Priority } from "./scheduler.ts";
import type { GitPublisher } from "./git-publisher.ts";

export interface RequestSubmission {
  prompt: string; rootAgent: string; source: string; priority?: Priority; sourceRequestId?: string;
}
export type QueueStatus = "queued" | "starting" | "running" | "completed" | "failed" | "blocked" | "interrupted" | "cancelled";
export interface QueueItem {
  request: RequestRecord; status: QueueStatus; runId: string | null; updatedAt: string; error: string | null;
}
export class IntakeConflict extends Error {}
const transitions: Record<QueueStatus, QueueStatus[]> = {
  queued: ["starting", "cancelled"], starting: ["running", "failed", "interrupted"],
  running: ["completed", "failed", "blocked", "interrupted"],
  completed: [], failed: [], blocked: [], interrupted: [], cancelled: [],
};
const stateKeys = "error,requestId,runId,status,updatedAt";

/** Read-only reconstruction. A complete but uncommitted tail is not accepted.
 * No history repair, worker detection or execution is performed by a viewer.
 */
export async function readQueue(store: Store): Promise<QueueItem[]> {
  let parsed;
  try { parsed = await readJournal(store, "queue"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  if (parsed.incomplete) throw new Error("Queue journal needs explicit recovery");
  const records = new Map<string, QueueItem>();
  const keys = new Set<string>();
  for (const entry of parsed.entries) {
    const data = entry.data as Record<string, unknown>;
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid queue event");
    if (entry.type === "intake") {
      if (Object.keys(data).sort().join() !== "requestHash,requestId" || typeof data.requestId !== "string" ||
          !/^request-[A-Za-z0-9-]+$/.test(data.requestId) || records.has(data.requestId)) throw new Error("Invalid queue intake");
      const request = await readJSON<RequestRecord>(store.path("requests", `${data.requestId}.json`));
      validateRequest(request);
      if (request.schemaVersion !== 2 || request.id !== data.requestId || digest(json(request)) !== data.requestHash) throw new Error("Changed queue request");
      if (request.sourceRequestId) {
        const key = JSON.stringify([request.source, request.sourceRequestId]);
        if (keys.has(key)) throw new Error("Duplicate source request identity");
        keys.add(key);
      }
      records.set(request.id, { request, status: "queued", runId: null, updatedAt: entry.at, error: null });
    } else if (entry.type === "request-state") {
      const item = records.get(String(data.requestId));
      if (!item || Object.keys(data).sort().join() !== stateKeys ||
          !transitions[item.status].includes(data.status as QueueStatus) ||
          typeof data.updatedAt !== "string" || !Number.isFinite(Date.parse(data.updatedAt)) ||
          (data.error !== null && typeof data.error !== "string") ||
          (data.runId !== null && (typeof data.runId !== "string" || !/^run-[A-Za-z0-9-]+$/.test(data.runId))) ||
          (item.runId !== null && data.runId !== item.runId) ||
          (data.status === "running" && data.runId === null)) throw new Error("Invalid queue transition");
      Object.assign(item, { status: data.status, runId: data.runId, updatedAt: data.updatedAt, error: data.error });
    } else throw new Error("Unexpected queue record");
  }
  return [...records.values()];
}

/** Single-owner admission service. Each mutation is durably journaled and
 * optionally Git-published before acknowledgment. Only this class writes queue
 * records; it never starts a model or knows which intake transport called it.
 */
export class RequestQueue {
  private journal!: Journal;
  private records = new Map<string, QueueItem>();
  private dedup = new Map<string, string>();
  private tail: Promise<void> = Promise.resolve();
  private failed = false;
  readonly store: Store;
  private publisher?: GitPublisher;
  private onFailure: () => void;
  constructor(store: Store, publisher?: GitPublisher, onFailure: () => void = () => {}) {
    this.store = store; this.publisher = publisher; this.onFailure = onFailure;
  }
  async open() {
    const items = await readQueue(this.store);
    this.journal = await Journal.resume(this.store, "queue");
    // A crash may follow journal fsync but precede Git publication/acknowledgment.
    // Reconcile those durable records before allowing any queued execution.
    if (items.length && this.publisher) await this.durable(async () => {}, items.map(i => i.request.id));
    for (const item of items) {
      this.records.set(item.request.id, item);
      if (item.request.sourceRequestId) this.dedup.set(JSON.stringify([item.request.source, item.request.sourceRequestId]), item.request.id);
    }
  }
  get degraded() { return this.failed || this.journal?.degraded; }
  snapshot() { return structuredClone([...this.records.values()]); }
  item(id: string) { const item = this.records.get(id); return item ? structuredClone(item) : undefined; }
  idle() { return this.tail; }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(() => { if (this.failed) throw new Error("Queue publication failed; execution halted"); return operation(); });
    this.tail = next.then(() => {}, () => {});
    return next;
  }
  private async durable(operation: () => Promise<void>, requestIds: string[] = []) {
    try {
      await operation();
      const paths = ["queue/workflow.jsonl", ...requestIds.map(id => `requests/${id}.json`)];
      await this.publisher?.publish(paths.map(path => ({ path, source: this.store.path(path) })), "chore(queue): checkpoint request intake and state");
    } catch (error) { this.failed = true; this.onFailure(); throw error; }
  }
  submit(input: RequestSubmission): Promise<QueueItem> {
    const request: RequestRecord = { schemaVersion: 2, id: requestIdentity(), receivedAt: now(),
      prompt: requireText(input.prompt), rootAgent: input.rootAgent, source: input.source,
      priority: input.priority ?? "user-initiated",
      ...(input.sourceRequestId === undefined ? {} : { sourceRequestId: input.sourceRequestId }) };
    validateRequest(request);
    if (!priorities.includes(request.priority!)) throw new Error("Invalid request priority");
    return this.serial(async () => {
      const key = request.sourceRequestId ? JSON.stringify([request.source, request.sourceRequestId]) : undefined;
      const existing = key ? this.records.get(this.dedup.get(key) ?? "") : undefined;
      if (existing) {
        if (existing.request.prompt !== request.prompt || existing.request.rootAgent !== request.rootAgent ||
            existing.request.priority !== request.priority) throw new IntakeConflict("Source request ID was already used for different work");
        return structuredClone(existing);
      }
      await this.durable(async () => {
        await this.store.save(`requests/${request.id}.json`, request);
        await this.journal.append("intake", { requestId: request.id, requestHash: digest(json(request)) });
      }, [request.id]);
      const item: QueueItem = { request, status: "queued", runId: null, updatedAt: request.receivedAt, error: null };
      this.records.set(request.id, item);
      if (key) this.dedup.set(key, request.id);
      return structuredClone(item);
    });
  }
  transition(id: string, status: QueueStatus, runId?: string, error: string | null = null) {
    return this.serial(async () => {
      const item = this.records.get(id);
      if (!item || !transitions[item.status].includes(status)) throw new Error("Invalid queue transition");
      const data = { requestId: id, status, runId: runId ?? item.runId, updatedAt: now(), error };
      if ((data.runId !== null && !/^run-[A-Za-z0-9-]+$/.test(data.runId)) ||
          (item.runId !== null && data.runId !== item.runId) || (status === "running" && data.runId === null)) {
        throw new Error("Invalid queue run identity");
      }
      await this.durable(() => this.journal.append("request-state", data));
      Object.assign(item, { status, runId: data.runId, updatedAt: data.updatedAt, error });
      return structuredClone(item);
    });
  }
}
