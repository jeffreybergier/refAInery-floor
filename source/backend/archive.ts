import { Store, now } from "./storage.ts";
import { loadRun } from "./workflow.ts";
import type { GitPublisher } from "./git-publisher.ts";

/** Explicit operator action; never dispatches work or removes recovery locks.
 * Call only after the runner has stopped. The environment writer lock excludes
 * concurrent runs. A publication failure retains that lock for inspection.
 */
export async function archiveRun(store: Store, runId: string, publisher?: GitPublisher) {
  await store.acquire();
  let publicationStarted = false;
  let published = false;
  try {
    await publisher?.preflight();
    const run = await loadRun(store, runId);
    if (run.journal.incomplete) throw new Error("Incomplete journal requires explicit recovery before archiving");
    const executions = [...run.state.orchestrator.turns, ...run.state.tasks.flatMap(task => task.attempts)];
    if (run.state.status === "running" || executions.some(execution => !execution.endedAt)) {
      throw new Error("Active run cannot be archived; stop it and inspect its records first");
    }
    if (run.metadata.isArchived) return { runId, ...run.metadata };
    const metadata = { schemaVersion: 1 as const, isArchived: true,
      archivedAt: now(), journalHash: run.journal.hash };
    const path = `runs/${runId}/metadata.json`;
    publicationStarted = true;
    await store.save(path, metadata);
    await publisher?.publish([{ path, source: store.path(path) }],
      `chore(storage): archive ${runId}`);
    published = true;
    return { runId, ...metadata };
  } finally {
    if (!publicationStarted || published) await store.release();
  }
}
