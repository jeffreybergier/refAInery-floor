import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname } from "node:path";
import { syncDirectory } from "./storage.ts";
import type { PersistedMessage } from "./agent-workflow.ts";

export async function readPersistedMessage(path: string, sessionId: string, cwd: string, durable: boolean) {
  return (await readPersistedTurn(path, sessionId, cwd, durable)).last;
}

/** Read either the last message or all results of the identified handoff turn.
 * The coordinator advances only after the file and directory are synced. */
// @relation(RF-SW-FLOOR-033, scope=range_start, role=Implementation)
export async function readPersistedTurn(path: string, sessionId: string, cwd: string, durable: boolean, assistantEntryId?: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new Error("Pi session is not a regular file");
    const content = await file.readFile("utf8");
    const first = content.indexOf("\n");
    if (first < 0 || !content.endsWith("\n")) throw new Error("Incomplete Pi session");
    const header = JSON.parse(content.slice(0, first));
    if (header?.type !== "session" || header.id !== sessionId || header.cwd !== cwd) throw new Error("Unexpected Pi session identity");
    let last: PersistedMessage | undefined;
    let found = false;
    const results: PersistedMessage[] = [];
    for (let end = content.length - 1; end > first;) {
      const start = content.lastIndexOf("\n", end - 1);
      const entry = JSON.parse(content.slice(start + 1, end));
      end = start;
      if (entry?.type !== "message") continue;
      const message: PersistedMessage = entry.message;
      last ??= message;
      if (!assistantEntryId) break;
      if (message.role === "assistant" && entry.id === assistantEntryId && message.stopReason === "toolUse") {
        found = true; break;
      }
      if (message.role === "toolResult") results.push(message);
      // On a controlled yield Pi may persist an aborted continuation after the tool round.
      else if (message !== last || message.role !== "assistant" || message.stopReason !== "aborted") break;
    }
    if (assistantEntryId && !found) throw new Error("Could not verify the persisted Pi handoff turn");
    if (durable) {
      await file.sync();
      await syncDirectory(dirname(path));
      await syncDirectory(dirname(dirname(path)));
      const after = await lstat(path, { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.ctimeNs !== after.ctimeNs) {
        throw new Error("Pi session changed while confirming tool result");
      }
    }
    return { last, results: assistantEntryId ? results.reverse() : last ? [last] : [] };
  } finally { await file.close(); }
}
// @relation(RF-SW-FLOOR-033, scope=range_end)
