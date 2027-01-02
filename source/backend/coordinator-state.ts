import { execFile } from "node:child_process";
import { HistoryRetention, retryDigest } from './history-retention.ts';
import { promisify } from "node:util";
import { constants } from "node:fs";
import { unlinkSync } from "node:fs";
import { lstat, mkdir, open, readFile, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { now, requestIdentity, requireText, syncDirectory } from "./storage.ts";
import { priorities, type Priority } from "./scheduler.ts";
// @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
import { defaultTimeBound, timeBounds, type TimeBound } from "./time-bound.ts";
// @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
import { isThinkingLevel } from "./models.ts";
import type { WorkflowCheckpoint } from "./agent-workflow.ts";

export interface RequestRecord {
  id: string; prompt: string; receivedAt: string; source: string;
  rootAgent: string; priority: Priority; sourceRequestId?: string;
  /** Per-goal wall-clock budget selected at intake (RF-SW-FLOOR-177). */
  timeBound: TimeBound;
  /** Per-agent-kind thinking level overrides selected at intake (RF-SW-FLOOR-183). */
  thinkingLevels?: Record<string, string>;
}
export type QueueStatus = "queued" | "starting" | "running" | "completed" | "failed" | "blocked" | "interrupted" | "cancelled";
export interface QueueItem {
  request: RequestRecord; status: QueueStatus; runId: string | null; updatedAt: string; error: string | null;
  cancelRequested: boolean;
}
export class IntakeConflict extends Error {}
export type CommandKey = { id: string; fingerprint: string };
export type CommandReceipts = {
  submit: { requestId: string; runId: null; status: "queued"; timeBound: TimeBound };
  cancel: { requestId: string; cancellationAccepted: true };
  reply: { requestId: string; runId: string; replyAccepted: true };
  // Per-agent steers (RF-SW-FLOOR-179) carry the addressed instance; Wrap up does not.
  steer: { requestId: string; steeringAccepted: true; operationId: string; kind: "steer" | "wrap-up";
    agentInstanceId?: string };
};
export const activeStatus = (status: QueueStatus) => status === "queued" || status === "starting" || status === "running";

interface RequestRow {
  id: string; prompt: string; received_at: string; source: string; root_agent: string;
  priority: Priority; source_key: string | null; status: QueueStatus; run_id: string | null;
  updated_at: string; error: string | null; cancel_requested: number; time_bound: TimeBound;
  thinking_overrides: string | null;
}
// @relation(RF-SW-FLOOR-183, scope=range_start, role=Implementation)
/** Overrides are written only after intake validation; a damaged cell degrades to none. */
function parseOverrides(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "string" || !value) return undefined;
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, string> : undefined;
  } catch { return undefined; }
}
// @relation(RF-SW-FLOOR-183, scope=range_end)
function item(row?: RequestRow): QueueItem | undefined {
  if (!row) return undefined;
  const { id, prompt, received_at, source, root_agent, priority, source_key } = row;
  // @relation(RF-SW-FLOOR-183, scope=range_start, role=Implementation)
  const overrides = parseOverrides(row.thinking_overrides);
  // @relation(RF-SW-FLOOR-183, scope=range_end)
  return { request: { id, prompt, receivedAt: received_at, source, rootAgent: root_agent, priority,
    timeBound: row.time_bound,
    ...(overrides ? { thinkingLevels: overrides } : {}),
    ...(source_key === null ? {} : { sourceRequestId: source_key }) }, status: row.status,
    runId: row.run_id, updatedAt: row.updated_at, error: row.error, cancelRequested: row.cancel_requested === 1 };
}

type WorkflowRow = { status: WorkflowCheckpoint["status"]; checkpoint: string };
const savedWorkflow = (row: WorkflowRow): WorkflowCheckpoint =>
  ({ ...JSON.parse(row.checkpoint) as WorkflowCheckpoint, status: row.status });

