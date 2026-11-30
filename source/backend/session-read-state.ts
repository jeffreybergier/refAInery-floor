import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

interface Row { key: string; revision: string; read_at: number }

export interface SessionRead {
  readAt: number;
  revision: string;
}

/**
 * Durable read receipts: the transcript revision the user last saw for each session.
 * Unlike the disposable session index cache, this store is user data and must not be
 * cleared to speed the UI up. It holds no transcript content, only opaque revisions and timestamps.
 */
export class SessionReadState {
  private db?: DatabaseSync;
  private directory?: string;
  constructor(directory?: string) { this.directory = directory; }

  private async initialize() {
    if (this.db) return this.db;
    let file = ":memory:";
    if (this.directory) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      file = join(this.directory, "session-read-state.sqlite");
      await (await open(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)).close();
    }
    const db = new DatabaseSync(file);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS session_reads (key TEXT PRIMARY KEY, revision TEXT NOT NULL, read_at INTEGER NOT NULL)");
      return this.db = db;
    } catch (error) { db.close(); throw error; }
  }

  async all() {
    const db = await this.initialize();
    const rows = db.prepare("SELECT key, revision, read_at FROM session_reads").all() as unknown as Row[];
    return new Map(rows.map(row => [row.key, { readAt: row.read_at, revision: row.revision }] as const));
  }

  async record(key: string, revision: string, readAt = Date.now()) {
    const db = await this.initialize();
    db.prepare("INSERT INTO session_reads VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET revision = excluded.revision, read_at = excluded.read_at")
      .run(key, revision, readAt);
    return { readAt, revision };
  }

  /** Receipts are only worth keeping for sessions that still exist. */
  async prune(keys: Set<string>) {
    const db = await this.initialize();
    const remove = db.prepare("DELETE FROM session_reads WHERE key = ?");
    let removed = 0;
    db.exec("BEGIN");
    try {
      for (const row of db.prepare("SELECT key FROM session_reads").all() as unknown as { key: string }[]) {
        if (!keys.has(row.key)) { remove.run(row.key); removed++; }
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return removed;
  }

  async close() {
    this.db?.close();
    this.db = undefined;
  }
}
