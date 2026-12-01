import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname } from "node:path";
import { syncDirectory } from "./storage.ts";
import type { PersistedMessage } from "./agent-workflow.ts";

/** After Pi's prompt ends, read its last persisted message. A terminal tool
 * result may advance the job only after the file and directory are synced. */
// @relation(RF-SW-FLOOR-033, scope=range_start, role=Implementation)
export async function readPersistedMessage(path: string, sessionId: string, cwd: string, durable: boolean): Promise<PersistedMessage | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new Error("Pi session is not a regular file");
    const content = await file.readFile("utf8");
    const first = content.indexOf("\n");
    if (first < 0 || !content.endsWith("\n")) throw new Error("Incomplete Pi session");
    const header = JSON.parse(content.slice(0, first));
    if (header?.type !== "session" || header.id !== sessionId || header.cwd !== cwd) throw new Error("Unexpected Pi session identity");
    let message: PersistedMessage | undefined;
    for (let end = content.length - 1; end > first;) {
      const start = content.lastIndexOf("\n", end - 1);
      const entry = JSON.parse(content.slice(start + 1, end));
      if (entry?.type === "message") { message = entry.message; break; }
      end = start;
    }
    if (durable) {
      await file.sync();
      await syncDirectory(dirname(path));
      await syncDirectory(dirname(dirname(path)));
      const after = await lstat(path, { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.ctimeNs !== after.ctimeNs) {
        throw new Error("Pi session changed while confirming tool result");
      }
    }
    return message;
  } finally { await file.close(); }
}
// @relation(RF-SW-FLOOR-033, scope=range_end)
