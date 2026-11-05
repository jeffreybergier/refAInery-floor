import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { digest } from "./journal.ts";

const execute = promisify(execFile);
export interface PublishedFile { path: string; source: string }
/** Trusted controller only. Explicit files, private index, no pushes or hooks.
 * The managed working files must be quiescent until this returns.
 * All publishers share a repository lock, including registry refreshes in other
 * processes. Wait for normal contention, but never reclaim an uncertain lock.
 */
export class GitPublisher {
  readonly root: string;
  readonly lockWaitMs: number;
  constructor(root: string, lockWaitMs = 60000) {
    this.root = resolve(root);
    if (!Number.isFinite(lockWaitMs) || lockWaitMs < 0) throw new Error("Invalid Git lock wait");
    this.lockWaitMs = lockWaitMs;
  }
  private async acquire(lock: string) {
    const deadline = performance.now() + this.lockWaitMs;
    for (;;) {
      try { await mkdir(lock); return; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error("Git publisher lock is busy; inspect it before retrying");
        await delay(Math.min(100, remaining));
      }
    }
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
  private static pending = new Map<string, Promise<void>>();
  publish(files: PublishedFile[], message: string): Promise<void> {
    // Serialize in-process callers before acquiring the cross-process lock.
    // Registry and concurrent requests must not spin or exhaust the lock wait.
    const previous = GitPublisher.pending.get(this.root) ?? Promise.resolve();
    const operation = previous.then(() => this.publishLocked(files, message));
    const settled = operation.catch(() => {});
    GitPublisher.pending.set(this.root, settled);
    void settled.then(() => { if (GitPublisher.pending.get(this.root) === settled) GitPublisher.pending.delete(this.root); });
    return operation;
  }
  private async publishLocked(files: PublishedFile[], message: string) {
    const gitDirectory = await this.git(["rev-parse", "--absolute-git-dir"]);
    const lock = join(gitDirectory, "refainery-publisher-lock");
    await this.acquire(lock); // Failure must not remove another publisher's lock.
    let temp: string | undefined;
    try {
      const paths: string[] = [];
      for (const file of files) {
        if (!/^(requests\/[\w-]+\.json|runs\/run-[\w-]+\/(workflow\.jsonl|metadata\.json|config\/frozen\.json|config\/extensions\/[\w-]+\.ts|sessions\/[\w-]+\.jsonl)|registry\/(?:providers\/[\w-]+\/)?snapshots\/[\w.-]+\.json|queue\/workflow\.jsonl)$/.test(file.path)) throw new Error("Forbidden Git publication path");
        const path = file.path, target = join(this.root, path);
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
