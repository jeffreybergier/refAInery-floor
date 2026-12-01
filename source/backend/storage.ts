import { open, readFile, realpath } from "node:fs/promises";
import { resolve, relative, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";

export const now = () => new Date().toISOString();
export const identity = (prefix: string) => `${prefix}-${randomUUID()}`;
export const requestIdentity = () => `request-${randomUUID().slice(0, 13)}`;
export const localIdentity = (prefix: string, n: number) => `${prefix}-${String(n).padStart(3, "0")}`;
// @relation(RF-SW-FLOOR-050, scope=range_start, role=Implementation)
export function requireText(value: unknown, max = 65536): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error("Invalid text");
  return value;
}
// @relation(RF-SW-FLOOR-050, scope=range_end)
export async function syncDirectory(path: string) {
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Configuration references must stay inside their selected root. */
export async function safeRead(root: string, path: string): Promise<string> {
  const base = await realpath(root);
  const target = await realpath(resolve(base, path));
  const child = relative(base, target);
  if (!child || child.startsWith("..") || isAbsolute(child)) throw new Error("Invalid document location");
  return readFile(target, "utf8");
}
