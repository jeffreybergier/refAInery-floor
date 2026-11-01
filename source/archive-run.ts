import { parseArgs } from "node:util";
import { archiveRun } from "./backend/archive.ts";
import { Store } from "./backend/storage.ts";
import { GitPublisher } from "./backend/git-publisher.ts";
import { environment, storageRoot, storageRepositoryRoot } from "./environment.ts";

try {
  const { values } = parseArgs({ options: { "run-id": { type: "string" } } });
  if (!values["run-id"]) throw new Error("Archive requires --run-id");
  const mode = environment();
  if (mode !== "prod") throw new Error("Test mode is viewer-only; archive requires prod mode");
  const result = await archiveRun(new Store(storageRoot), values["run-id"],
    new GitPublisher(storageRepositoryRoot));
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Archive failed");
  process.exitCode = 1;
}
