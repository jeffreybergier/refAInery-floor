import { spawn, type ChildProcess } from "node:child_process";
import type { InstalledPi } from "./host-models.ts";
import { SubmissionError } from "./web-dispatch.ts";

export type FollowupTarget = { file: string; cwd: string };

/** One-shot Pi runs. Transcript output belongs to Pi, not the HTTP connection. */
export class SessionFollowups {
  private running = new Map<string, { id: number; child?: ChildProcess; done?: Promise<void> }>();
  private settled = new Map<string, { id: number; failed: boolean }>();
  private sequence = 0;
  private closed = false;

  private changed: () => void;
  constructor(changed: () => void) { this.changed = changed; }

  status(key: string) {
    return this.running.has(key) ? "running" : this.settled.get(key)?.failed ? "failed" : "idle";
  }

  revision(key: string) {
    const id = this.running.get(key)?.id ?? this.settled.get(key)?.id ?? 0;
    return `${id}:${this.status(key)}`;
  }

  async send(key: string, prompt: string, pi: InstalledPi, resolve: () => Promise<FollowupTarget>) {
    if (this.closed) throw new SubmissionError(503, "Follow-ups are unavailable.");
    // @relation(RF-SW-FLOOR-020, scope=line, role=Implementation)
    if (this.running.has(key)) throw new SubmissionError(409, "Pi is already responding in this session.");
    // @relation(RF-SW-FLOOR-047, scope=range_start, role=Implementation)
    if (this.running.size >= 4) throw new SubmissionError(503, "Too many follow-ups are running. Try again later.");
    const run: { id: number; child?: ChildProcess; done?: Promise<void> } = { id: ++this.sequence };
    this.running.set(key, run);
    // @relation(RF-SW-FLOOR-047, scope=range_end)
    try {
      const { file, cwd } = await resolve();
      if (this.closed) throw new SubmissionError(503, "Follow-ups are unavailable.");
      // @relation(RF-SW-FLOOR-020, scope=range_start, role=Implementation)
      const child = run.child = spawn(pi.executable, ["--print", "--session", file],
        { cwd, env: pi.env, shell: false, stdio: ["pipe", "ignore", "ignore"] });
      // @relation(RF-SW-FLOOR-020, scope=range_end)
      child.stdin!.on("error", () => {}); // Pi may stop before consuming stdin.
      const timeout = setTimeout(() => this.terminate(child), 15 * 60_000).unref();
      run.done = new Promise<void>(done => child.once("close", code => {
        clearTimeout(timeout);
        // @relation(RF-SW-FLOOR-047, scope=line, role=Implementation)
        this.running.delete(key);
        this.settled.delete(key);
        this.settled.set(key, { id: run.id, failed: code !== 0 });
        if (this.settled.size > 256) this.settled.delete(this.settled.keys().next().value!);
        this.changed();
        done();
      }));
      await new Promise<void>((accept, reject) => {
        child.once("spawn", accept);
        child.once("error", reject);
      });
      // @relation(RF-SW-FLOOR-020, scope=line, role=Implementation)
      child.stdin!.end(prompt);
      this.changed();
    } catch (error) {
      if (!run.child) {
        // @relation(RF-SW-FLOOR-047, scope=line, role=Implementation)
        this.running.delete(key);
        this.changed();
      }
      if (!run.child || error instanceof SubmissionError) throw error;
      throw new SubmissionError(503, "Pi could not start this follow-up.");
    }
  }

  private terminate(child: ChildProcess) {
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    child.once("close", () => clearTimeout(force));
  }

  async close() {
    if (!this.closed) {
      this.closed = true;
      for (const { child } of this.running.values()) if (child) this.terminate(child);
    }
    await Promise.all([...this.running.values()].map(run => run.done));
  }
}
