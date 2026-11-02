import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { mkdir, lstat, realpath, chmod, rm, open } from "node:fs/promises";
import { resolve, relative, isAbsolute, join, sep } from "node:path";
import { Store, safeReadBytes } from "./storage.ts";
import { loadRun, type RequestRecord } from "./workflow.ts";
import { validateRequest } from "./validation.ts";
import { readSessionBytes, validateSessionEntry, type SessionPublication } from "./sessions.ts";
import { applyChanges, digest } from "./journal.ts";
import { timelineAgents, nativeItem, type TimelineItem } from "./timeline.ts";
import { summarize, clipped, searchText, responseStats, attachInference, reportedCost } from "./timeline-summary.ts";

type Row = Record<string, any>;
type Manifest = { path: string; hash: string | null }[];
type NativeLine = { entry: any; offset: number; length: number; line: number };
// Bump for schema OR projection/classification changes; caches are disposable.
const version = 4;
const schema = `
CREATE TABLE runs (id TEXT PRIMARY KEY, revision TEXT NOT NULL, journal_hash TEXT NOT NULL,
  journal_prefix TEXT NOT NULL, sequence INTEGER NOT NULL, projection TEXT, prior_active TEXT, manifest TEXT NOT NULL,
  watch TEXT NOT NULL, metadata TEXT NOT NULL);
CREATE TABLE publications (run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  session TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(run, session));
CREATE TABLE groups (run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  number INTEGER NOT NULL, agent TEXT, session TEXT, resumed INTEGER NOT NULL,
  PRIMARY KEY(run, number));
CREATE TABLE records (run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL, group_number INTEGER NOT NULL, agent TEXT, session TEXT,
  sequence INTEGER NOT NULL, path TEXT NOT NULL, source_line INTEGER NOT NULL,
  byte_start INTEGER NOT NULL, byte_length INTEGER NOT NULL, source_hash TEXT NOT NULL,
  entry_id TEXT, parent_id TEXT, active_branch INTEGER NOT NULL DEFAULT 1,
  annotation INTEGER NOT NULL, level INTEGER NOT NULL, tool_error INTEGER NOT NULL, preview TEXT NOT NULL,
  search_text TEXT NOT NULL, response_id TEXT, stats TEXT, auxiliary TEXT,
  PRIMARY KEY(run, ordinal));
CREATE INDEX record_levels ON records(run, level, ordinal);
CREATE INDEX record_source ON records(run, path, source_line);
CREATE INDEX record_entries ON records(run, session, entry_id);
CREATE INDEX record_response ON records(run, session, response_id);
CREATE INDEX record_groups ON records(run, group_number, ordinal);
CREATE TABLE calls (run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  number INTEGER NOT NULL, session TEXT NOT NULL, call_id TEXT NOT NULL,
  entry_id TEXT NOT NULL, ordinal INTEGER NOT NULL, block INTEGER NOT NULL,
  result INTEGER, PRIMARY KEY(run, number));
CREATE INDEX call_identity ON calls(run, session, call_id);
CREATE INDEX call_record ON calls(run, ordinal);
CREATE TABLE results (run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL, call_ordinal INTEGER NOT NULL, block INTEGER NOT NULL,
  number INTEGER NOT NULL, PRIMARY KEY(run, ordinal));`;