const sessionReadsTable = `CREATE TABLE IF NOT EXISTS session_reads (
  key TEXT PRIMARY KEY, revision TEXT NOT NULL, read_at INTEGER NOT NULL
) STRICT;`;

const commandReceiptsTable = `CREATE TABLE command_receipts (
  operation_id TEXT PRIMARY KEY, method TEXT NOT NULL, fingerprint TEXT NOT NULL, receipt TEXT NOT NULL
) STRICT;`;

const schema = `
CREATE TABLE requests (
  id TEXT PRIMARY KEY, prompt TEXT NOT NULL, received_at TEXT NOT NULL, source TEXT NOT NULL,
  root_agent TEXT NOT NULL, priority TEXT NOT NULL, source_key TEXT, status TEXT NOT NULL,
  run_id TEXT UNIQUE, updated_at TEXT NOT NULL, error TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)),
  time_bound TEXT NOT NULL DEFAULT 'unbound',
  thinking_overrides TEXT,
  UNIQUE(source, source_key)
) STRICT;
CREATE INDEX request_status ON requests(status, received_at);
CREATE TABLE runs (
  id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE REFERENCES requests(id),
  status TEXT NOT NULL, checkpoint TEXT NOT NULL
) STRICT;
${sessionReadsTable}
${commandReceiptsTable}
PRAGMA user_version = 5;`;

// @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
const timeBoundColumn = "ALTER TABLE requests ADD COLUMN time_bound TEXT NOT NULL DEFAULT 'unbound'";
// @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
const thinkingOverridesColumn = "ALTER TABLE requests ADD COLUMN thinking_overrides TEXT";

/** A lock file is only a name the OS can hand to one process at a time, so it is a
 * 0-byte PID file, not a database: Node has no flock()/fcntl() binding, and SQLite
 * would add a schema and journal files to something that must never hold data. */
const ownerLockFile = "owner.pid";
const processAlive = async (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") return true; }
  try { return (await lstat(`/proc/${pid}`)).uid === process.getuid?.(); }
  catch { return false; }
};

/** The owner claim is held for the process lifetime by the open descriptor and is
 * released by the OS after a crash; a lock left by a dead PID is reclaimed. */
// @relation(RF-SW-FLOOR-035, scope=range_start, role=Implementation)
async function claimOwnerLock(root: string) {
  const path = join(root, ownerLockFile), contents = `${process.pid}\n`;
  for (let attempts = 0; attempts < 3; attempts++) {
    let handle;
    try {
      handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR |
        constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new Error("Coordinator owner lock cannot be opened", { cause: error });
      }
      const claimed = await lstat(path).catch(() => undefined);
      const owner = Number((await readFile(path, "utf8").catch(() => "")).trim());
      // A PID that cannot be parsed yet is only seconds old when a starter is mid-write,
      // so it must age out instead of being stolen from under that starter.
      const halfWritten = claimed !== undefined && !Number.isSafeInteger(owner) && Date.now() - claimed.mtimeMs < 5000;
      const stale = claimed === undefined || !claimed.isFile() || claimed.nlink > 1 ||
        claimed.uid !== process.getuid?.() || (claimed.mode & 0o077) !== 0 ||
        (!halfWritten && (owner <= 0 || !await processAlive(owner)));
      if (!stale) throw new Error("Another coordinator owns the state directory (or its lock cannot be opened)");
      await unlink(path);
      continue;
    }
    await handle.writeFile(contents);
    const owned = await handle.stat();
    const written = Buffer.alloc(contents.length);
    const { bytesRead } = await handle.read(written, 0, written.length, 0).catch(() => ({ bytesRead: 0 }));
    if (basename(path) !== ownerLockFile || !owned.isFile() || owned.uid !== process.getuid?.()
        || (owned.mode & 0o077) !== 0 || bytesRead !== written.length || written.toString("utf8") !== contents) {
      await handle.close();
      throw new Error("Unsafe coordinator owner lock file");
    }
    return { handle, path };
  }
  throw new Error("Coordinator owner lock could not be claimed");
}

