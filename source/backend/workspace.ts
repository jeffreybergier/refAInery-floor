import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

/** Allocate once per request. Existing directories fail rather than being reused.
 * Pi and all native tools use this exact path in the shared app container.
 */
export async function createWorkspace(workspace: string) {
  await mkdir(dirname(workspace), { recursive: true });
  await mkdir(workspace);
}
