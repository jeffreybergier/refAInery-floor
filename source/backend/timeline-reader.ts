import { Worker } from "node:worker_threads";
import type { Store } from "./storage.ts";
import { TimelineQueryError, type TimelineQuery } from "./timeline-index.ts";

/** Lazy, application-local worker. Disposable test stores get disposable caches;
 * only the shared storage mount uses the dedicated Compose cache volume. */
export class TimelineReader {
  private worker?: Worker;
  private serial = 0;
  private closed = false;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private root: string;
  private cacheDirectory?: string;
  constructor(store: Store, cacheDirectory?: string) {
    this.root = store.root;
    this.cacheDirectory = cacheDirectory ?? (store.root === "/storage-repo" ? process.env.REFAINERY_CACHE_DIR ?? "/cache" : undefined);
  }
  private call(action: string, args: unknown[]): Promise<any> {
    if (this.closed) return Promise.reject(new Error("Viewer closed"));
    if (!this.worker) {
      const worker = this.worker = new Worker(new URL("./timeline-worker.ts", import.meta.url), {
        workerData: { root: this.root, cacheDirectory: this.cacheDirectory },
      });
      worker.on("message", ({ id, result, error }) => {
        const callback = this.pending.get(id);
        this.pending.delete(id);
        if (error) callback?.reject(new TimelineQueryError(error.status, error.message));
        else callback?.resolve(result);
        if (!this.pending.size) worker.unref();
      });
      const failed = () => {
        // An error can be followed by exit after a replacement worker starts.
        // Never reject the replacement's requests from the old generation.
        if (this.worker !== worker) return;
        for (const callback of this.pending.values()) callback.reject(new Error("Viewer worker unavailable"));
        this.pending.clear();
        if (this.worker === worker) this.worker = undefined;
      };
      worker.on("error", failed);
      worker.on("exit", failed);
    }
    this.worker.ref();
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker!.postMessage({ id, action, args });
    });
  }
  page(run: string, query: TimelineQuery) { return this.call("page", [run, query]); }
  detail(run: string, id: string, revision: string, download = false) { return this.call("detail", [run, id, revision, download]); }
  probe(run: string, revision: string) { return this.call("probe", [run, revision]); }
  async close() {
    if (this.closed) return;
    const closing = this.worker ? this.call("close", []) : Promise.resolve();
    this.closed = true;
    await closing;
  }
}