// @relation(RF-SW-FLOOR-035, scope=range_end)

export class CoordinatorState {
  private db: DatabaseSync;
  readonly history: HistoryRetention;
  private lock?: FileHandle;
  private onFailure: () => void;
  private file?: string;
  private lockPath?: string;
  private listeners = new Set<() => void>();
  degraded = false;

  private constructor(db: DatabaseSync, lock?: FileHandle, onFailure = () => {}, file?: string, lockPath?: string) {
    this.db = db; this.lock = lock; this.onFailure = onFailure; this.file = file; this.lockPath = lockPath;
    this.history = new HistoryRetention(db, op => this.transaction(op));
  }

  static memory() {
    const db = new DatabaseSync(":memory:");
    db.exec(schema);
    return new CoordinatorState(db);
  }

  /** Durable state file, so small reader-facing tables can live here instead of
   * opening one database per feature. */
  get stateFile() { return this.file }
  get workerLock() { return this.file && join(dirname(this.file), "workers.lock"); }

  async waitForWorkers() {
    if (this.workerLock) await promisify(execFile)("/usr/bin/flock",
      ["--exclusive", "--timeout", "10", this.workerLock, "/usr/bin/true"])
      .catch(() => { throw new Error("Previous FLOOR workers have not released their lock"); });
  }

