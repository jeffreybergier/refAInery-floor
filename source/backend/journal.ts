import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import { Store, now, publish, safeRead, syncDirectory } from "./storage.ts";

export const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export interface JournalEntry {
  schemaVersion: 2; sequence: number; at: string; type: string;
  data: unknown; previous: string | null; hash: string;
}
const types = new Set(["checkpoint", "document", "inference", "session", "sandbox", "execution", "intake", "request-state"]);

/** Each event is followed by a commit marker written ONLY after event fsync.
 * Readers cannot mistake a complete but not-yet-synced event for publication.
 * LF is the only delimiter. Incomplete/unmarked tails remain unpublished;
 * complete malformed records, sequence gaps and hash mismatches fail closed.
 */
export function parseJournal(text: string) {
  const end = text.lastIndexOf("\n") + 1;
  const entries: JournalEntry[] = [];
  let pending: JournalEntry | null = null;
  for (const line of text.slice(0, end).split("\n").slice(0, -1)) {
    const entry = JSON.parse(line) as JournalEntry;
    if (pending) {
      if (Object.keys(entry).sort().join() !== "hash,sequence,type" || entry.type !== "commit" ||
          entry.sequence !== pending.sequence || entry.hash !== pending.hash) throw new Error("Invalid journal commit marker");
      entries.push(pending); pending = null;
      continue;
    }
    const { hash, ...body } = entry;
    if (Object.keys(entry).sort().join() !== "at,data,hash,previous,schemaVersion,sequence,type" ||
        entry.schemaVersion !== 2 || entry.sequence !== entries.length + 1 ||
        entry.previous !== (entries.at(-1)?.hash ?? null) || !types.has(entry.type) ||
        typeof entry.at !== "string" || !/^\d{4}-.*Z$/.test(entry.at) || !Number.isFinite(Date.parse(entry.at)) ||
        hash !== digest(JSON.stringify(body))) throw new Error("Invalid workflow journal");
    pending = entry;
  }
  return { entries, incomplete: end !== text.length || pending !== null };
}

/** One serialized, fsync'd writer. Never reopens or repairs uncertain history. */
export class Journal {
  private tail: Promise<void> = Promise.resolve();
  private last: JournalEntry | undefined;
  private failed = false;
  readonly store: Store;
  readonly path: string;
  constructor(store: Store, prefix: string) {
    this.store = store; this.path = `${prefix}/workflow.jsonl`;
  }
  /** Only the coordinator reopens its queue journal after acquiring ownership.
   * Uncommitted tails require operator inspection, never automatic truncation.
   */
  static async resume(store: Store, prefix: string) {
    const journal = new Journal(store, prefix);
    try {
      const parsed = await readJournal(store, prefix);
      if (parsed.incomplete) throw new Error("Incomplete queue journal requires explicit recovery");
      journal.last = parsed.entries.at(-1);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return journal;
  }
  get degraded() { return this.failed; }
  append(type: string, data: unknown): Promise<void> {
    // Capture before yielding: callers may mutate their live state afterwards.
    const captured = JSON.parse(JSON.stringify(data));
    const operation = this.tail.then(async () => {
      if (this.failed || !types.has(type)) throw new Error("Journal degraded; dispatch forbidden");
      const body = { schemaVersion: 2 as const, sequence: (this.last?.sequence ?? 0) + 1,
        at: now(), type, data: captured, previous: this.last?.hash ?? null };
      const entry = { ...body, hash: digest(JSON.stringify(body)) };
      const line = JSON.stringify(entry) + "\n";
      const marker = JSON.stringify({ type: "commit", sequence: entry.sequence, hash: entry.hash }) + "\n";
      const file = this.store.path(this.path);
      if (!this.last) await publish(file, line + marker);
      else {
        const handle = await open(file, "a");
        try {
          await handle.writeFile(line); await handle.sync();
          await handle.writeFile(marker); await handle.sync();
        }
        finally { await handle.close(); }
        await syncDirectory(dirname(file));
      }
      this.last = entry;
    });
    this.tail = operation.catch(() => { this.failed = true; });
    return operation;
  }
}

export type Change = { path: string[]; value: unknown };
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const safeKey = (key: string) => !["__proto__", "constructor", "prototype"].includes(key);

/** Small structural deltas, including append-only array items, not full snapshots. */
export function changes(before: unknown, after: unknown, path: string[] = []): Change[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (object(before) && object(after) && Object.keys(before).every(key => key in after)) {
    return Object.keys(after).flatMap(key => changes(before[key], after[key], [...path, key]));
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length <= after.length) {
    return after.flatMap((value, index) => changes(before[index], value, [...path, String(index)]));
  }
  return [{ path, value: after }];
}

export function applyChanges(before: unknown, delta: unknown): unknown {
  if (!Array.isArray(delta) || !delta.length) throw new Error("Missing checkpoint delta");
  let result = structuredClone(before);
  for (const change of delta as Change[]) {
    if (!change || Object.keys(change).sort().join() !== "path,value" || !Array.isArray(change.path) ||
        change.path.some(key => typeof key !== "string" || !safeKey(key))) throw new Error("Invalid checkpoint delta");
    if (!change.path.length) { result = structuredClone(change.value); continue; }
    let target = result as Record<string, unknown>;
    for (const key of change.path.slice(0, -1)) {
      if (!target || typeof target !== "object" || !Object.hasOwn(target, key)) throw new Error("Invalid delta path");
      target = target[key] as Record<string, unknown>;
    }
    const key = change.path.at(-1)!;
    if (!target || typeof target !== "object" ||
        (Array.isArray(target) && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) > target.length))) throw new Error("Invalid delta target");
    target[key] = structuredClone(change.value);
  }
  return result;
}

export async function readJournal(store: Store, prefix: string) {
  return parseJournal(await safeRead(store.root, `${prefix}/workflow.jsonl`));
}
