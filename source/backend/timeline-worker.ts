import { parentPort, workerData } from "node:worker_threads";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./storage.ts";
import { UnsupportedRunError } from "./workflow.ts";
import { TimelineIndex, TimelineQueryError } from "./timeline-index.ts";

const temporary = !workerData.cacheDirectory;
const directory = workerData.cacheDirectory ?? await mkdtemp(join(tmpdir(), "refainery-view-cache-"));
const index = await TimelineIndex.open(new Store(workerData.root), directory);
const operations = new Set<Promise<void>>();
parentPort!.on("message", ({ id, action, args }) => {
  if (action === "close") {
    void Promise.allSettled([...operations]).then(async () => {
      index.close();
      if (temporary) await rm(directory, { recursive: true, force: true });
      parentPort!.postMessage({ id, result: null }); parentPort!.close();
    });
    return;
  }
  const operation = (async () => {
    try {
      const result = action === "page" ? await index.page(args[0], args[1])
        : action === "detail" ? await index.detail(args[0], args[1], args[2], args[3])
        : action === "probe" ? await index.probe(args[0], args[1])
        : (() => { throw new Error("Unknown viewer operation"); })();
      parentPort!.postMessage({ id, result });
    } catch (error) {
      parentPort!.postMessage({ id, error: error instanceof TimelineQueryError || error instanceof UnsupportedRunError
        ? { status: error.status, message: error.message }
        : { status: 503, message: "Job records are unavailable or invalid. Nothing was resumed or repaired." } });
    }
  })();
  operations.add(operation);
  void operation.finally(() => operations.delete(operation));
});
