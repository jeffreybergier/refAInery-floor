import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";

type PiRecord = Record<string, any> & { type: string };
// @relation(RF-SW-FLOOR-068, scope=line, role=Implementation)
const recordLimit = 64 * 1024 * 1024;
// @relation(RF-SW-FLOOR-069, scope=line, role=Implementation)
const rpcTimeout = 20_000;

/** Only LF separates Pi records (U+2028 and U+2029 are valid in JSON strings). */
export class PiRpc {
  private child: ChildProcessWithoutNullStreams;
  private serial = 0;
  private pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private settled?: (event: { aborted: boolean }) => void;
  private rejectPrompt?: (error: Error) => void;
  private promptDone?: Promise<void>;
  private failure?: Error;
  private closing?: Promise<void>;
  private exited: Promise<void>;

  // @relation(RF-SW-FLOOR-068, scope=range_start, role=Implementation)
  constructor(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, workerLock?: string) {
    const command = [executable, "--mode", "rpc", ...args];
    // Inherit the lock in the worker process and its descendants. After a hard
    // stop the next coordinator must not open a transcript still being written.
    if (workerLock) command.unshift("/usr/bin/flock", "--shared", "--no-fork", workerLock);
    this.child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: "pipe" });
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    this.child.stdout.on("data", (chunk: Buffer) => {
      if (this.failure) return;
      buffer += decoder.write(chunk);
      let end;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          if (line.length > recordLimit) throw new Error();
          this.receive(JSON.parse(line));
        } catch { this.fail(new Error("Invalid Pi RPC output")); return; }
      }
      if (buffer.length > recordLimit) this.fail(new Error("Pi RPC record too large"));
    });
    // Tool/provider stderr can contain private data. Drain, never forward it.
    this.child.stderr.resume();
    this.child.on("error", () => this.fail(new Error("Could not start host Pi")));
    this.child.stdin.on("error", () => this.fail(new Error("Host Pi control pipe closed")));
    this.exited = new Promise(resolve => this.child.once("close", () => {
      this.fail(new Error("Host Pi exited")); resolve();
    }));
  }
  private fail(error: Error) {
    this.failure ??= error;
    for (const entry of this.pending.values()) entry.reject(this.failure);
    this.pending.clear();
    this.rejectPrompt?.(this.failure);
  }
  // @relation(RF-SW-FLOOR-068, scope=range_end)

  private receive(record: PiRecord) {
    // @relation(RF-SW-FLOOR-068, scope=line, role=Implementation)
    if (typeof record?.type !== "string") throw new Error("Unframed Pi output");
    // @relation(RF-SW-FLOOR-069, scope=range_start, role=Implementation)
    if (record.type === "response") {
      const pending = this.pending.get(record.id);
      if (!pending) return;
      this.pending.delete(record.id);
      if (record.success) pending.resolve(record.data);
      else pending.reject(new Error(`Pi rejected ${record.command}`));
      return;
    }
    // @relation(RF-SW-FLOOR-069, scope=range_end)
    // @relation(RF-SW-FLOOR-071, scope=range_start, role=Implementation)
    if (record.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(record.method)) {
      this.child.stdin.write(JSON.stringify({ type: "extension_ui_response", id: record.id, cancelled: true }) + "\n");
      return;
    }
    // @relation(RF-SW-FLOOR-071, scope=range_end)
    // @relation(RF-SW-FLOOR-070, scope=line, role=Implementation)
    if (record.type === "agent_settled") this.settled?.({ aborted: record.aborted === true });
  }
  // @relation(RF-SW-FLOOR-069, scope=range_start, role=Implementation)
  async command<T = any>(type: string, data: Record<string, unknown> = {}, timeout = rpcTimeout): Promise<T> {
    if (this.failure) throw this.failure;
    const id = String(++this.serial);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<T>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        timer = setTimeout(() => reject(new Error(`Pi RPC timed out: ${type}`)), timeout);
        // A single bounded caller frame; Node's stream queues writes in order.
        this.child.stdin.write(JSON.stringify({ ...data, id, type }) + "\n");
      });
    } finally { clearTimeout(timer); this.pending.delete(id); }
  }
  // @relation(RF-SW-FLOOR-069, scope=range_end)

  // @relation(RF-SW-FLOOR-070, scope=range_start, role=Implementation)
  async prompt(message: string) {
    if (this.settled) throw new Error("Concurrent prompts on one Pi worker");
    const result = new Promise<{ aborted: boolean }>((resolve, reject) => {
      this.settled = resolve; this.rejectPrompt = reject;
    });
    // The child may exit before the prompt acknowledgment arrives.
    this.promptDone = result.then(() => {}, () => {});
    try {
      if ((await this.command("prompt", { message })).disposition !== "started") throw new Error("Pi did not start the prompt");
      return await result;
    } finally { this.settled = undefined; this.rejectPrompt = undefined; this.promptDone = undefined; }
  }
  // @relation(RF-SW-FLOOR-070, scope=range_end)

  // @relation(RF-SW-FLOOR-072, scope=range_start, role=Implementation)
  private signalGroup(signal: NodeJS.Signals) {
    const pid = this.child.pid;
    if (!pid) return; // The group can outlive its leader while tool descendants hold pipes open.
    try { process.kill(-pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
  async abort() {
    const promptDone = this.promptDone;
    try {
      await this.command("clear_queue", {}, 1_000);
      await this.command("abort", {}, 3_000);
      // An ack is not settlement. A stuck tool can keep the worker alive.
      if (promptDone && await Promise.race([promptDone.then(() => false), delay(1_000, true, { ref: false })])) {
        await this.close(true);
      }
    } catch { await this.close(true); }
  }
  close(force = false): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      this.child.stdin.end();
      if (force) this.signalGroup("SIGTERM");
      const term = setTimeout(() => this.signalGroup("SIGTERM"), 2_000);
      const kill = setTimeout(() => this.signalGroup("SIGKILL"), 5_000);
      try { await this.exited; } finally { clearTimeout(term); clearTimeout(kill); }
    })();
    return this.closing;
  }
  // @relation(RF-SW-FLOOR-072, scope=range_end)
}