  static async open(root: string, onFailure?: () => void) {
    root = resolve(root);
    const firstCreated = await mkdir(root, { recursive: true, mode: 0o700 });
    const dir = await lstat(root);
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0) {
      throw new Error("Coordinator state directory must be private and owned by this user");
    }
    const filename = async (name: string) => {
      const path = join(root, name);
      const file = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error("Unsafe coordinator state file");
      } finally { await file.close(); }
      return path;
    };
    // @relation(RF-SW-FLOOR-035, scope=line, role=Implementation)
    const { handle: lock, path: lockPath } = await claimOwnerLock(root);
    let db: DatabaseSync | undefined;
    try {
      const file = await filename("coordinator.sqlite");
      db = new DatabaseSync(file);
      // @relation(RF-SW-FLOOR-030, scope=line, role=Implementation)
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
      const version = db.prepare("PRAGMA user_version").get()?.user_version as number | undefined;
      if (version === 0) db.exec(`BEGIN; ${schema} COMMIT;`);
      else if (typeof version === "number" && version >= 1 && version <= 4) {
        // A downgrade test fixture can leave a later column in place, so add it only when absent.
        const columns = new Set((db.prepare("SELECT name FROM pragma_table_info('requests')").all() as { name: string }[])
          .map(row => row.name));
        db.exec(["BEGIN", ...(version === 1 || version === 2 ? [sessionReadsTable, commandReceiptsTable] : []),
          ...(columns.has("time_bound") || version >= 4 ? [] : [timeBoundColumn]),
          // @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
          ...(columns.has("thinking_overrides") ? [] : [thinkingOverridesColumn]),
          "PRAGMA user_version = 5", "COMMIT"].join("; "));
      } else if (version !== 5) throw new Error("Unsupported coordinator database version");
      await syncDirectory(root);
      if (firstCreated) {
        for (let directory = root; directory !== firstCreated; directory = dirname(directory)) {
          await syncDirectory(dirname(directory));
        }
        await syncDirectory(dirname(firstCreated));
      }
      return new CoordinatorState(db, lock, onFailure, file, lockPath);
    } catch (error) {
      db?.close();
      await unlink(lockPath).catch(() => {});
      await lock.close().catch(() => {});
      throw error;
    }
  }

  /** Closing the descriptor is what releases the claim; unlinking only tidies up. A
   * crash skips both, which is why a lock left by a dead PID is reclaimed on open. */
  close() {
    try { this.db.close(); }
    finally {
      try { if (this.lockPath) unlinkSync(this.lockPath); } catch { /* Already gone. */ }
      void this.lock?.close().catch(() => {}); this.lock = undefined;
    }
  }

  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private transaction<T>(operation: () => T): T {
    if (this.degraded) throw new Error("Coordinator state is degraded");
    try {
      // @relation(RF-SW-FLOOR-030, RF-SW-FLOOR-031, scope=range_start, role=Implementation)
      this.db.exec("BEGIN IMMEDIATE");
      const result = operation();
      this.db.exec("COMMIT");
      // @relation(RF-SW-FLOOR-030, RF-SW-FLOOR-031, scope=range_end)
      for (const listener of this.listeners) queueMicrotask(listener);
      return result;
    } catch (error) {
      // @relation(RF-SW-FLOOR-036, scope=range_start, role=Implementation)
      try { this.db.exec("ROLLBACK"); } catch { /* Already rolled back or BEGIN failed. */ }
      this.degraded = true; this.onFailure(); throw error;
      // @relation(RF-SW-FLOOR-036, scope=range_end)
    }
  }

  // @relation(RF-SW-FLOOR-031, RF-SW-FLOOR-032, scope=range_start, role=Implementation)
  recoverOnStartup() {
    this.transaction(() => {
      // A claim with no linked run never started a worker.
      this.db.prepare(`UPDATE requests SET status = 'queued', updated_at = ?
        WHERE status = 'starting' AND run_id IS NULL AND cancel_requested = 0`).run(now());
      this.db.exec(`UPDATE runs SET status = 'interrupted' WHERE status = 'running' AND
        (json_extract(checkpoint, '$.recovery.version') IS NOT 1 OR request_id IN
          (SELECT id FROM requests WHERE cancel_requested = 1))`);
      this.db.prepare(`UPDATE requests SET status = CASE cancel_requested WHEN 1 THEN 'cancelled' ELSE 'interrupted' END,
        error = CASE cancel_requested WHEN 1 THEN NULL ELSE 'No compatible workflow recovery checkpoint.' END, updated_at = ?
        WHERE status IN ('starting', 'running') AND (cancel_requested = 1 OR NOT EXISTS
          (SELECT 1 FROM runs WHERE runs.id = requests.run_id AND runs.status = 'running'))`).run(now());
    });
  }

  interruptRecovery(id: string, runId: string) {
    this.transaction(() => {
      this.db.prepare("UPDATE runs SET status = 'interrupted' WHERE id = ? AND status = 'running'").run(runId);
      this.db.prepare(`UPDATE requests SET status = CASE cancel_requested WHEN 1 THEN 'cancelled' ELSE 'interrupted' END,
        error = CASE cancel_requested WHEN 1 THEN NULL ELSE 'Could not safely continue the saved workflow.' END, updated_at = ?
        WHERE id = ? AND run_id = ? AND status = 'running'`).run(now(), id, runId);
    });
  }

  // @relation(RF-SW-FLOOR-031, RF-SW-FLOOR-032, scope=range_end)

  get(id: string) { return item(this.db.prepare("SELECT * FROM requests WHERE id = ?").get(id) as unknown as RequestRow | undefined); }

  active(): QueueItem[] {
    // @relation(RF-SW-FLOOR-007, scope=line, role=Implementation)
    return (this.db.prepare("SELECT * FROM requests WHERE status IN ('queued', 'starting', 'running') ORDER BY received_at, rowid").all() as unknown as RequestRow[])
      .map(row => item(row)!);
  }

  // @relation(RF-SW-FLOOR-103, scope=range_start, role=Implementation)
  /** Bulk reads for the session snapshot, including queued jobs with no transcript yet. */
  sessionContext(requestIds: ReadonlySet<string>, runIds: ReadonlySet<string>) {
    // One bound array per lookup keeps the statement count independent of the
    // history size and avoids SQLite's per-statement parameter limit.
    const requests = (this.db.prepare(`SELECT * FROM requests
      WHERE id IN (SELECT value FROM json_each(?)) OR status IN ('queued', 'starting', 'running')
      ORDER BY received_at, rowid`).all(JSON.stringify([...requestIds])) as unknown as RequestRow[])
      .map(row => item(row)!);
    const runs = runIds.size ? this.db.prepare(`SELECT id, status, checkpoint FROM runs
      WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...runIds])) as (WorkflowRow & { id: string })[] : [];
    return { requests, workflows: new Map(runs.map(row => [row.id, savedWorkflow(row)])) };
  }
  // @relation(RF-SW-FLOOR-103, scope=range_end)

  /** Single writer, synchronous lookup through commit: no other command can claim the key in between. */
  replayCommand<K extends keyof CommandReceipts>(method: K, key: CommandKey): CommandReceipts[K] | undefined {
    const saved = this.db.prepare("SELECT method, fingerprint, receipt FROM command_receipts WHERE operation_id = ?")
      .get(key.id);
    if (saved) {
      if (saved.method !== method || saved.fingerprint !== key.fingerprint) {
        throw new IntakeConflict("Operation ID was already used for different work");
      }
      return JSON.parse(String(saved.receipt)) as CommandReceipts[K];
    }
    // A pre-ledger submission may have succeeded. Its exact wire input is not
    // recoverable; reserve the old ID rather than risk applying it again.
    if (this.db.prepare("SELECT 1 FROM requests WHERE source IN ('web', 'cli') AND source_key = ? UNION ALL SELECT 1 FROM retired_submissions WHERE source IN ('web', 'cli') AND source_key = ?").get(key.id,key.id)) {
      throw new IntakeConflict("Operation ID belongs to an earlier submission without a durable receipt");
    }
  }

  private saveCommand<K extends keyof CommandReceipts>(method: K, key: CommandKey, receipt: CommandReceipts[K]) {
    this.db.prepare("INSERT INTO command_receipts VALUES (?, ?, ?, ?)")
      .run(key.id, method, key.fingerprint, JSON.stringify(receipt));
  }

  submit(input: Parameters<CoordinatorState['queueSubmission']>[0], command?: CommandKey): QueueItem {
    return this.queueSubmission(input, false, command)!;
  }

  replaySourceSubmission(input: Parameters<CoordinatorState['queueSubmission']>[0]): QueueItem | undefined {
    return this.queueSubmission(input, true);
  }

  private queueSubmission(input: { prompt: string; rootAgent: string; source: string; priority?: Priority; sourceRequestId?: string;
    timeBound?: TimeBound; thinkingLevels?: Record<string, string> }, replayOnly: boolean, command?: CommandKey): QueueItem | undefined {
    // @relation(RF-SW-FLOOR-050, scope=line, role=Implementation)
    const prompt = requireText(input.prompt), priority = input.priority ?? "user-initiated";
    // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
    const timeBound = input.timeBound === undefined ? defaultTimeBound : input.timeBound;
    // @relation(RF-SW-FLOOR-183, scope=range_start, role=Implementation)
    // Overrides are stored in a canonical, key-sorted form so retry identity is stable.
    const overrides = input.thinkingLevels === undefined ? undefined : Object.fromEntries(
      Object.keys(input.thinkingLevels).sort().map(key => [key, input.thinkingLevels![key]]));
    if (overrides !== undefined && (Object.keys(overrides).length > 64 ||
        Object.entries(overrides).some(([kind, level]) => !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(kind) ||
          !isThinkingLevel(level)))) throw new Error("Invalid request");
    const overrideColumn = overrides === undefined ? null : JSON.stringify(overrides);
    // @relation(RF-SW-FLOOR-183, scope=range_end)
    // An omitted bound becomes the stored unbound default; anything outside the set is rejected.
    if (!priorities.includes(priority) || !timeBounds.includes(timeBound) ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(input.rootAgent) ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(input.source) ||
        (input.sourceRequestId !== undefined && (typeof input.sourceRequestId !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(input.sourceRequestId)))) throw new Error("Invalid request");
    // @relation(RF-SW-FLOOR-006, scope=range_start, role=Implementation)
    // The lifetime lock guarantees a single owner; the unique constraint also guards key insertion.
    const existing = input.sourceRequestId === undefined ? undefined : item(this.db.prepare(
      "SELECT * FROM requests WHERE source = ? AND source_key = ?").get(input.source, input.sourceRequestId) as unknown as RequestRow | undefined);
    if (existing) {
      // @relation(RF-SW-FLOOR-177, RF-SW-FLOOR-183, scope=line, role=Implementation)
      if (existing.request.prompt !== prompt || existing.request.rootAgent !== input.rootAgent ||
          existing.request.priority !== priority || existing.request.timeBound !== timeBound ||
          JSON.stringify(existing.request.thinkingLevels ?? null) !== JSON.stringify(overrides ?? null)) {
        throw new IntakeConflict("Source request ID was already used for different work");
      }
      // @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
      return existing;
    }
    // @relation(RF-SW-FLOOR-006, scope=range_end)
    // @relation(RF-SW-FLOOR-205, scope=range_start, role=Implementation)
    const retired = input.sourceRequestId && this.db.prepare('SELECT * FROM retired_submissions WHERE source=? AND source_key=?')
      .get(input.source,input.sourceRequestId);
    if (retired) {
      if (retired.fingerprint !== retryDigest(prompt,input.rootAgent,priority,timeBound,overrideColumn)) {
        throw new IntakeConflict('Source request ID was already used for different work');
      }
      return { request: { ...input, id: String(retired.id), prompt, priority, timeBound, receivedAt: '' },
        status: retired.status as QueueStatus, runId: null, updatedAt: '', error: null, cancelRequested: false };
    }
    // @relation(RF-SW-FLOOR-205, scope=range_end)
    if (replayOnly) return undefined;
    const at = now(), id = requestIdentity();
    // @relation(RF-SW-FLOOR-004, RF-SW-FLOOR-030, scope=range_start, role=Implementation)
    this.transaction(() => {
      // @relation(RF-SW-FLOOR-177, RF-SW-FLOOR-183, scope=line, role=Implementation)
      this.db.prepare(`INSERT INTO requests
        (id, prompt, received_at, source, root_agent, priority, source_key, status, updated_at, time_bound, thinking_overrides)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`).run(id, prompt, at, input.source, input.rootAgent, priority,
          command?.id ?? input.sourceRequestId ?? null, at, timeBound, overrideColumn);
      // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
      if (command) this.saveCommand("submit", command, { requestId: id, runId: null, status: "queued", timeBound });
    });
    // @relation(RF-SW-FLOOR-004, RF-SW-FLOOR-030, scope=range_end)
    // @relation(RF-SW-FLOOR-030, scope=line, role=Implementation)
    return this.get(id)!;
  }

  // @relation(RF-SW-FLOOR-197, scope=range_start, role=Implementation)
  reopenForReply(run: WorkflowCheckpoint, key: CommandKey): CommandReceipts['reply'] {
    const receipt = { requestId: run.requestId, runId: run.runId, replyAccepted: true as const };
    return this.history.acceptReply(run.requestId, () => {
      if (this.db.prepare(`UPDATE requests SET status = 'running', cancel_requested = 0, error = NULL, updated_at = ?
        WHERE id = ? AND run_id = ? AND status NOT IN ('queued', 'starting', 'running')`)
        .run(now(), run.requestId, run.runId).changes !== 1 || this.db.prepare(`UPDATE runs
        SET status = 'running', checkpoint = ? WHERE id = ? AND request_id = ? AND status != 'running'`)
        .run(JSON.stringify(run), run.runId, run.requestId).changes !== 1) throw new Error('Cannot reopen an active workflow');
      this.saveCommand('reply', key, receipt);
      return receipt;
    });
  }

  // @relation(RF-SW-FLOOR-197, scope=range_end)

  claim(id: string) {
    return this.transaction(() => this.db.prepare("UPDATE requests SET status = 'starting', updated_at = ? WHERE id = ? AND status = 'queued'")
      .run(now(), id).changes === 1);
  }

  // @relation(RF-SW-FLOOR-008, RF-SW-FLOOR-031, scope=range_start, role=Implementation)
  cancel(id: string, command?: CommandKey) {
    return this.transaction(() => {
      const changed = this.db.prepare(`UPDATE requests
        SET status = CASE status WHEN 'queued' THEN 'cancelled' ELSE status END, cancel_requested = 1, updated_at = ?
        WHERE id = ? AND status IN ('queued', 'starting', 'running')`).run(now(), id).changes === 1;
      if (changed && command) this.saveCommand("cancel", command, { requestId: id, cancellationAccepted: true });
      return changed;
    });
  }

  // @relation(RF-SW-FLOOR-008, RF-SW-FLOOR-031, scope=range_end)

  failToStart(id: string, interrupted: boolean) {
    this.transaction(() => this.db.prepare(`UPDATE requests SET
      status = CASE cancel_requested WHEN 1 THEN 'cancelled' ELSE ? END, updated_at = ?, error = ?
      WHERE id = ? AND status IN ('queued', 'starting')`).run(interrupted ? "interrupted" : "failed", now(),
        "Execution stopped before opening a Pi session. No automatic replay.", id));
  }

  workflow(runId: string) {
    const row = this.db.prepare("SELECT status, checkpoint FROM runs WHERE id = ?").get(runId) as WorkflowRow | undefined;
    // Recovery can mark the run interrupted without rewriting its last checkpoint.
    return row && savedWorkflow(row);
  }

  /** Intent/receipt and agent status are committed together. First and terminal
   * checkpoints atomically update the queue state in the same transaction. */
  checkpoint(run: WorkflowCheckpoint, first: boolean, steering?: { key: CommandKey; receipt: CommandReceipts["steer"] }) {
    const body = JSON.stringify(run);
    this.transaction(() => {
      if (first) {
        if (this.db.prepare(`UPDATE requests SET status = 'running', run_id = ?, updated_at = ?
          WHERE id = ? AND status = 'starting' AND cancel_requested = 0`).run(run.runId, now(), run.requestId).changes !== 1) {
          throw new Error("Cannot start an unclaimed request");
        }
        this.db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?)").run(run.runId, run.requestId, run.status, body);
      } else {
        if (this.db.prepare(`UPDATE runs SET status = ?, checkpoint = ? WHERE id = ? AND request_id = ? AND status = 'running'`)
          .run(run.status, body, run.runId, run.requestId).changes !== 1) throw new Error("Cannot update an inactive run");
        // @relation(RF-SW-FLOOR-008, scope=range_start, role=Implementation)
        const timedOut = run.status === "interrupted" && run.budget?.cancelledAt !== undefined ? 1 : 0;
        if (run.status !== "running" && this.db.prepare(`UPDATE requests SET
          status = CASE WHEN ? = 1 OR (cancel_requested = 1 AND ? = 'interrupted') THEN 'cancelled' ELSE ? END,
          cancel_requested = MAX(cancel_requested, ?), updated_at = ?
          WHERE id = ? AND run_id = ? AND status = 'running'`).run(timedOut, run.status, run.status, timedOut, now(),
            run.requestId, run.runId).changes !== 1) {
          throw new Error("Could not settle linked request");
        }
        // @relation(RF-SW-FLOOR-008, scope=range_end)
      }
      if (steering) this.saveCommand("steer", steering.key, steering.receipt);
    });
  }
}
