import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname } from "node:path";
import { syncDirectory } from "./storage.ts";
import type { PersistedMessage } from "./agent-workflow.ts";
import { managedEntryType, type ManagedSession } from "../pi-session-marker.ts";

export async function readPersistedMessage(path: string, sessionId: string, cwd: string, durable: boolean) {
  return (await readPersistedTurn(path, sessionId, cwd, durable)).last;
}

/** Read either the last message or all results of the identified handoff turn.
 * The coordinator advances only after the file and directory are synced. */
// @relation(RF-SW-FLOOR-033, scope=range_start, role=Implementation)
export async function readPersistedTurn(path: string, sessionId: string, cwd: string, durable: boolean, assistantEntryId?: string,
  recovery?: ManagedSession, recoverFinish = false, delivery?: readonly string[], replyOperationId?: string, finishCall?: string) {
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
    function* entriesBackwards() {
      for (let end = content.length - 1; end > first;) {
        const start = content.lastIndexOf("\n", end - 1);
        yield JSON.parse(content.slice(start + 1, end));
        end = start;
      }
    }
    let deliveryRecorded = false, replyRecorded = false;
    let entries = entriesBackwards();
    if (recovery) {
      // On reconnect verify the whole transcript and follow the active branch,
      // not tool results from a branch that an operator abandoned.
      const all = [...entries].reverse();
      const byId = new Map<string, (typeof all)[number]>();
      for (const entry of all) {
        if (typeof entry?.id !== "string" || byId.has(entry.id) ||
            (entry.parentId !== null && !byId.has(entry.parentId))) throw new Error("Invalid Pi session branch");
        byId.set(entry.id, entry);
      }
      const branch = [];
      for (let entry = all.at(-1); entry; entry = byId.get(entry.parentId)) branch.push(entry);
      if (!branch.some(entry => entry.type === "custom" && entry.customType === managedEntryType &&
          Object.entries(recovery).every(([key, value]) => entry.data?.[key] === value))) {
        throw new Error("Missing managed Pi session binding");
      }
      deliveryRecorded = delivery !== undefined && branch.some(entry => {
        const custom = entry.type === "custom_message" ? entry : entry.type === "message" ? entry.message : undefined;
        if (custom?.customType !== "refainery-child-result") return false;
        const details = custom.details?.lifecycle ?? custom.details;
        const result = details?.result;
        const reports = Array.isArray(result?.children) ? result.children : [result];
        return details?.source === "harness-event" && details.event === "agent_returned" && reports.length === delivery.length &&
          reports.every((report: { agentInstanceId?: string } | undefined, i: number) => report?.agentInstanceId === delivery[i]);
      });
      replyRecorded = replyOperationId !== undefined && branch.some(entry => {
        const custom = entry.type === 'custom_message' ? entry : entry.type === 'message' ? entry.message : undefined;
        const details = custom?.details?.lifecycle ?? custom?.details;
        return custom?.customType === 'refainery-lifecycle' && details?.source === 'harness-event' &&
          details.event === 'reply' && details.replyOperationId === replyOperationId;
      });
      entries = (function* () { yield* branch; })();
    }
    for (const entry of entries) {
      if (entry?.type !== "message") continue;
      const message: PersistedMessage = entry.message;
      last ??= message;
      if (finishCall) {
        // Status and answer are distinct Pi messages. Never pair a final answer
        // with an earlier goal, a different call or an abandoned branch.
        if (message === last && message.role === 'assistant' && message.stopReason === 'stop') results.push(message);
        if (message.role === 'toolResult' && message.toolName === 'update_goal' && !message.isError) {
          if (message.toolCallId !== finishCall) throw new Error('Unexpected goal receipt');
          results.push(message);
          found = true;
          break;
        }
        // Pi persists the empty RPC trigger for a harness recovery prompt.
        if (message.role === 'user' && !(Array.isArray(message.content) && message.content.every(
          block => block.type === 'text' && block.text === ''))) break;
        continue;
      }
      if (!assistantEntryId) {
        // An unexpected abort can follow a persisted update_goal tool result.
        // Only accept the immediately preceding message; settle still checks the exact receipt.
        if (recoverFinish && message === last && message.role === "assistant" && message.stopReason === "aborted") continue;
        if (recoverFinish && message.role === "toolResult") results.push(message);
        break;
      }
      if (message.role === "assistant" && entry.id === assistantEntryId && message.stopReason === "toolUse") {
        found = true; break;
      }
      if (message.role === "toolResult") results.push(message);
      // On a controlled yield Pi may persist an aborted continuation after the tool round.
      else if (message !== last || message.role !== "assistant" || message.stopReason !== "aborted") break;
    }
    if (finishCall && !found) throw new Error('Unverified goal status');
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
    return { last, results: assistantEntryId || recoverFinish || finishCall ? results.reverse() : last ? [last] : [],
      ...(delivery === undefined ? {} : { deliveryRecorded }), ...(replyOperationId === undefined ? {} : { replyRecorded }) };
  } finally { await file.close(); }
}
// @relation(RF-SW-FLOOR-033, scope=range_end)
