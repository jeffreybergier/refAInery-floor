// @relation(RF-SW-FLOOR-126, scope=range_start, role=Implementation)
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { managedEntryType, type ManagedSession } from "../pi-session-marker.ts";
import { documentPage, type DocumentLocator } from './session-documents.ts';
import { delegationReports, object, terminalResponseStop, transcriptDocument, transcriptPage, workflowReceipts,
  type Entry, type SessionRecord, type TranscriptFilters } from "./session-transcript.ts";
import { combineStatistics, sessionStatistics, time } from "./session-statistics.ts";
import { sessionExcerpt } from "./session-preview.ts";
import type { OpenRouterPricing } from "./openrouter-baseline.ts";
import { managedRunViews, rollupRevision, workflowTree, type WorkflowLookup } from "./session-rollup.ts";

export interface SessionSummary {
  key: string;
  sessionId: string;
  cwd: string;
  title: string;
  modified: number;
  hasCustomTitle?: true;
  promptPreview?: string;
  answerPreview?: string;
  /** Opaque transcript identity. It changes whenever Pi persists anything to the file. */
  revision: string;
  managed: ManagedSession | null;
  // @relation(RF-SW-FLOOR-198, scope=range_start, role=Implementation)
  /** The latest saved answer this agent itself wrote, for a managed row only. */
  lastAnswer?: string;
  /** Recorded timing for a managed row, from the same parse. */
  digest?: SessionDigest;
  // @relation(RF-SW-FLOOR-198, scope=range_end)
}

// @relation(RF-SW-FLOOR-198, scope=range_start, role=Implementation)
/** List timing only; detailed activity is computed on demand from the transcript. */
export interface SessionDigest {
  firstActivity: string | null;
  lastActivity: string | null;
}
// @relation(RF-SW-FLOOR-198, scope=range_end)

interface Row { path: string; fingerprint: string; summary: string }
const missing = (error: unknown) => ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");
const keyFor = (root: string, path: string) => createHash("sha256").update(join(root, path)).digest("hex");
// @relation(RF-SW-FLOOR-126, scope=range_end, role=Implementation)

export class PiSessionError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

// @relation(RF-SW-FLOOR-122, RF-SW-FLOOR-021, scope=range_start, role=Implementation)
/** Pi writes JSONL; never treat an in-flight tail as a persisted record. */
function* records(content: string) {
  let start = 0, line = 0;
  while (start < content.length) {
    const end = content.indexOf("\n", start);
    if (end < 0) break;
    const raw = content.slice(start, end);
    start = end + 1;
    line++;
    if (!raw.trim()) continue;
    let entry: Entry | null = null;
    try { entry = object(JSON.parse(raw)); } catch { /* Record the damaged line for the viewer. */ }
    yield { line, entry };
  }
}
// @relation(RF-SW-FLOOR-122, RF-SW-FLOOR-021, scope=range_end, role=Implementation)

// @relation(RF-SW-FLOOR-122, RF-SW-FLOOR-021, scope=range_start, role=Implementation)
function headerEntry(value: Entry | null | undefined): (Entry & { id: string; cwd: string }) | undefined {
  if (value?.type === "session" && typeof value.id === "string" && typeof value.cwd === "string") {
    return value as Entry & { id: string; cwd: string };
  }
}
// @relation(RF-SW-FLOOR-122, RF-SW-FLOOR-021, scope=range_end, role=Implementation)

