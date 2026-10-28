import { lstat } from "node:fs/promises";
import { Store, safeRead } from "./storage.ts";

export interface RunMetadata {
  schemaVersion: 1;
  isArchived: boolean;
  archivedAt?: string;
  journalHash?: string;
}

/** An absent archive marker means false, including for historical runs.
 * Archive markers are immutable and bound to the inspected journal boundary.
 */
export async function readRunMetadata(store: Store, prefix: string): Promise<RunMetadata> {
  const path = `${prefix}/metadata.json`;
  try {
    if (!(await lstat(store.path(path))).isFile()) throw new Error("Invalid run metadata file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { schemaVersion: 1, isArchived: false };
    throw error;
  }
  const value = JSON.parse(await safeRead(store.root, path));
  if (!value || Object.keys(value).sort().join() !== "archivedAt,isArchived,journalHash,schemaVersion" ||
      value.schemaVersion !== 1 || value.isArchived !== true ||
      typeof value.archivedAt !== "string" || !Number.isFinite(Date.parse(value.archivedAt)) ||
      typeof value.journalHash !== "string" || !/^[a-f0-9]{64}$/.test(value.journalHash)) {
    throw new Error("Invalid run metadata");
  }
  return value;
}
