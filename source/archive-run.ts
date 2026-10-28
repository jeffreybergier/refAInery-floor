import { parseArgs } from "node:util";
import { archiveRun } from "./backend/archive.ts";
import { Store } from "./backend/storage.ts";
import { GitPublisher } from "./backend/git-publisher.ts";
import { environment, storageRoot } from "./environment.ts";

try {
  const { values } = parseArgs({ options: { "run-id": { type: "string" } } });
  if (!values["run-id"]) throw new Error("Archive requires --run-id");
  const mode = environment();
  const gitRoot = process.env.REFAINERY_GIT_ROOT;
  if (mode === "prod" && !gitRoot) throw new Error("Production archive requires the storage Git publisher mount");
  const result = await archiveRun(new Store(storageRoot), values["run-id"],
    mode === "prod" ? new GitPublisher(gitRoot!, mode) : undefined);
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Archive failed");
  process.exitCode = 1;
}
