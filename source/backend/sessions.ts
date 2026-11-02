import { open, realpath } from "node:fs/promises";
import { dirname, relative } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { Store, syncDirectory } from "./storage.ts";
import { digest } from "./journal.ts";

export interface SessionPublication {
  path: string; sessionId: string; bytes: number; sha256: string;
  leafId: string | null; entries: number;
}
export const sessionPath = (path: string) => /^sessions\/[a-zA-Z0-9_-]+\.jsonl$/.test(path);
export function validatePublication(value: unknown): asserts value is SessionPublication {
  const p = value as SessionPublication;
  if (!p || Object.keys(p).sort().join() !== "bytes,entries,leafId,path,sessionId,sha256" ||
      typeof p.path !== "string" || !sessionPath(p.path) || typeof p.sessionId !== "string" || !p.sessionId ||
      !Number.isSafeInteger(p.bytes) || p.bytes < 1 || !Number.isSafeInteger(p.entries) || p.entries < 0 ||
      !/^[a-f0-9]{64}$/.test(p.sha256) || (p.leafId !== null && typeof p.leafId !== "string")) {
    throw new Error("Invalid session publication");
  }
}

/** Parse full native history, not the compacted model context or an export branch. */
export function parseSession(content: string, expected: SessionPublication) {
  if (!content.endsWith("\n")) throw new Error("Incomplete published session");
  const records = content.slice(0, -1).split("\n").map(line => JSON.parse(line));
  const [header, ...entries] = records;
  if (header?.type !== "session" || header.version !== 3 || header.id !== expected.sessionId ||
      entries.length !== expected.entries) throw new Error("Invalid Pi session header");
  const ids = new Set<string>();
  for (const entry of entries) validateSessionEntry(entry, ids);
  if (expected.leafId !== null && !ids.has(expected.leafId)) throw new Error("Invalid active session leaf");
  return { header, entries };
}

/** Shared by full readers and the incremental index; previous IDs are validated
 * source history, not model context. Adds the entry ID only after validation. */
export function validateSessionEntry(entry: any, ids: Set<string>) {
  if (!entry || entry.type === "session" || typeof entry.type !== "string" || typeof entry.id !== "string" ||
      !entry.id || ids.has(entry.id) || (entry.parentId !== null && !ids.has(entry.parentId)) ||
      typeof entry.timestamp !== "string" || !Number.isFinite(Date.parse(entry.timestamp)) ||
      (entry.type === "message" && (!entry.message || typeof entry.message.role !== "string" ||
        (entry.message.role === "assistant" && entry.message.stopReason === "pending")))) {
    throw new Error("Invalid Pi session tree");
  }
  ids.add(entry.id);
}

/** Called only from awaited runner/agent boundaries, never public message_end. */
export async function captureSession(store: Store, prefix: string, session: AgentSession): Promise<SessionPublication | null> {
  if (!session.sessionFile) throw new Error("Persistent Pi session required");
  const path = relative(store.path(prefix), session.sessionFile);
  if (!sessionPath(path)) throw new Error("Invalid session path");
  let handle;
  try { handle = await open(session.sessionFile, "r"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !session.sessionManager.getEntries().some(e => e.type === "message" && ["user", "assistant"].includes(e.message.role))) return null;
    throw error;
  }
  try {
    await handle.sync();
    const bytes = await handle.readFile();
    const publication = { path, sessionId: session.sessionId, bytes: bytes.length, sha256: digest(bytes),
      leafId: session.sessionManager.getLeafId(), entries: session.sessionManager.getEntries().length };
    validatePublication(publication);
    parseSession(bytes.toString("utf8"), publication);
    await syncDirectory(dirname(session.sessionFile));
    await syncDirectory(store.path(prefix));
    return publication;
  } finally { await handle.close(); }
}

/** Read exactly the durable prefix. Unpublished native appends are invisible. */
export async function readSessionBytes(store: Store, prefix: string, publication: SessionPublication) {
  validatePublication(publication);
  const directory = await realpath(store.path(prefix, "sessions"));
  const file = await realpath(store.path(prefix, publication.path));
  if (file !== store.path(prefix, publication.path) || directory !== store.path(prefix, "sessions")) throw new Error("Invalid session location");
  const handle = await open(file, "r");
  try {
    if ((await handle.stat()).size < publication.bytes) throw new Error("Truncated published session");
    const content = Buffer.alloc(publication.bytes);
    let offset = 0;
    while (offset < content.length) {
      const { bytesRead } = await handle.read(content, offset, content.length - offset, offset);
      if (!bytesRead) throw new Error("Truncated published session");
      offset += bytesRead;
    }
    if (digest(content) !== publication.sha256) throw new Error("Changed published session");
    return content;
  } finally { await handle.close(); }
}

export async function readSession(store: Store, prefix: string, publication: SessionPublication) {
  const content = await readSessionBytes(store, prefix, publication);
  return { ...parseSession(content.toString("utf8"), publication), content };
}