// @relation(RF-SW-FLOOR-123, scope=range_start, role=Implementation)
const messageText = (message: Entry) => typeof message.content === "string" ? message.content : Array.isArray(message.content)
  ? message.content.flatMap(block => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join(" ") : "";

const isAnswer = (message: Entry | null | undefined): message is Entry => message?.role === "assistant" && !message.errorMessage &&
  (message.stopReason == null || message.stopReason === "stop") &&
  !(Array.isArray(message.content) && message.content.some(block => block?.type === "toolCall"));
// @relation(RF-SW-FLOOR-123, scope=range_end, role=Implementation)

// @relation(RF-SW-FLOOR-123, scope=range_start, role=Implementation)
function describe(header: NonNullable<ReturnType<typeof headerEntry>>, lines: Iterable<{ line: number; entry: Entry | null }>,
  key: string, modified: number, revision: string) {
  let name = "", preview = "", promptPreview = "", managed: ManagedSession | null = null, firstPrompt: number | undefined;
  let latest: Entry | undefined, linearAnswer = "";
  // @relation(RF-SW-FLOOR-198, scope=range_start, role=Implementation)
  // Keep only timestamp bounds in the list projection, not per-event data.
  let firstSeen: number | undefined, lastSeen: number | undefined, managedAnswer = "";
  // @relation(RF-SW-FLOOR-198, scope=range_end)
  const byId = new Map<string, Entry>();
  for (const { line, entry } of lines) {
    if (!entry) continue;
    latest = entry;
    const message = entry.type === "message" ? object(entry.message) : undefined;
    // @relation(RF-SW-FLOOR-198, scope=line, role=Implementation)
    // Track entry ids for the whole file: the managed marker still clears the
    // map, so the walk below sees only the agent's own post-marker transcript,
    // and a managed row can find its latest saved answer the same way an
    // ordinary row finds its preview.
    if (typeof entry.id === "string") byId.set(entry.id, entry);
    // @relation(RF-SW-FLOOR-198, scope=end, role=Implementation)
    if (!managed && !byId.size && isAnswer(message)) linearAnswer = sessionExcerpt(messageText(message), 320) || linearAnswer;
    // @relation(RF-SW-FLOOR-198, scope=range_start, role=Implementation)
    const stamped = time(entry.timestamp) ?? time(message?.timestamp);
    if (stamped !== undefined) {
      firstSeen = firstSeen === undefined ? stamped : Math.min(firstSeen, stamped);
      lastSeen = lastSeen === undefined ? stamped : Math.max(lastSeen, stamped);
    }
    if (managed && isAnswer(message)) managedAnswer = messageText(message);
    // @relation(RF-SW-FLOOR-198, scope=range_end)
    if (entry?.type === "session_info") name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (message?.role === "user") {
      const text = messageText(message);
      if (firstPrompt === undefined) {
        firstPrompt = line;
        promptPreview = sessionExcerpt(text, 240);
      }
      if (!preview) preview = text.trim().replace(/\s+/g, " ").slice(0, 180);
    }
// @relation(RF-SW-FLOOR-123, scope=range_end, role=Implementation)
// @relation(RF-SW-FLOOR-124, scope=range_start, role=Implementation)
    if (!managed && entry?.type === "custom" && entry.customType === managedEntryType) {
      const data = object(entry.data);
      if (data?.v === 1 && data.sessionId === header.id && typeof data.runId === "string" && typeof data.agentId === "string") {
        managed = { v: 1, sessionId: header.id, runId: data.runId, agentId: data.agentId,
          ...(typeof data.requestId === "string" ? { requestId: data.requestId } : {}) };
        byId.clear();
      }
    }
// @relation(RF-SW-FLOOR-124, scope=range_end, role=Implementation)
// @relation(RF-SW-FLOOR-123, scope=range_start, role=Implementation)
  }
  const summary: SessionSummary = { key, sessionId: header.id, cwd: header.cwd, title: name || preview || "Untitled session", modified, revision, managed };
  if (!managed) {
    if (name) summary.hasCustomTitle = true;
    if (promptPreview) summary.promptPreview = promptPreview;
    let answer = byId.size ? "" : linearAnswer;
    if (byId.size) {
      // Match detail's default (latest saved branch), not the last answer in file order.
      const visited = new Set<string>();
      let id = typeof latest?.id === "string" ? latest.id : null;
      while (id !== null && !visited.has(id)) {
        visited.add(id);
        const record = byId.get(id);
        if (!record) break;
        const message = record.type === "message" ? object(record.message) : undefined;
        if (isAnswer(message)) answer = sessionExcerpt(messageText(message), 320);
        if (answer) break;
        id = typeof record.parentId === "string" ? record.parentId : null;
      }
    }
    if (answer) summary.answerPreview = answer;
  }
  // @relation(RF-SW-FLOOR-198, scope=range_start, role=Implementation)
  // A managed row's own latest statement and recorded timing. The answer
  // walk matches the detail page's default branch.
  if (managed) {
    let answer = "";
    if (byId.size) {
      const visited = new Set<string>();
      let id = typeof latest?.id === "string" ? latest.id : null;
      while (id !== null && !visited.has(id)) {
        visited.add(id);
        const record = byId.get(id);
        if (!record) break;
        const message = record.type === "message" ? object(record.message) : undefined;
        if (isAnswer(message)) answer = sessionExcerpt(messageText(message), 240);
        if (answer) break;
        id = typeof record.parentId === "string" ? record.parentId : null;
      }
    } else answer = managedAnswer ? sessionExcerpt(managedAnswer, 240) : "";
    if (answer) summary.lastAnswer = answer;
    summary.digest = {
      firstActivity: firstSeen === undefined ? null : new Date(firstSeen).toISOString(),
      lastActivity: lastSeen === undefined ? null : new Date(lastSeen).toISOString(),
    };
  }
  // @relation(RF-SW-FLOOR-198, scope=range_end)
  return { summary, name, goal: managed ? firstPrompt : undefined };
}
// @relation(RF-SW-FLOOR-123, scope=range_end, role=Implementation)

// @relation(RF-SW-FLOOR-125, scope=range_start, role=Implementation)
function parseTranscript(content: string, key: string, modified: number, revision: string) {
  const lines = records(content);
  const header = headerEntry(lines.next().value?.entry);
  if (!header) throw new PiSessionError(404, "Session not found.");
  const entries: SessionRecord[] = [];
  const byId = new Map<string, SessionRecord>(), parents = new Set<string>();
  let unreadable = 0;
  for (const { line, entry } of lines) {
    if (!entry) { unreadable++; continue; }
    const record = { line, entry };
    entries.push(record);
    if (typeof entry.id === "string") byId.set(entry.id, record);
    if (typeof entry.parentId === "string") parents.add(entry.parentId);
  }
  const latest = entries.at(-1);
  const tips = byId.size ? entries.filter(record => record === latest ||
    (typeof record.entry.id === "string" && !parents.has(record.entry.id))) : [];
// @relation(RF-SW-FLOOR-125, scope=range_end, role=Implementation)
// @relation(RF-SW-FLOOR-122, scope=range_start, role=Implementation)
  const complete = content.slice(0, content.lastIndexOf("\n") + 1);
  const fingerprint = cursorHash(complete);
// @relation(RF-SW-FLOOR-122, scope=range_end, role=Implementation)
  const description = describe(header, entries, key, modified, revision);
  let statistics: ReturnType<typeof sessionStatistics> | undefined;
  return { ...description, entries, byId, latest, tips, unreadable, complete, fingerprint,
    statistics: () => statistics ??= sessionStatistics(header, entries, unreadable, !!description.summary.managed) };
}

// @relation(RF-SW-FLOOR-122, scope=line, role=Implementation)
const cursorHash = (value: string) => createHash("sha256").update(value).digest("base64url");
// @relation(RF-SW-FLOOR-029, scope=line, role=Implementation)
export const cursorPattern = /^\d{1,12}\.\d{1,9}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/;

/** A read-only projection. Only list metadata lives in SQLite; entry bodies come from Pi. */
export class PiSessionIndex {
  private db?: DatabaseSync;
  private scanning?: Promise<SessionSummary[]>;
  private rollupScanAt = -Infinity;
  // One bounded, fingerprint-checked snapshot amortizes reads across filter and page changes.
  private snapshot?: ReturnType<typeof parseTranscript>;
  readonly root: string;
  private cacheDirectory?: string;
  private workflow?: WorkflowLookup;
  private readonly pricing?: OpenRouterPricing;

  constructor(root: string, cacheDirectory?: string, workflow?: WorkflowLookup, pricing?: OpenRouterPricing) {
    this.pricing = pricing;
    this.root = root; this.cacheDirectory = cacheDirectory; this.workflow = workflow;
  }

  // @relation(RF-SW-FLOOR-048, scope=range_start, role=Implementation)
  private async initialize() {
    if (this.db) return this.db;
    const cache = this.cacheDirectory;
    let file = ":memory:";
    if (cache) {
      await mkdir(cache, { recursive: true, mode: 0o700 });
      // @relation(RF-SW-FLOOR-198, scope=line, role=Implementation)
      // Rebuild the disposable cache from Pi history rather than serving
      // stale v4 summaries that still contain the unused chart fields.
      file = join(cache, "pi-sessions-v5.sqlite");
      // @relation(RF-SW-FLOOR-198, scope=end, role=Implementation)
      await (await open(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)).close();
    }
    const db = new DatabaseSync(file);
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS sessions (key TEXT PRIMARY KEY, path TEXT NOT NULL, fingerprint TEXT NOT NULL, summary TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS sessions_run ON sessions (json_extract(summary, '$.managed.runId'))`);
      return this.db = db;
    } catch (error) { db.close(); throw error; }
  }

  // @relation(RF-SW-FLOOR-048, scope=range_end)

// @relation(RF-SW-FLOOR-126, scope=range_start, role=Implementation)
  /** A null fingerprint requests just the stat, without reading any transcript bytes. */
  private async read(root: string, path: string, fingerprint?: string | null) {
    const file = join(root, path);
    // Pi can also store files directly in a custom session root. Do not follow a
    // substituted project directory or a symlink in place of a session file.
    if ((await realpath(dirname(file))) !== dirname(file)) return null;
// @relation(RF-SW-FLOOR-126, scope=range_end, role=Implementation)
    // @relation(RF-SW-FLOOR-022, scope=line, role=Implementation)
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
// @relation(RF-SW-FLOOR-126, scope=range_start, role=Implementation)
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) return null;
      const current = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      return { current, modified: Number(stat.mtimeMs), content: fingerprint === null || current === fingerprint ? null : await handle.readFile("utf8") };
    } finally { await handle.close(); }
  }
// @relation(RF-SW-FLOOR-126, scope=range_end, role=Implementation)

// @relation(RF-SW-FLOOR-126, scope=range_start, role=Implementation)
  list(): Promise<SessionSummary[]> {
    return this.scanning ??= this.refresh().finally(() => { this.scanning = undefined; });
  }

  // @relation(RF-SW-FLOOR-204, scope=range_start, role=Implementation)
  async freshList() {
    if (this.scanning) await this.scanning;
    return this.list();
  }

  /** Only expose a relative name for the exact indexed revision. Never trust cache paths for deletion. */
  retentionPath(session: SessionSummary) {
    const path = this.lookup(session.key)?.path;
    if (!path || !/^(?:[^/]+\/)?[^/]+\.jsonl$/.test(path) || path.split('/').some(p => p === '.' || p === '..') ||
        keyFor(this.root, path) !== session.key) return;
    return path;
  }

  async verifyRetention(session: SessionSummary) {
    const path = this.retentionPath(session);
    if (!path || await realpath(this.root) !== this.root) return false;
    const found = await this.read(this.root, path);
    if (!found?.content?.endsWith('\n') || found.current !== session.revision) return false;
    const lines = records(found.content);
    const header = headerEntry(lines.next().value?.entry);
    if (!header || !header.id || header.id !== session.sessionId || !isAbsolute(header.cwd)) return false;
    let markers = 0;
    for (const { entry } of lines) {
      if (!entry || entry.type === 'session') return false;
      if (entry.type === 'custom' && entry.customType === managedEntryType) {
        const data = object(entry.data), expected = session.managed;
        if (!expected || data?.v !== 1 || data.sessionId !== header.id || data.runId !== expected.runId ||
            data.agentId !== expected.agentId || data.requestId !== expected.requestId || ++markers > 1) return false;
      }
    }
    return markers === Number(!!session.managed);
  }

  forget(keys: string[]) {
    if (this.snapshot && keys.includes(this.snapshot.summary.key)) this.snapshot = undefined;
    this.db?.prepare('DELETE FROM sessions WHERE key IN (SELECT value FROM json_each(?))').run(JSON.stringify(keys));
  }
  // @relation(RF-SW-FLOOR-204, scope=range_end)

  private lookup(key: string) {
    return this.db?.prepare("SELECT path FROM sessions WHERE key = ?").get(key) as { path: string } | undefined;
  }
// @relation(RF-SW-FLOOR-126, scope=range_end, role=Implementation)

// @relation(RF-SW-FLOOR-126, scope=range_start, role=Implementation)
  /** Current transcript revision for one indexed session, or null when it is gone. */
  async revision(key: string) {
    if (!this.db) await this.list();
    let row = this.lookup(key);
    if (!row) { await this.list(); row = this.lookup(key); }
    const target = row;
    if (!target) return null;
    const found = await realpath(this.root)
      .then(root => keyFor(root, target.path) === key ? this.read(root, target.path, null) : null)
      .catch(error => { if (!missing(error)) throw error; return null; });
    return found?.current ?? null;
  }
// @relation(RF-SW-FLOOR-126, scope=range_end, role=Implementation)

// @relation(RF-SW-FLOOR-126, scope=range_start, role=Implementation)
  private async refresh() {
    const db = await this.initialize();
    const previous = new Map((db.prepare("SELECT key, path, fingerprint, summary FROM sessions").all() as unknown as (Row & { key: string })[])
      .map(row => [row.key, row]));
    const current = new Map<string, Row>();
// @relation(RF-SW-FLOOR-126, scope=range_end, role=Implementation)
    // @relation(RF-SW-FLOOR-021, scope=range_start, role=Implementation)
    const root = await realpath(this.root).catch(error => { if (!missing(error)) throw error; return null; });
    if (root) {
      const entries = await readdir(root, { withFileTypes: true });
      const paths = entries.filter(entry => entry.isFile() && entry.name.endsWith(".jsonl")).map(entry => entry.name);
      for (const dir of entries) {
        if (!dir.isDirectory()) continue;
        const files = await readdir(join(root, dir.name), { withFileTypes: true }).catch(error => { if (!missing(error)) throw error; return []; });
        paths.push(...files.filter(file => file.isFile() && file.name.endsWith(".jsonl")).map(file => join(dir.name, file.name)));
      }
      for (const path of paths) {
        const key = keyFor(root, path);
        const old = previous.get(key);
        const found = await this.read(root, path, old?.fingerprint).catch(error => { if (!missing(error)) throw error; return null; });
        if (!found) continue;
        if (found.content === null) {
          if (old) current.set(key, old);
        } else {
          const lines = records(found.content);
          const header = headerEntry(lines.next().value?.entry);
          if (header) {
            const { summary } = describe(header, lines, key, found.modified, found.current);
            current.set(key, { path, fingerprint: found.current, summary: JSON.stringify(summary) });
          }
        }
      }
    }
    // @relation(RF-SW-FLOOR-021, scope=range_end)
    // @relation(RF-SW-FLOOR-048, scope=range_start, role=Implementation)
    const removed: string[] = [], changed: [string, Row][] = [];
    for (const key of previous.keys()) if (!current.has(key)) removed.push(key);
    for (const [key, row] of current) if (row !== previous.get(key)) changed.push([key, row]);
    // The ordinary unchanged scan needs only its bulk SELECT. A changed or new
    // transcript costs one cache write, and removed rows share one DELETE.
    if (removed.length || changed.length) {
      db.exec("BEGIN");
      try {
        if (removed.length) db.prepare("DELETE FROM sessions WHERE key IN (SELECT value FROM json_each(?))")
          .run(JSON.stringify(removed));
        if (changed.length) {
          const save = db.prepare("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?)");
          for (const [key, row] of changed) save.run(key, row.path, row.fingerprint, row.summary);
        }
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    }
    return [...current.values()].map(row => JSON.parse(row.summary) as SessionSummary)
      .sort((a, b) => b.modified - a.modified || a.key.localeCompare(b.key));
    // @relation(RF-SW-FLOOR-048, scope=range_end)
  }

// @relation(RF-SW-FLOOR-126, scope=range_start, role=Implementation)
  private async loadTranscript(key: string, cache = true, path?: string) {
    if (path === undefined) {
      if (!this.db) await this.list();
      let row = this.lookup(key);
      if (!row) { await this.list(); row = this.lookup(key); }
      path = row?.path;
    }
    if (!path || !/^(?:[^/]+\/)?[^/]+\.jsonl$/.test(path) || path.split("/").includes("..")) throw new PiSessionError(404, "Session not found.");
    const cached = this.snapshot?.summary.key === key ? this.snapshot : undefined;
    const root = await realpath(this.root).catch(error => { if (!missing(error)) throw error; return null; });
    if (!root || keyFor(root, path) !== key) throw new PiSessionError(404, "Session not found.");
    const found = await this.read(root, path, cached?.summary.revision).catch(error => { if (!missing(error)) throw error; return null; });
    if (!found) throw new PiSessionError(404, "Session not found.");
    // @relation(RF-SW-FLOOR-048, scope=line, role=Implementation)
    const snapshot = found.content === null ? cached : parseTranscript(found.content, key, found.modified, found.current);
    if (!snapshot) throw new PiSessionError(404, "Session not found.");
    if (cache && found.content !== null) this.snapshot = found.content.length <= 8 * 1024 * 1024 ? snapshot : undefined;
    return { snapshot, file: join(root, path) };
  }
// @relation(RF-SW-FLOOR-126, scope=range_end, role=Implementation)

  // @relation(RF-SW-FLOOR-019, scope=range_start, role=Implementation)
  async managedReplyTarget(key: string) {
    const { snapshot, file } = await this.loadTranscript(key);
    const { managed, cwd } = snapshot.summary;
    if (!managed || !managed.requestId || snapshot.unreadable || !isAbsolute(cwd) || cwd.includes('\0')) {
      throw new PiSessionError(409, 'This session cannot take a managed reply.');
    }
    return { marker: managed, file, cwd };
  }

  async followupTarget(key: string) {
    const { snapshot, file } = await this.loadTranscript(key);
    if (snapshot.summary.managed) {
      throw new PiSessionError(409, "Managed sessions do not accept follow-ups here.");
    }
    const { cwd } = snapshot.summary;
    if (snapshot.unreadable || !isAbsolute(cwd) || cwd.includes("\0")) {
      throw new PiSessionError(409, "This session cannot be safely resumed.");
    }
    return { file, cwd };
  }

  // @relation(RF-SW-FLOOR-019, scope=range_end)

// @relation(RF-SW-FLOOR-127, scope=range_start, role=Implementation)
  private runRows(runId: string) {
    const rows = this.db!.prepare("SELECT path, summary FROM sessions WHERE json_extract(summary, '$.managed.runId') = ?")
      .all(runId) as Pick<Row, "path" | "summary">[];
    return rows.map(row => ({ path: row.path, summary: JSON.parse(row.summary) as SessionSummary }));
  }

  /** Only the selected run is needed to decorate a detail summary. */
  runView(summary: SessionSummary) {
    const marker = summary.managed;
    if (!marker) return;
    const rows = this.runRows(marker.runId).map(row => row.summary).filter(row => row.key !== summary.key);
    rows.push(summary);
    rows.sort((a, b) => b.modified - a.modified || a.key.localeCompare(b.key));
    return managedRunViews(rows, this.workflow).get(summary.key);
  }

  private async rollup(managed: ManagedSession | null) {
    const run = managed && this.workflow?.(managed.runId);
    if (!run || run.requestId !== managed?.requestId ||
        !run.agents.some(agent => agent.parentId === managed.agentId)) return;
    let rows = this.runRows(run.runId);
    let tree = workflowTree(run, rows.map(row => row.summary))(managed);
    // Discover new files before live reconciliation, but don't rescan continually
    // when a historical worker's file has been deleted.
    if (performance.now() - this.rollupScanAt > 1000 && tree?.delegations.some(child => child.sessionId && !child.transcript)) {
      await this.list();
      this.rollupScanAt = performance.now();
      rows = this.runRows(run.runId);
      tree = workflowTree(run, rows.map(row => row.summary))(managed);
    }
    if (!tree) return;
    const paths = new Map(rows.map(row => [row.summary.key, row.path]));
    const root = await realpath(this.root).catch(error => { if (!missing(error)) throw error; return null; });
    for (const child of tree.delegations) {
      if (!child.transcript) continue;
      const { key } = child.transcript;
      const path = paths.get(key);
      // Reuse paths from the bulk run read; stat directly to catch a write or
      // removal even before the index sees its next filesystem notification.
      const current = root && path && keyFor(root, path) === key
        ? await this.read(root, path, null).catch(error => { if (!missing(error)) throw error; return null; }) : null;
      child.transcript = current ? { key, revision: current.current } : null;
    }
    return { ...tree, paths };
  }
// @relation(RF-SW-FLOOR-127, scope=range_end, role=Implementation)

// @relation(RF-SW-FLOOR-127, scope=range_start, role=Implementation)
  private statisticsRevision(fingerprint: string, tree: Awaited<ReturnType<PiSessionIndex["rollup"]>>) {
    return tree ? cursorHash(`${fingerprint}:${rollupRevision(tree.delegations, tree.rootStatus)}`) : fingerprint;
  }
// @relation(RF-SW-FLOOR-127, scope=range_end, role=Implementation)

// @relation(RF-SW-FLOOR-130, scope=range_start, role=Implementation)
  async statistics(key: string) {
    const { snapshot } = await this.loadTranscript(key);
    const root = snapshot.statistics();
    const managed = snapshot.summary.managed;
    const tree = await this.rollup(managed);
    const revision = this.statisticsRevision(snapshot.fingerprint, tree);
    const estimate = await this.pricing?.load();
    const baseline = estimate?.(root.pricingRecords, root.summary.usage.records);
    if (!tree) return { revision, ...root.summary, baseline };
// @relation(RF-SW-FLOOR-130, scope=range_end, role=Implementation)

// @relation(RF-SW-FLOOR-130, scope=range_start, role=Implementation)
    const included = [root];
    const keys = new Set([key]);
    // @relation(RF-SW-FLOOR-200, scope=range_start, role=Implementation)
    const metrics = (s?: typeof root.summary) => ({ usage: s?.usage ?? null, firstActivity: s?.firstActivity ?? null,
      spanMs: s?.spanMs ?? null, assistantResponses: s?.assistantResponses ?? null,
      toolCalls: s?.toolCalls ?? null, toolErrors: s?.toolErrors ?? null });
    const agents: ({ id: string; title: string; agent: string; depth: number; key: string | null;
      status: string } & ReturnType<typeof metrics>)[] = [{ id: tree.root.id, title: tree.root.title,
      agent: tree.root.agent, depth: 0, key, status: tree.rootStatus, ...metrics(root.summary) }];
    // @relation(RF-SW-FLOOR-200, scope=range_end)
    let missing = 0;
    for (const child of tree.delegations) {
      const childKey = child.transcript?.key;
      let stats;
      if (childKey && !keys.has(childKey)) {
        try {
          const { snapshot } = await this.loadTranscript(childKey, false, tree.paths.get(childKey));
          const marker = snapshot.summary.managed;
          if (marker && marker.runId === managed?.runId && marker.requestId === managed?.requestId &&
              marker.agentId === child.id && marker.sessionId === child.sessionId) {
            keys.add(childKey);
            stats = snapshot.statistics();
            included.push(stats);
          }
        } catch (error) { if (!(error instanceof PiSessionError && error.status === 404)) throw error; }
      }
      if (child.sessionId && !stats) missing++;
      agents.push({ id: child.id, title: child.title, agent: child.agent, depth: child.depth,
        key: stats ? childKey! : null, status: child.status, ...metrics(stats?.summary) });
    }
    const combined = combineStatistics(included);
    return { revision, ...root.summary, baseline, rollup: { ...combined, agents, missing,
      baseline: estimate?.(included.flatMap(session => session.pricingRecords), combined.usage.records) } };
  }
// @relation(RF-SW-FLOOR-130, scope=range_end, role=Implementation)

// @relation(RF-SW-FLOOR-129, scope=range_start, role=Implementation)
  async responseUsage(key: string, offset: number) {
    const { snapshot } = await this.loadTranscript(key);
    const { responses } = snapshot.statistics();
    const page = responses.slice(offset, offset + 50);
    const next = offset + page.length;
    return { revision: snapshot.fingerprint, responses: page, nextOffset: next < responses.length ? next : null };
  }
// @relation(RF-SW-FLOOR-129, scope=range_end, role=Implementation)

  private async projection(key: string, tip: number | null, offset: number, continuation = false) {
    const { snapshot } = await this.loadTranscript(key);
    const { summary, entries, byId, latest, tips } = snapshot;
    // @relation(RF-SW-FLOOR-022, scope=range_start, role=Implementation)
    // A pinned tip can become an interior node when a live session appends.
    const selected = tip === null ? latest : entries.find(record => record.line === tip);
    if (tip !== null && (!selected || (!byId.size && !offset && !continuation))) {
      throw new PiSessionError(continuation ? 404 : 400, "Unknown branch tip.");
    }
    const choices = selected && tips.length && !tips.includes(selected) ? [...tips, selected] : tips;
    // Legacy linear sessions are readable without migrating or rewriting them.
    let branch = !byId.size && tip !== null ? entries.filter(record => record.line <= tip) : entries;
    if (byId.size) {
      const visited = new Set<number>();
      branch = [];
      for (let record = selected; record && !visited.has(record.line);) {
        visited.add(record.line);
        branch.push(record);
        record = typeof record.entry.parentId === "string" ? byId.get(record.entry.parentId) : undefined;
      }
      branch.reverse();
    }
    // @relation(RF-SW-FLOOR-022, scope=range_end)
// @relation(RF-SW-FLOOR-128, scope=range_start, role=Implementation)
    const tree = await this.rollup(summary.managed);
    const groups: NonNullable<typeof tree>["delegations"][] = [];
    for (const child of tree?.delegations ?? []) {
      if (child.depth === 1) groups.push([child]);
      else groups.at(-1)?.push(child);
    }
    // Historical branches must never borrow later outcomes from the live checkpoint.
    const receipts = workflowReceipts(branch, summary.managed, new Map(groups.map(([child]) => [child.callId, child.id])),
      // Count live queue states, but never turn a finished failure into a success.
      tip === null ? new Map(groups.map(([child]) => [child.id,
        child.rosterStatus === 'completed' ? child.status : child.rosterStatus ?? child.status])) : undefined);
// @relation(RF-SW-FLOOR-128, scope=range_end)
    return { snapshot, selected, choices, branch, tree, groups, receipts };
  }

  // @relation(RF-SW-FLOOR-DOC-001, RF-SW-FLOOR-DOC-003, scope=range_start, role=Implementation)
  async document(key: string, tip: number | null, filters: TranscriptFilters, locator: DocumentLocator) {
    const { snapshot, branch, receipts } = await this.projection(key, tip, 0, true);
    if (snapshot.summary.managed && filters.defaultErrors) filters = { ...filters, errors: false };
    const piece = transcriptDocument(branch, snapshot.summary.managed, snapshot.goal, filters, receipts, locator);
    if (!piece) throw new PiSessionError(404, 'Document piece not found.');
    if (piece.descriptor.state !== 'ready' || piece.descriptor.revision !== locator.revision) {
      throw new PiSessionError(409, 'Document revision changed.');
    }
    const document = documentPage(piece, locator.offset);
    if (!document) throw new PiSessionError(400, 'Invalid document offset.');
    return { document };
  }
  // @relation(RF-SW-FLOOR-DOC-001, RF-SW-FLOOR-DOC-003, scope=range_end)

  async readPosition(key: string, expected?: string) {
    const { snapshot, branch, receipts } = await this.projection(key, null, 0);
    const { summary, goal, complete, fingerprint } = snapshot;
    const { revision } = summary;
    if ((expected && expected !== fingerprint) || await this.revision(key) !== revision)
      throw new PiSessionError(409, 'Session changed. Refresh before marking it seen.');
    const page = transcriptPage(branch, summary.managed, goal,
      {tier:2,order:'desc',errors:true,usage:false}, 0, receipts);
    const card = page.entries.find(e => e.kind !== 'usage');
    // Bind the anchor to the exact saved prefix, not a reusable line number.
    return { revision, anchor: card ? `${card.line}.${complete.length}.${fingerprint}.${card.kind}` : undefined };
  }

  async detail(key: string, tip: number | null, offset: number, filters: TranscriptFilters, after?: string,
    { includeResponseStop = false, seen = '' } = {}) {
    const { snapshot, selected, choices, branch, tree, groups, receipts } = await this.projection(key, tip, offset);
    const { summary, name, goal, latest, tips, unreadable } = snapshot;
    if (summary.managed && filters.defaultErrors) filters = { ...filters, errors: false };
// @relation(RF-SW-FLOOR-128, scope=range_start, role=Implementation)
    const linked = new Set([...receipts.values()].flatMap(card => card.delegationId ? [card.delegationId] : []));
    const previews = linked.size ? delegationReports(branch, linked) : undefined;
    const delegations = groups.filter(([child]) => linked.has(child.id)).map(([child, ...descendants]) => {
      const { id, status, transcript, sessionId } = child;
      return { id, status, ...(child.rosterStatus && { rosterStatus: child.rosterStatus }), preview: previews?.get(id), transcript: transcript && {
        key: transcript.key, sessionId, revision: cursorHash(`${transcript.revision}:${rollupRevision(descendants, status)}`),
      } };
    });
// @relation(RF-SW-FLOOR-128, scope=range_end, role=Implementation)
    // @relation(RF-SW-FLOOR-029, scope=range_start, role=Implementation)
    const { complete, fingerprint } = snapshot;
    const [seenRow, size, hash, seenKind] = seen.split('.');
    const seenLine = Number(seenRow), length = Number(size);
    const anchored = seenLine && length <= complete.length && branch.some(r => r.line === seenLine) &&
      hash === (length === complete.length ? fingerprint : cursorHash(complete.slice(0,length)));
    // Managed Goal documents include operator steering, just like Chat.
    const steering = includeResponseStop && summary.managed && (filters.documents || filters.tier >= 2) ? branch.flatMap(({line,entry}) => {
      const data = entry.type === 'custom' && entry.customType === 'refainery-steering' ? object(entry.data) : undefined;
      return typeof data?.operationId === 'string' ? [{line,operationId:data.operationId,kind:data.kind}] : [];
    }) : [];
    const scope = cursorHash(JSON.stringify([key, tip, filters.tier, filters.order, filters.errors, filters.usage, goal,
      // Counts change on an earlier line. Rebase instead of appending a second summary.
      ...(filters.documents && summary.managed && filters.tier === 1 ? ['doc-v1-activity', receipts.activity] :
        filters.documents ? [summary.managed ? 'doc-v1-delegations' : 'doc-v1'] : filters.plainText ? ['text'] : [])]));
    let cursor = `${complete.length}.${selected?.line ?? 0}.${fingerprint}.${scope}`;
    let delta;
    let deltaMore = false;
    if (after) {
      const [length, line, hash, previousScope] = after.split(".");
      const end = Number(length), previous = Number(line);
      // Appends are safe only if the persisted prefix is identical and the
      // previous tip is still an ancestor (or the same pinned tip).
      if (scope === previousScope && end <= complete.length &&
          (end === complete.length ? fingerprint : cursorHash(complete.slice(0, end))) === hash &&
          (previous === 0 || branch.some(record => record.line === previous))) {
        const page = transcriptPage(branch, summary.managed, goal, filters, 0, receipts, previous);
        delta = { entries: page.entries, nextOffset: null };
        deltaMore = page.nextOffset !== null;
        if (deltaMore) {
          const last = page.entries.reduce((line, entry) => Math.max(line, entry.line), 0);
          let boundary = 0;
          for (let line = 0; line < last; line++) boundary = complete.indexOf("\n", boundary) + 1;
          cursor = `${boundary}.${last}.${cursorHash(complete.slice(0, boundary))}.${scope}`;
        }
      }
    }
    // @relation(RF-SW-FLOOR-029, scope=range_end)
    // List excerpts belong to the default branch. Do not include them on a
    // pinned branch or when the selected tier excludes ordinary messages.
    const { promptPreview, answerPreview, ...withoutPreviews } = summary;
    // @relation(RF-SW-FLOOR-042, scope=line, role=Implementation)
    return { summary: filters.tier === 1 ? { ...withoutPreviews, title: name || "Untitled session" }
      : tip === null ? summary : withoutPreviews,
      ...(includeResponseStop ? { responseStop: terminalResponseStop(branch), steering,
        ...(tip === null && !deltaMore && { readToken:fingerprint }), ...(anchored && {seenLine,seenKind}) } : {}),
// @relation(RF-SW-FLOOR-127, RF-SW-FLOOR-128, scope=range_start, role=Implementation)
      statisticsRevision: this.statisticsRevision(fingerprint, tree),
      ...(delegations.length ? { delegations } : {}),
// @relation(RF-SW-FLOOR-127, RF-SW-FLOOR-128, scope=range_end, role=Implementation)
      unreadable: filters.errors || (!summary.managed && filters.tier >= 3) ? unreadable : 0,
      // @relation(RF-SW-FLOOR-125, RF-SW-FLOOR-029, scope=range_start, role=Implementation)
      tip: tips.length ? selected?.line ?? null : null, latest: tips.length ? latest?.line ?? null : null,
      pageTip: selected?.line ?? null,
      tips: choices.map(({ line, entry }) => ({ line, id: typeof entry.id === "string" ? entry.id : undefined,
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : undefined })), cursor,
      // @relation(RF-SW-FLOOR-125, RF-SW-FLOOR-029, scope=range_end)
      // @relation(RF-SW-FLOOR-029, scope=line, role=Implementation)
      ...(after ? { reset: !delta, deltaMore } : {}),
      ...(delta ?? transcriptPage(branch, summary.managed, goal, filters, offset, receipts)) };
  }

// @relation(RF-SW-FLOOR-126, scope=range_start, role=Implementation)
  async close() {
    try { await this.scanning; } finally { this.db?.close(); this.db = undefined; this.snapshot = undefined; }
  }
// @relation(RF-SW-FLOOR-126, scope=range_end, role=Implementation)
}
