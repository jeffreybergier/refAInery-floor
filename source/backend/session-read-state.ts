import { constants } from "node:fs";
import { access, mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

interface Row { key: string; revision: string; read_at: number; anchor: string | null }

export interface SessionRead {
  readAt: number;
  revision: string;
  anchor?: string;
}

/** Where receipts lived before they joined the coordinator database. */
const legacyReadStateFile = "session-read-state.sqlite";
const coordinatorFile = "coordinator.sqlite";

/**
 * Durable read receipts: the transcript revision the user last saw for each session.
 * Unlike the disposable session index cache, this store is user data and must not be
 * cleared to speed the UI up. It holds no transcript content, only opaque revisions and timestamps.
 * Receipts share the coordinator database; on first use they are copied out of the
 * one-file-per-feature store this replaced. Its own connection keeps a receipt failure
 * from degrading intake, and busy_timeout lets it queue behind a queue commit.
 */
export class SessionReadState {
  private db?: DatabaseSync;
  private file: string;
  private legacy?: string;
  /** `file` is the database to use (the coordinator's), `directory` its state directory
   * so receipts from the one-file-per-feature layout can be adopted, `:memory:` the default. */
  // @relation(RF-SW-FLOOR-027, scope=range_start, role=Implementation)
  constructor(options: { file?: string; directory?: string } = {}) {
    this.file = options.file ?? (options.directory ? join(options.directory, coordinatorFile) : ":memory:");
    this.legacy = options.directory ? join(options.directory, legacyReadStateFile) : undefined;
    if (this.legacy === this.file) this.legacy = undefined;
  }

  // @relation(RF-SW-FLOOR-027, scope=range_end)

  // @relation(RF-SW-FLOOR-080, scope=range_start, role=Implementation)
  private static async hasLegacyFile(directory: string) {
    return await access(join(directory, legacyReadStateFile)).then(() => true, () => false);
  }

  // @relation(RF-SW-FLOOR-080, scope=range_end)

  // @relation(RF-SW-FLOOR-027, scope=range_start, role=Implementation)
  private async initialize() {
    if (this.db) return this.db;
    if (this.file !== ":memory:") {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      await (await open(this.file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)).close();
    }
    const db = new DatabaseSync(this.file);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("CREATE TABLE IF NOT EXISTS session_reads (key TEXT PRIMARY KEY, revision TEXT NOT NULL, read_at INTEGER NOT NULL)");
      if (!db.prepare("SELECT 1 FROM pragma_table_info('session_reads') WHERE name='anchor'").get())
        db.exec('ALTER TABLE session_reads ADD COLUMN anchor TEXT');
      // @relation(RF-SW-FLOOR-080, scope=range_start, role=Implementation)
      if (this.legacy && await SessionReadState.hasLegacyFile(dirname(this.legacy))) {
        db.exec("BEGIN IMMEDIATE");
        try {
          db.exec(`ATTACH DATABASE ${JSON.stringify(this.legacy)} AS legacy`);
          const copied = db.prepare("SELECT name FROM legacy.sqlite_master WHERE type = 'table' AND name = 'session_reads'").get();
          if (copied) db.exec("INSERT OR IGNORE INTO session_reads(key,revision,read_at) SELECT key, revision, read_at FROM legacy.session_reads");
          db.exec("COMMIT");
        } catch (error) { try { db.exec("ROLLBACK"); } catch { /* Already rolled back. */ } throw error; }
        try { db.exec("DETACH DATABASE legacy"); } catch { /* An attached file is released when this connection closes. */ }
        // Only a completed copy may remove the file it copied from.
        await rm(this.legacy, { force: true });
        for (const sidecar of ["-wal", "-shm", "-journal"]) await rm(this.legacy + sidecar, { force: true });
        this.legacy = undefined;
      }
      // @relation(RF-SW-FLOOR-080, scope=range_end)
      return this.db = db;
    } catch (error) { db.close(); throw error; }
  }

  async get(key: string): Promise<SessionRead | undefined> {
    const db = await this.initialize();
    const row = db.prepare("SELECT revision, read_at, anchor FROM session_reads WHERE key = ?").get(key) as Omit<Row, "key"> | undefined;
    return row && { readAt: row.read_at, revision: row.revision, ...(row.anchor && {anchor:row.anchor}) };
  }

  async all() {
    const db = await this.initialize();
    const rows = db.prepare("SELECT key, revision, read_at, anchor FROM session_reads").all() as unknown as Row[];
    return new Map(rows.map(row => [row.key, { readAt: row.read_at, revision: row.revision, ...(row.anchor && {anchor:row.anchor}) }] as const));
  }

  /** Commit a receipt batch together, without overwriting a concurrent reader's newer position. */
  async recordBatch(positions: (SessionRead & {key:string})[], expected: Map<string,SessionRead>) {
    const db = await this.initialize();
    db.exec('BEGIN IMMEDIATE');
    try {
      const get = db.prepare('SELECT revision, read_at, anchor FROM session_reads WHERE key=?');
      const put = db.prepare('INSERT OR REPLACE INTO session_reads(key,revision,read_at,anchor) VALUES(?,?,?,?)');
      for (const {key,revision,readAt,anchor} of positions) {
        const current = get.get(key), old = expected.get(key);
        if (current?.revision !== old?.revision || current?.read_at !== old?.readAt ||
            (current?.anchor ?? undefined) !== old?.anchor) {
          db.exec('ROLLBACK');
          return false;
        }
        put.run(key,revision,readAt,anchor ?? null);
      }
      db.exec('COMMIT');
      return true;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  async record(key: string, revision: string, readAt = Date.now(), anchor?: string) {
    const db = await this.initialize();
    db.prepare(`INSERT INTO session_reads(key,revision,read_at,anchor) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET revision=excluded.revision, read_at=excluded.read_at, anchor=excluded.anchor`)
      .run(key, revision, readAt, anchor ?? null);
    return { readAt, revision };
  }

  // @relation(RF-SW-FLOOR-027, scope=range_end)

  /** Receipts are only worth keeping for sessions that still exist. */
  // @relation(RF-SW-FLOOR-080, scope=range_start, role=Implementation)
  async prune(keys: Set<string>) {
    const db = await this.initialize();
    const result = db.prepare("DELETE FROM session_reads WHERE key NOT IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify([...keys]));
    return Number(result.changes);
  }

  // @relation(RF-SW-FLOOR-080, scope=range_end)

  async close() {
    this.db?.close();
    this.db = undefined;
  }
}