export class TimelineQueryError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const changed = () => new TimelineQueryError(409, "Saved progress changed. Refresh to read a new revision.");
const validRun = (id: string) => {
  if (!/^run-[a-zA-Z0-9-]+$/.test(id)) throw new TimelineQueryError(400, "Invalid run ID.");
};
async function optionalBytes(store: Store, path: string) {
  try {
    if (!(await lstat(store.path(path))).isFile()) throw new Error("Invalid source file");
    return await safeReadBytes(store.root, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export interface TimelineQuery {
  level: number; q: string; order: "asc" | "desc"; limit: number;
  cursor?: string; anchor?: string; toolErrors?: 0 | 1;
}
export function parseTimelineQuery(params: URLSearchParams): TimelineQuery {
  const allowed = ["level", "q", "order", "limit", "cursor", "anchor", "toolErrors"];
  for (const key of params.keys()) if (!allowed.includes(key) || params.getAll(key).length !== 1) {
    throw new TimelineQueryError(400, "Unknown or repeated query parameter.");
  }
  const level = Number(params.get("level") ?? 2), limit = Number(params.get("limit") ?? 100);
  const q = params.get("q") ?? "", order = params.get("order") ?? "asc";
  const toolErrors = params.get("toolErrors") ?? "1";
  const cursor = params.get("cursor") ?? undefined, anchor = params.get("anchor") ?? undefined;
  if (!Number.isInteger(level) || level < 1 || level > 4 || !Number.isInteger(limit) || limit < 1 || limit > 200 ||
      q.length > 512 || !["asc", "desc"].includes(order) || !["0", "1"].includes(toolErrors) || (cursor && (cursor.length > 4096 || anchor)) ||
      (anchor && !/^(?:group-[1-9]\d*|item-[1-9]\d*(?:-block-\d+)?)$/.test(anchor))) {
    throw new TimelineQueryError(400, "Invalid timeline query.");
  }
  return { level, limit, q, order: order as "asc" | "desc", cursor, anchor, toolErrors: Number(toolErrors) as 0 | 1 };
}

/** Disposable, source-backed read model. All synchronous SQL/ingestion runs in
 * the viewer worker, not the HTTP/agent event loop. No SQL arrives over HTTP.
 * List/detail requests hash source bytes on every visit; only changed committed
 * native suffixes are parsed/indexed. Revision probes are advisory stat checks. */
export class TimelineIndex {
  private writer: DatabaseSync;
  private reader: DatabaseSync;
  private pending = new Map<string, Promise<Row>>();
  readonly store: Store;
  readonly filename: string;
  readonly metrics = { builds: 0, updates: 0, nativeParses: 0, warmReads: 0, sourceBytes: 0, toolAncestorSteps: 0 };
  private constructor(store: Store, filename: string, writer: DatabaseSync) {
    this.store = store; this.filename = filename; this.writer = writer;
    this.reader = new DatabaseSync(filename, { readOnly: true, enableForeignKeyConstraints: true });
    this.reader.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=5000");
  }
  static async open(store: Store, directory: string) {
    // Resolve symlinks before deciding whether the cache is outside storage.
    const root = await realpath(store.root);
    let ancestor = resolve(directory);
    for (;;) {
      try { await lstat(ancestor); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        ancestor = resolve(ancestor, "..");
      }
    }
    const external = (path: string) => {
      const child = relative(root, path);
      if (!child || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child))) throw new Error("Timeline cache must be outside storage");
    };
    external(resolve(await realpath(ancestor), relative(ancestor, resolve(directory))));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const cache = await realpath(directory);
    external(cache);
    const filename = join(cache, "timeline.sqlite");
    for (const suffix of ["", "-wal", "-shm"]) {
      try { if (!(await lstat(filename + suffix)).isFile()) throw new Error("Invalid cache file"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    let writer: DatabaseSync | undefined;
    try {
      writer = new DatabaseSync(filename, { enableForeignKeyConstraints: true });
      const healthy = Object.values(writer.prepare("PRAGMA quick_check").get() ?? {})[0] === "ok";
      const current = Number(writer.prepare("PRAGMA user_version").get()?.user_version);
      if (!healthy || current !== version) throw new Error("Rebuild disposable cache");
      const identity = writer.prepare("SELECT value FROM cache_identity WHERE key='storage'").get()?.value;
      if (identity !== root) throw new Error("Changed storage root");
    } catch {
      writer?.close();
      for (const suffix of ["", "-wal", "-shm"]) await rm(filename + suffix, { force: true });
      writer = new DatabaseSync(filename, { enableForeignKeyConstraints: true });
      writer.exec(schema + "CREATE TABLE cache_identity(key TEXT PRIMARY KEY, value TEXT NOT NULL);");
      writer.exec(`PRAGMA user_version = ${version}`);
      writer.prepare("INSERT INTO cache_identity VALUES ('storage', ?)").run(root);
    }
    await chmod(filename, 0o600);
    writer!.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA journal_size_limit=1048576");
    return new TimelineIndex(store, filename, writer!);
  }
  close() { this.reader.close(); this.writer.close(); }
  private all(sql: string, ...values: (string | number | null)[]): Row[] { return this.reader.prepare(sql).all(...values); }
  private get(sql: string, ...values: (string | number | null)[]): Row | undefined { return this.reader.prepare(sql).get(...values); }
  private async manifest(runId: string, requestId: string): Promise<Manifest> {
    const paths = [`runs/${runId}/workflow.jsonl`, `runs/${runId}/config/frozen.json`,
      `requests/${requestId}.json`, `runs/${runId}/metadata.json`];
    return Promise.all(paths.map(async path => {
      const content = path.endsWith("/metadata.json") ? await optionalBytes(this.store, path) : await safeReadBytes(this.store.root, path);
      if (content !== null) this.metrics.sourceBytes += Buffer.byteLength(content);
      return { path, hash: content === null ? null : digest(content) };
    }));
  }
  private async watch(manifest: Manifest, publications: SessionPublication[]) {
    const files = [...manifest.map(entry => entry.path), ...publications.map(p => `${manifest[0].path.slice(0, -"workflow.jsonl".length)}${p.path}`)];
    const signatures = await Promise.all(files.sort().map(async path => {
      try {
        const stat = await lstat(this.store.path(path), { bigint: true });
        return [path, String(stat.dev), String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs), stat.isFile()];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [path, null];
        throw error;
      }
    }));
    return digest(JSON.stringify(signatures));
  }
  async probe(runId: string, revision: string) {
    validRun(runId);
    const cached = this.get("SELECT * FROM runs WHERE id=?", runId);
    if (!cached) return { changed: true };
    const publications = this.all("SELECT value FROM publications WHERE run=?", runId).map(row => JSON.parse(row.value));
    const watch = await this.watch(JSON.parse(cached.manifest), publications);
    return { changed: revision !== cached.revision || watch !== cached.watch };
  }
  async ensure(runId: string): Promise<Row> {
    validRun(runId);
    let pending = this.pending.get(runId);
    if (!pending) {
      pending = this.synchronize(runId).finally(() => this.pending.delete(runId));
      this.pending.set(runId, pending);
    }
    return pending;
  }
  private async synchronize(runId: string): Promise<Row> {
    const cached = this.get("SELECT * FROM runs WHERE id=?", runId);
    const oldPublications: SessionPublication[] = cached
      ? this.all("SELECT value FROM publications WHERE run=?", runId).map(row => JSON.parse(row.value)) : [];
    let before: Manifest | undefined;
    if (cached) {
      // Capture before hashing: a writer racing a read must remain detectable
      // by the next advisory probe, not be acknowledged without ingestion.
      const watch = await this.watch(JSON.parse(cached.manifest), oldPublications);
      before = await this.manifest(runId, JSON.parse(cached.metadata).request.id);
      if (JSON.stringify(before) === cached.manifest) {
        // Hash every published byte, even after a same-size/mtime-restored edit.
        for (const p of oldPublications) this.metrics.sourceBytes += (await readSessionBytes(this.store, `runs/${runId}`, p)).length;
        if (watch !== cached.watch) this.writer.prepare("UPDATE runs SET watch=? WHERE id=?").run(watch, runId);
        this.metrics.warmReads++;
        return cached;
      }
    }
    const journalBefore = await safeReadBytes(this.store.root, `runs/${runId}/workflow.jsonl`);
    const configBefore = await safeReadBytes(this.store.root, `runs/${runId}/config/frozen.json`);
    const metadataBefore = await optionalBytes(this.store, `runs/${runId}/metadata.json`);
    const contents = new Map<string, Buffer>();
    const run = await loadRun(this.store, runId, async publication => {
      const content = await readSessionBytes(this.store, `runs/${runId}`, publication);
      this.metrics.sourceBytes += content.length;
      contents.set(publication.sessionId, content);
    });
    const requestPath = `requests/${run.state.requestId}.json`;
    const requestBytes = await safeReadBytes(this.store.root, requestPath);
    const request = JSON.parse(requestBytes.toString("utf8")) as RequestRecord;
    validateRequest(request);
    if (request.id !== run.state.requestId || (run.state.goal && request.prompt !== run.state.goal.objective) ||
        (run.state.schemaVersion === 3 && run.state.agents[0]?.agent !== request.rootAgent)) throw new Error("Invalid request linkage");
    const paths: Manifest = [`runs/${runId}/workflow.jsonl`, `runs/${runId}/config/frozen.json`, requestPath,
      `runs/${runId}/metadata.json`].map(path => ({ path, hash: null }));
    const watch = await this.watch(paths, run.sessions);
    const manifest = await this.manifest(runId, request.id);
    if (manifest[0].hash !== digest(journalBefore) || manifest[1].hash !== digest(configBefore) ||
        manifest[2].hash !== digest(requestBytes) || manifest[3].hash !== (metadataBefore === null ? null : digest(metadataBefore))) throw changed();
    const journalBuffer = journalBefore;
    const journalLines: { offset: number; length: number }[] = [];
    for (let offset = 0; offset < journalBuffer.length;) {
      const end = journalBuffer.indexOf(10, offset);
      if (end < 0) break;
      journalLines.push({ offset, length: end - offset }); offset = end + 1;
    }
    const marker = journalLines[run.journal.sequence * 2 - 1];
    const journalBytes = marker.offset + marker.length + 1;
    const journalPrefix = { bytes: journalBytes, hash: digest(journalBuffer.subarray(0, journalBytes)) };
    // Event hashes describe parsed objects, not their original whitespace or
    // encoding. Byte offsets can only be reused when the raw prefix matches.
    const previousPrefix = cached ? JSON.parse(cached.journal_prefix) : null;
    const previousManifest: Manifest = cached ? JSON.parse(cached.manifest) : [];
    const extend = !!cached && previousPrefix.bytes <= journalBuffer.length &&
      digest(journalBuffer.subarray(0, previousPrefix.bytes)) === previousPrefix.hash &&
      run.journalEntries[cached.sequence - 1]?.hash === cached.journal_hash &&
      manifest[1].hash === previousManifest[1].hash && manifest[2].hash === previousManifest[2].hash;
    const agents = timelineAgents(run.state);
    const bySession = new Map(agents.flatMap(agent => agent.sessions.map(session => [session.sessionId, agent] as const)));
    const oldBySession = new Map((extend ? oldPublications : []).map(p => [p.sessionId, p]));
    const trees = new Map<string, Map<string, { parent: string | null; line: number; active: boolean }>>();
    const lines = new Map<string, NativeLine[]>();
    const ends = new Map<string, number[]>();
    for (const publication of run.sessions) {
      const content = contents.get(publication.sessionId)!;
      const old = oldBySession.get(publication.sessionId);
      if (old && (old.path !== publication.path || old.bytes > publication.bytes ||
          digest(content.subarray(0, old.bytes)) !== old.sha256)) throw new Error("Changed published history");
      const existing = old ? this.all("SELECT entry_id,parent_id,source_line,byte_start,byte_length,active_branch FROM records WHERE run=? AND path=? ORDER BY source_line", runId, publication.path) : [];
      const tree = new Map(existing.filter(row => row.entry_id !== null).map(row => [row.entry_id,
        { parent: row.parent_id, line: row.source_line, active: !!row.active_branch }]));
      const ids = new Set<string>(tree.keys());
      const boundaries = existing.map(row => row.byte_start + row.byte_length + 1);
      if (old && (existing.length !== old.entries + 1 || boundaries.at(-1) !== old.bytes)) throw new Error("Invalid source index");
      const added: NativeLine[] = [];
      let offset = old?.bytes ?? 0, line = (old?.entries ?? -1) + 2;
      while (offset < content.length) {
        const end = content.indexOf(10, offset);
        if (end < 0) throw new Error("Incomplete published session");
        const entry = JSON.parse(content.subarray(offset, end).toString("utf8"));
        this.metrics.nativeParses++;
        if (line === 1) {
          if (entry?.type !== "session" || entry.version !== 3 || entry.id !== publication.sessionId) throw new Error("Invalid Pi session header");
        } else {
          validateSessionEntry(entry, ids);
          tree.set(entry.id, { parent: entry.parentId, line, active: true });
        }
        added.push({ entry, offset, length: end - offset, line });
        boundaries.push(end + 1); offset = end + 1; line++;
      }
      if (tree.size !== publication.entries || boundaries.length !== publication.entries + 1) throw new Error("Invalid session count");
      trees.set(publication.sessionId, tree); lines.set(publication.sessionId, added); ends.set(publication.sessionId, boundaries);
    }
    // Verify all newly encountered publication hashes in one forward hash pass
    // per session, including leaf/count/boundary validation for historical ones.
    const checks = new Map<string, { hash: ReturnType<typeof createHash>; bytes: number }>();
    const events = run.journalEntries.slice(extend ? cached!.sequence : 0);
    for (const event of events) if (event.type === "session") {
      const p = event.data as SessionPublication, content = contents.get(p.sessionId);
      if (!content || !bySession.has(p.sessionId) || ends.get(p.sessionId)?.[p.entries] !== p.bytes ||
          (p.leafId !== null && (trees.get(p.sessionId)?.get(p.leafId)?.line ?? Infinity) > p.entries + 1)) throw new Error("Invalid historical session prefix");
      const check = checks.get(p.sessionId) ?? { hash: createHash("sha256"), bytes: 0 };
      if (p.bytes < check.bytes) throw new Error("Session publication regressed");
      check.hash.update(content.subarray(check.bytes, p.bytes)); check.bytes = p.bytes;
      if (check.hash.copy().digest("hex") !== p.sha256) throw new Error("Changed historical session prefix");
      checks.set(p.sessionId, check);
    }
    const revision = digest(`timeline-index-${version}:${run.journal.hash}:${journalPrefix.hash}:${manifest.slice(1).map(m => m.hash).join(":")}:${run.journal.incomplete}`);
    const writer = this.writer;
    writer.exec("BEGIN IMMEDIATE");
    try {
      if (!extend) {
        writer.prepare("DELETE FROM runs WHERE id=?").run(runId);
        writer.prepare("INSERT INTO runs VALUES (?, '', '', 'null', 0, NULL, NULL, '[]', '', '{}')").run(runId);
      }
      let ordinal = Number(writer.prepare("SELECT max(ordinal) AS n FROM records WHERE run=?").get(runId)?.n ?? 0);
      let toolNumber = Number(writer.prepare("SELECT max(number) AS n FROM calls WHERE run=?").get(runId)?.n ?? 0);
      let group = writer.prepare("SELECT * FROM groups WHERE run=? ORDER BY number DESC LIMIT 1").get(runId) as Row | undefined;
      const seen = new Set(writer.prepare("SELECT DISTINCT agent FROM groups WHERE run=? AND agent IS NOT NULL").all(runId).map(row => row.agent));
      const counts = new Map((extend ? oldPublications : []).map(p => [p.sessionId, p.entries]));
      let projection: any = extend ? JSON.parse(cached!.projection) : null;
      let priorActive: string | null = extend ? cached!.prior_active : null;
      const insert = writer.prepare("INSERT INTO records (run,ordinal,group_number,agent,session,sequence,path,source_line,byte_start,byte_length,source_hash,entry_id,parent_id,annotation,level,tool_error,preview,search_text,response_id,stats,auxiliary) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
      const append = (item: Omit<TimelineItem, "id">, location: { offset: number; length: number }, buffer: Buffer) => {
        const full = { ...item, id: `item-${++ordinal}` };
        if (!group || group.agent !== item.agentId || (group.session && item.sessionId && group.session !== item.sessionId)) {
          group = { number: (group?.number ?? 0) + 1, agent: item.agentId, session: item.sessionId,
            resumed: item.agentId && seen.has(item.agentId) ? 1 : 0 };
          writer.prepare("INSERT INTO groups VALUES (?,?,?,?,?)").run(runId, group.number, group.agent, group.session, group.resumed);
          if (item.agentId) seen.add(item.agentId);
        } else if (!group.session && item.sessionId) {
          group.session = item.sessionId;
          writer.prepare("UPDATE groups SET session=? WHERE run=? AND number=?").run(group.session, runId, group.number);
        }
        const preview = summarize(full), stats = responseStats((item.payload as any)?.message);
        const agent = agents.find(agent => agent.id === item.agentId);
        const searchable = searchText([item.title, item.kind, item.source.path, item.callId ?? "", agent?.name ?? "",
          ...item.blocks.flatMap(block => [block.title, block.text, block.callId ?? ""])].join("\n"));
        insert.run(runId, ordinal, group.number, item.agentId, item.sessionId, item.source.sequence, item.source.path,
          item.source.line!, location.offset, location.length, digest(buffer.subarray(location.offset, location.offset + location.length)),
          item.source.entryId ?? null, item.source.parentId ?? null, item.source.annotation ? 1 : 0,
          preview.level, preview.toolError ? 1 : 0, JSON.stringify(preview), searchable,
          typeof (item.payload as any)?.message?.responseId === "string" ? (item.payload as any).message.responseId : null,
          stats ? JSON.stringify(stats) : null,
          item.source.annotation || item.source.line === 1 ? JSON.stringify(item.blocks) : null);
        return full;
      };
      const nextLines = new Map<string, number>();
      for (const event of events) {
        if (event.type === "session") {
          const p = event.data as SessionPublication, agent = bySession.get(p.sessionId)!;
          const added = lines.get(p.sessionId)!;
          let next = nextLines.get(p.sessionId) ?? 0;
          while (next < added.length && added[next].line <= p.entries + 1) {
            const line = added[next++];
            const entry = line.entry;
            const number = agent.sessions.findIndex(session => session.sessionId === p.sessionId) + 1;
            const item = append({ ...(line.line === 1 ? {
              kind: number > 1 ? "rollover" : "session", title: number > 1 ? `Conversation ${number} · Same Agent Continues` : "Conversation Started",
              blocks: [{ kind: "session", title: "Session Header", text: `Session ${entry.id}\nWorking directory: ${entry.cwd}` }], at: entry.timestamp, payload: entry,
            } : nativeItem(entry)), agentId: agent.id, sessionId: p.sessionId,
              source: { sequence: event.sequence, path: p.path, line: line.line,
                ...(line.line > 1 ? { entryId: entry.id, parentId: entry.parentId } : {}) } }, line, contents.get(p.sessionId)!);
            for (const [index, block] of item.blocks.entries()) if (block.kind === "tool-call" && block.callId) {
              writer.prepare("INSERT INTO calls VALUES (?,?,?,?,?,?,?,NULL)").run(runId, ++toolNumber, p.sessionId, block.callId, entry.id, ordinal, index);
            }
            if (item.kind === "tool-result" && item.callId) {
              const candidates = writer.prepare("SELECT * FROM calls WHERE run=? AND session=? AND call_id=? ORDER BY number DESC")
                .all(runId, p.sessionId, item.callId);
              const byEntry = new Map<string, Row>();
              for (const candidate of candidates) if (!byEntry.has(String(candidate.entry_id))) {
                byEntry.set(String(candidate.entry_id), candidate);
              }
              let call: Row | undefined;
              // Stop at the nearest matching ancestor: the usual adjacent pair
              // costs one step, not a traversal of the entire prior transcript.
              for (let parent = entry.parentId; byEntry.size && parent && !call;
                   parent = trees.get(p.sessionId)!.get(parent)?.parent) {
                this.metrics.toolAncestorSteps++; call = byEntry.get(parent);
              }
              if (call) {
                writer.prepare("INSERT INTO results VALUES (?,?,?,?,?)").run(runId, ordinal, call.ordinal!, call.block!, call.number!);
                writer.prepare("UPDATE calls SET result=coalesce(result,?) WHERE run=? AND number=?").run(ordinal, runId, call.number!);
              }
            }
          }
          nextLines.set(p.sessionId, next);
          counts.set(p.sessionId, p.entries);
        } else if (event.type === "checkpoint") {
          const previous = projection;
          projection = applyChanges(projection, (event.data as any).changes);
          const active = projection.schemaVersion === 3 ? projection.activeAgentId : null;
          const source = { sequence: event.sequence, path: "workflow.jsonl", line: event.sequence * 2 - 1, annotation: true };
          const location = journalLines[source.line - 1];
          if (active && priorActive && active !== priorActive) {
            const from = agents.find(agent => agent.id === priorActive)!, to = agents.find(agent => agent.id === active)!;
            const returning = from.parentId === active;
            append({ agentId: active, sessionId: to.sessions.filter(session => counts.has(session.sessionId)).at(-1)?.sessionId ?? null,
              kind: returning ? "return" : "handoff", title: returning ? `Returned from ${from.name} · ${from.id}` : `Delegated by ${from.name} · ${from.id}`,
              blocks: [{ kind: "workflow", title: "Workflow Annotation", text: returning ? `${to.name} resumes.` : to.title }],
              at: event.at, source, payload: event }, location, journalBuffer);
          }
          priorActive = active ?? priorActive;
          if (!previous || previous.status !== projection.status) append({ agentId: null, sessionId: null,
            kind: "lifecycle", title: `Job ${projection.status[0].toUpperCase()}${projection.status.slice(1)}`,
            blocks: [{ kind: "workflow", title: "Workflow Annotation", text: projection.failure ?? projection.resultSummary ?? "Saved workflow checkpoint" }],
            at: event.at, source, payload: event, isError: ["interrupted", "failed"].includes(projection.status) }, location, journalBuffer);
        }
      }
      for (const p of run.sessions) {
        const serialized = JSON.stringify(p);
        if (serialized === JSON.stringify(oldBySession.get(p.sessionId))) continue;
        writer.prepare("INSERT OR REPLACE INTO publications VALUES (?,?,?)").run(runId, p.sessionId, serialized);
        const tree = trees.get(p.sessionId)!, active = new Set<string>();
        for (let id = p.leafId; id; id = tree.get(id)?.parent ?? null) active.add(id);
        // An ordinary append does not rewrite thousands of unchanged branch
        // flags. Only entries whose membership changed need an UPDATE.
        const update = writer.prepare("UPDATE records SET active_branch=? WHERE run=? AND session=? AND entry_id=?");
        for (const [id, entry] of tree) if (entry.active !== active.has(id)) {
          update.run(active.has(id) ? 1 : 0, runId, p.sessionId, id);
        }
      }
      let attributed = 0;
      for (const [index, inference] of run.inferences.entries()) {
        if (inference.revision !== 2 || !inference.providerResponseId) continue;
        const matches = writer.prepare("SELECT ordinal,stats FROM records WHERE run=? AND session=? AND response_id=? AND stats IS NOT NULL")
          .all(runId, inference.sessionId, inference.providerResponseId);
        if (matches.length !== 1) continue; // Never guess across synthetic messages or ambiguous imported IDs.
        const record = matches[0]; attributed++;
        const stats = JSON.stringify(attachInference(JSON.parse(String(record.stats)), inference, index + 1));
        if (stats !== record.stats) writer.prepare("UPDATE records SET stats=? WHERE run=? AND ordinal=?")
          .run(stats, runId, record.ordinal!);
      }
      const costs = run.inferences.filter(r => r.revision === 2).map(reportedCost).filter((n): n is number => n !== null);
      const prompt = clipped(request.prompt, 1600);
      const metadata = { schemaVersion: 3, runId, request: { ...request, prompt: prompt.text, truncated: prompt.truncated },
        status: run.state.status, phase: run.state.phase, startedAt: run.state.startedAt, endedAt: run.state.endedAt,
        savedAt: run.state.savedAt, publishedAt: run.journalEntries.at(-1)!.at,
        archived: run.metadata.isArchived, incomplete: run.journal.incomplete, legacy: run.state.schemaVersion === 2,
        agents: agents.map(({ instructions: _, ...agent }, index) => ({ ...agent, number: index + 1 })), totalItems: ordinal,
        accounting: { calls: run.inferences.length, completed: run.inferences.filter(r => r.revision === 2).length,
          attributed, reportedCost: costs.reduce((a, b) => a + b, 0), costCoverage: costs.length },
        sessions: run.sessions.map(p => ({ sessionId: p.sessionId, url: `/api/v2/sessions/${runId}/${p.sessionId}/download?revision=${p.sha256}` })) };
      writer.prepare("UPDATE runs SET revision=?,journal_hash=?,journal_prefix=?,sequence=?,projection=?,prior_active=?,manifest=?,watch=?,metadata=? WHERE id=?")
        .run(revision, run.journal.hash, JSON.stringify(journalPrefix), run.journal.sequence, JSON.stringify(projection), priorActive,
          JSON.stringify(manifest), watch, JSON.stringify(metadata), runId);
      writer.exec("COMMIT");
      if (extend) this.metrics.updates++; else this.metrics.builds++;
    } catch (error) { writer.exec("ROLLBACK"); throw error; }
    // No reader holds a cursor/transaction between worker operations. Reclaim
    // the WAL after ingestion rather than retaining another full cache-sized
    // file following a large cold build. This never touches source storage.
    writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return this.get("SELECT * FROM runs WHERE id=?", runId)!;
  }
  private relations(run: string, ordinal: number, item: any) {
    const blocks = new Map<number, any>(item.blocks.map((block: any, index: number) => [block.index ?? index, block]));
    for (const call of this.all("SELECT * FROM calls WHERE run=? AND ordinal=? AND block<?", run, ordinal, item.blocks.length)) {
      const block = blocks.get(call.block);
      if (block) {
        block.reference = `T${String(call.number).padStart(2, "0")}`;
        if (call.result) block.relatedItemId = `item-${call.result}`;
      }
    }
    const result = this.get("SELECT * FROM results WHERE run=? AND ordinal=?", run, ordinal);
    if (result) { item.reference = `T${String(result.number).padStart(2, "0")}`; item.relatedItemId = `item-${result.call_ordinal}-block-${result.block}`; }
    return item;
  }
  private source(row: Row) {
    return { sequence: row.sequence, path: row.path, line: row.source_line,
      ...(row.annotation ? { annotation: true } : { activeBranch: !!row.active_branch }) };
  }
  async page(runId: string, query: TimelineQuery) {
    // Re-validate even for in-process consumers, not just the HTTP parser.
    const params = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
    const q = parseTimelineQuery(params), cached = await this.ensure(runId);
    // Empty search uses indexes only; do not scan every full-text column merely
    // to discover that every string contains the empty string.
    const showToolErrors = q.toolErrors === 1 && q.level < 3;
    const filter = "run=? AND " + (showToolErrors ? "(level<=? OR tool_error=1)" : "level<=?")
      + (q.q ? " AND instr(search_text,?)>0" : "");
    const args: (string | number)[] = [runId, q.level, ...(q.q ? [searchText(q.q)] : [])];
    const fingerprint = digest(JSON.stringify([q.level, q.q, q.order, q.limit, q.toolErrors]));
    let position: number | undefined, previous = false, inclusive = false;
    if (q.cursor) {
      try {
        const cursor = JSON.parse(Buffer.from(q.cursor, "base64url").toString("utf8"));
        if (Object.keys(cursor).sort().join() !== "filter,position,previous,revision" || cursor.filter !== fingerprint ||
            !Number.isSafeInteger(cursor.position) || cursor.position < 1 || typeof cursor.previous !== "boolean") throw new Error();
        if (cursor.revision !== cached.revision) throw changed();
        position = cursor.position; previous = cursor.previous;
      } catch (error) {
        if (error instanceof TimelineQueryError) throw error;
        throw new TimelineQueryError(400, "Invalid page cursor.");
      }
    } else if (q.anchor) {
      const [kind, number] = q.anchor.split("-");
      const record = this.get(`SELECT ordinal FROM records WHERE ${filter} AND ${kind === "group" ? "group_number" : "ordinal"}=? ORDER BY ordinal ${q.order === "asc" ? "ASC" : "DESC"} LIMIT 1`, ...args, Number(number));
      if (!record) throw new TimelineQueryError(404, "This target is absent or hidden by the selected filters.");
      position = record.ordinal; inclusive = true;
    }
    const ascending = (q.order === "asc") !== previous;
    const boundary = position === undefined ? "" : ` AND ordinal ${ascending ? ">" : "<"}${inclusive ? "=" : ""} ?`;
    const records = this.all(`SELECT ordinal,group_number,agent,session,sequence,path,source_line,entry_id,active_branch,annotation,preview,stats,byte_length FROM records WHERE ${filter}${boundary} ORDER BY ordinal ${ascending ? "ASC" : "DESC"} LIMIT ?`,
      ...args, ...(position === undefined ? [] : [position]), q.limit + 1);
    records.splice(q.limit);
    if (previous) records.reverse();
    const cursor = (row: Row | undefined, back: boolean) => {
      if (!row) return null;
      const comparison = (q.order === "asc") !== back ? ">" : "<";
      if (!this.get(`SELECT 1 FROM records WHERE ${filter} AND ordinal ${comparison} ? LIMIT 1`, ...args, row.ordinal)) return null;
      return Buffer.from(JSON.stringify({ revision: cached.revision, filter: fingerprint, position: row.ordinal, previous: back })).toString("base64url");
    };
    const metadata = JSON.parse(cached.metadata);
    const outline = this.all("SELECT * FROM groups WHERE run=? ORDER BY number", runId).map(group => ({ id: `group-${group.number}`,
      ordinal: group.number - 1, agentId: group.agent, sessionId: group.session, resumed: !!group.resumed }));
    const groups: any[] = [];
    for (const row of records) {
      let group = groups.at(-1);
      if (!group || group.ordinal !== row.group_number - 1) { group = { ...outline[row.group_number - 1], items: [] }; groups.push(group); }
      const preview = JSON.parse(row.preview);
      const item = this.relations(runId, row.ordinal, { ...preview, id: `item-${row.ordinal}`,
        key: digest(JSON.stringify([row.path, row.entry_id, row.entry_id === null ? row.source_line : null,
          row.annotation ? preview.kind : null])), agentId: row.agent, sessionId: row.session,
        source: this.source(row), sourceBytes: row.byte_length + 1, stats: row.stats ? JSON.parse(row.stats) : null });
      // An overridden error includes its bounded activity diagnostics, not just
      // an empty attention card. Reasoning/full-detail blocks still need tier 4.
      const blockLevel = showToolErrors && item.toolError ? 3 : q.level;
      item.blocks = item.blocks.filter((block: any) => block.level <= blockLevel);
      group.items.push(item);
    }
    return { ...metadata, revision: cached.revision, query: { level: q.level, q: q.q, order: q.order, limit: q.limit, toolErrors: q.toolErrors },
      outline, groups, matchingItems: this.get(`SELECT count(*) AS n FROM records WHERE ${filter}`, ...args)!.n,
      previousCursor: cursor(records[0], true), nextCursor: cursor(records.at(-1), false) };
  }
  async detail(runId: string, id: string, revision: string, download = false): Promise<any> {
    const cached = await this.ensure(runId);
    if (revision !== cached.revision) throw changed();
    const metadata = JSON.parse(cached.metadata);
    if (id === "request") {
      const bytes = await safeReadBytes(this.store.root, `requests/${metadata.request.id}.json`);
      if (digest(bytes) !== JSON.parse(cached.manifest)[2].hash) throw changed();
      return { kind: "request", text: JSON.parse(bytes.toString("utf8")).prompt };
    }
    const agent = metadata.agents.find((agent: any) => agent.id === id);
    if (agent) {
      const bytes = await safeReadBytes(this.store.root, `runs/${runId}/config/frozen.json`);
      if (digest(bytes) !== JSON.parse(cached.manifest)[1].hash) throw changed();
      const config = JSON.parse(bytes.toString("utf8"));
      const definition = (config.agents ?? config.personalities).find((item: any) => item.id === agent.definition);
      return { kind: "instructions", text: definition?.instructions ?? "" };
    }
    if (!/^item-[1-9]\d*$/.test(id)) throw new TimelineQueryError(404, "Record not found.");
    const row = this.get("SELECT * FROM records WHERE run=? AND ordinal=?", runId, Number(id.slice(5)));
    if (!row) throw new TimelineQueryError(404, "Record not found.");
    const path = this.store.path(`runs/${runId}`, row.path);
    if (await realpath(path) !== path) throw new Error("Invalid source location");
    const file = await open(path, "r");
    const buffer = Buffer.alloc(row.byte_length + 1);
    try {
      let offset = 0;
      while (offset < buffer.length) {
        const read = await file.read(buffer, offset, buffer.length - offset, row.byte_start + offset);
        if (!read.bytesRead) throw new Error("Truncated source record");
        offset += read.bytesRead;
      }
    } finally { await file.close(); }
    if (buffer.at(-1) !== 10 || digest(buffer.subarray(0, -1)) !== row.source_hash) throw new Error("Changed source record");
    if (download) return { raw: buffer };
    const payload = JSON.parse(buffer.subarray(0, -1).toString("utf8"));
    const summary = JSON.parse(row.preview);
    const item = row.annotation || row.source_line === 1
      ? { ...summary, blocks: JSON.parse(row.auxiliary), payload } : nativeItem(payload);
    return this.relations(runId, row.ordinal, { ...item, id, agentId: row.agent, sessionId: row.session,
      source: { ...this.source(row), entryId: row.entry_id ?? undefined, parentId: row.parent_id },
      stats: row.stats ? JSON.parse(row.stats) : null });
  }
}
