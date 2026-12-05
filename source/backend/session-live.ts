import { watch, type FSWatcher } from "node:fs";
import type { ServerResponse } from "node:http";
import type { ManagedTranscript } from "./session-rollup.ts";

interface Client {
  response: ServerResponse;
  key?: string;
  revision?: string;
  ready?: boolean;
}

type Row = { key: string; revision: string; view: unknown; requestId?: string; transcript?: ManagedTranscript };

/** One watcher and reconciliation loop for all connected viewers. A reconnect
 * gets a fresh baseline, not an unbounded backlog of events. */
export class SessionLive {
  private clients = new Set<Client>();
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;
  private watcherRetry?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private running = false;
  private generation = 0;
  private dirty = false;
  private rows = new Map<string, Row>();
  private sessionsDirty = true;
  private queue?: string;
  private queueDirty = true;

  private source: {
    directory: string;
    load: () => Promise<Row[]>;
    loadQueue: () => unknown;
    requestRevision: (id: string) => string | undefined;
    followupRevision?: (key: string) => string;
    rollupRevisions?: (keys: Iterable<string>, rows: ReadonlyMap<string, Row>) => ReadonlyMap<string, string>;
  };

  constructor(source: SessionLive["source"]) { this.source = source; }

  connect(response: ServerResponse, key?: string) {
    // @relation(RF-SW-FLOOR-046, scope=line, role=Implementation)
    if (this.clients.size >= 64) { response.writeHead(503).end(); return; }
    const client: Client = { response, key };
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no",
    });
    response.write("retry: 2000\n\n");
    // @relation(RF-SW-FLOOR-046, scope=line, role=Implementation)
    this.clients.add(client);
    response.on("close", () => {
      // @relation(RF-SW-FLOOR-046, scope=line, role=Implementation)
      this.clients.delete(client);
      // @relation(RF-SW-FLOOR-045, scope=line, role=Implementation)
      if (!this.clients.size) this.stopWatching();
    });
    this.startWatcher();
    this.heartbeat ??= setInterval(() => {
      for (const client of this.clients) this.write(client, ": heartbeat\n\n");
      this.queueDirty = true;
      this.startWatcher();
      this.invalidate();
    }, 15_000).unref();
    this.queueDirty = true;
    this.invalidate();
  }

  private startWatcher() {
    if (this.watcher || this.watcherRetry || !this.clients.size) return;
    try {
      const watcher = this.watcher = watch(this.source.directory, { recursive: true, persistent: false }, (event, path) => {
        if (this.watcher === watcher && (event === "rename" || !path || path.endsWith(".jsonl"))) this.invalidate();
      });
      watcher.on("error", () => watcher.close());
      watcher.on("close", () => {
        if (this.watcher === watcher) { this.watcher = undefined; this.retryWatcher(); }
      });
    } catch { this.retryWatcher(); }
  }

  private retryWatcher() {
    // Pi can create its session root after the server starts. Reconcile
    // immediately when it appears, even if no earlier events were visible.
    if (!this.clients.size) return;
    this.watcherRetry ??= setTimeout(() => {
      this.watcherRetry = undefined;
      this.startWatcher();
      if (this.watcher) this.invalidate();
    }, 1000).unref();
  }

  invalidate() { this.sessionsDirty = true; this.schedule(); }
  queueChanged() { this.queueDirty = true; this.invalidate(); }

  private schedule() {
    // @relation(RF-SW-FLOOR-045, scope=line, role=Implementation)
    if (!this.clients.size) return;
    this.dirty = true;
    if (!this.running && !this.timer) this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, 100).unref();
  }

  private write({ response }: Client, frame: string) {
    // Don't queue history behind a slow peer. It can reconnect and resync.
    if (response.destroyed || response.writableEnded) return;
    if (response.writableNeedDrain) response.destroy();
    else response.write(frame);
  }

  private async refresh() {
    if (!this.clients.size) return;
    const generation = this.generation;
    this.running = true;
    this.dirty = false;
    try {
      const refreshQueue = this.queueDirty, refreshSessions = this.sessionsDirty;
      this.queueDirty = this.sessionsDirty = false;
      const next = refreshSessions ? new Map((await this.source.load()).map(row => [row.key, row])) : this.rows;
      // An in-flight index scan may finish after idle. Don't publish its
      // results to a new group of clients; they need a fresh baseline.
      // @relation(RF-SW-FLOOR-045, scope=line, role=Implementation)
      if (generation !== this.generation) return;
      // @relation(RF-SW-FLOOR-028, scope=range_start, role=Implementation)
      const upserts = refreshSessions ? [...next.values()].filter(row => row.revision !== this.rows.get(row.key)?.revision).map(row => row.view) : [];
      const removals = refreshSessions ? [...this.rows.keys()].filter(key => !next.has(key)) : [];
      const patch = upserts.length || removals.length ? event("sessions", { upserts, removals }) : undefined;
      const queue = refreshQueue ? JSON.stringify(this.source.loadQueue()) : this.queue;
      let snapshot: string | undefined;
      const detailKeys = new Set([...this.clients].flatMap(client => client.key ? [client.key] : []));
      const rollupRevisions = detailKeys.size ? this.source.rollupRevisions?.(detailKeys, next) : undefined;
      for (const client of this.clients) {
        if (client.key) {
          const row = next.get(client.key);
          const revision = row && JSON.stringify([row.revision, row.requestId && this.source.requestRevision(row.requestId),
            this.source.followupRevision?.(client.key), rollupRevisions?.get(client.key)]);
          if (!client.ready || client.revision !== revision) this.write(client, event("session", { available: revision !== undefined }));
          client.revision = revision;
        } else {
          if (!client.ready) this.write(client, snapshot ??= event("snapshot", {
            sessions: [...next.values()].map(row => row.view), requests: JSON.parse(queue ?? "[]"),
          }));
          else {
            const frame = (patch ?? "") + (queue !== this.queue ? `event: queue\ndata: ${queue}\n\n` : "");
            if (frame) this.write(client, frame);
          }
        }
        client.ready = true;
      }
      // @relation(RF-SW-FLOOR-028, scope=range_end)
      this.rows = next;
      this.queue = queue;
    } catch { this.queueDirty = this.sessionsDirty = true; /* Retry on the next invalidation or heartbeat. */ }
    finally {
      this.running = false;
      if (this.dirty) this.schedule();
    }
  }

  // @relation(RF-SW-FLOOR-045, scope=range_start, role=Implementation)
  private stopWatching() {
    this.generation++;
    this.dirty = false;
    this.watcher?.close();
    this.watcher = undefined;
    clearInterval(this.heartbeat);
    clearTimeout(this.timer);
    clearTimeout(this.watcherRetry);
    this.heartbeat = this.timer = this.watcherRetry = undefined;
    this.rows.clear();
    this.queue = undefined;
  }

  // @relation(RF-SW-FLOOR-045, scope=range_end)

  close() {
    for (const { response } of this.clients) response.end();
    this.clients.clear();
    this.stopWatching();
  }
}

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
