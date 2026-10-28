import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { digest } from "./journal.ts";

const execute = promisify(execFile);
export interface PublishedFile { path: string; source: string }
/** Trusted controller only. Explicit files, private index, no pushes or hooks.
 * The selected environment's working files must be quiescent until this returns.
 */
export class GitPublisher {
  readonly root: string;
  readonly environment: "test" | "prod";
  constructor(root: string, environment: "test" | "prod") {
    this.root = resolve(root); this.environment = environment;
  }
  private async git(args: string[], index?: string) {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
    if (index) env.GIT_INDEX_FILE = index;
    const result = await execute("git", ["-c", `safe.directory=${this.root}`, "-c", "core.hooksPath=/dev/null",
      "-c", "commit.gpgSign=false", "-c", "user.name=Strappy", "-c", "user.email=strappy@jeffburg.com", ...args],
    { cwd: this.root, env, maxBuffer: 4 * 1024 * 1024, timeout: 60000 });
    return result.stdout.trim();
  }
  async preflight() {
    if (await this.git(["rev-parse", "--show-toplevel"]) !== await realpath(this.root)) throw new Error("Storage Git root mismatch");
    await this.git(["rev-parse", "--verify", "HEAD"]);
    if (!await this.git(["symbolic-ref", "-q", "HEAD"])) throw new Error("Storage Git needs an attached branch");
  }
  async publish(files: PublishedFile[], message: string) {
    const gitDirectory = await this.git(["rev-parse", "--absolute-git-dir"]);
    const lock = join(gitDirectory, "refainery-publisher-lock");
    await mkdir(lock); // Never reclaim an uncertain publisher's lock automatically.
    let temp: string | undefined;
    try {
      const paths: string[] = [];
      for (const file of files) {
        if (!/^(requests\/[\w-]+\.json|runs\/run-[\w-]+\/(workflow\.jsonl|metadata\.json|config\/frozen\.json|config\/extensions\/[\w-]+\.ts|sessions\/[\w-]+\.jsonl)|registry\/snapshots\/[\w.-]+\.json)$/.test(file.path)) throw new Error("Forbidden Git publication path");
        const path = `${this.environment}/${file.path}`, target = join(this.root, path);
        if (await realpath(target) !== target || digest(await readFile(target)) !== digest(await readFile(file.source))) throw new Error("Git publication source mismatch");
        paths.push(path);
      }
      if (!paths.length) throw new Error("Empty Git publication");
      if (await this.git(["diff", "--cached", "--name-only", "--", ...paths])) throw new Error("Managed storage paths have operator-staged changes");
      temp = await mkdtemp(join(tmpdir(), "refainery-git-"));
      const index = join(temp, "index");
      await this.git(["read-tree", "HEAD"], index);
      await this.git(["add", "--force", "--", ...paths], index);
      if (!await this.git(["diff", "--cached", "--name-only"], index)) return;
      await this.git(["commit", "-m", message], index);
      // Reconcile only owned paths. All unrelated staged/unstaged work is intact.
      await this.git(["reset", "-q", "HEAD", "--", ...paths]);
    } finally {
      if (temp) await rm(temp, { recursive: true, force: true });
      await rm(lock, { recursive: true });
    }
  }
}
