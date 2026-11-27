import { fork, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { chmod, rm } from "node:fs/promises";
import { once } from "node:events";

export const activationSocket = "/tmp/refainery-submission.sock";
/** Ceiling for a child to report durable acceptance. Preflight may legitimately
 * spend minutes in a catalog fetch and a storage Git lock wait, so this is
 * generous - but it is finite. A child wedged before acceptance (for example on
 * stalled storage I/O) must not hold the submission request open, and must not
 * keep reporting the service busy, until the server is restarted.
 */
export const intakeDeadlineMs = 180000;
/** SIGTERM is the runner's graceful cancellation path; escalate only for a child
 * that ignores it. */
const intakeKillGraceMs = 10000;
export interface Acceptance { requestId: string; runId: string }
export interface WebDispatch {
  enabled(): boolean;
  busy(): boolean;
  submit(prompt: string, rootAgent?: string): Promise<Acceptance>;
}
export class SubmissionError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** One explicit submission at a time. The runner still owns the durable writer
 * lock, recovery checks, checkpoints and Git publication (including CLI races).
 * Credentials stay in memory and are inherited only by the execution child.
 * Waiting for acceptance is bounded, so a wedged child releases the endpoint
 * instead of occupying it until the next restart.
 */
export class RequestDispatcher implements WebDispatch {
  private credentials?: Record<string, string>;
  private child?: ChildProcess;
  private stopping = false;
  private mode: "test" | "prod";
  private runner: URL;
  private intakeTimeoutMs: number;
  private provider: "openrouter" | "gufo";
  constructor(mode: "test" | "prod", runner = new URL("../run-once.ts", import.meta.url),
    intakeTimeoutMs = intakeDeadlineMs, provider: "openrouter" | "gufo" = "openrouter") {
    this.mode = mode;
    this.provider = provider;
    this.runner = runner;
    this.intakeTimeoutMs = intakeTimeoutMs;
  }
  enabled() { return !this.stopping && this.mode === "prod" && !!this.credentials; }
  busy() { return !!this.child; }
  enable(credentials: Record<string, string>) {
    if (this.mode !== "prod" || this.stopping || this.busy() ||
        !(this.provider === "gufo" ? ["GITHUB_TOKEN"] : ["OPENROUTER_API_KEY", "GITHUB_TOKEN"]).every(key =>
          typeof credentials[key] === "string" && credentials[key].trim())) {
      throw new Error("Cannot enable submission");
    }
    this.credentials = { OPENROUTER_API_KEY: this.provider === "gufo" ? "" : credentials.OPENROUTER_API_KEY,
      GITHUB_TOKEN: credentials.GITHUB_TOKEN };
  }
  async submit(prompt: string, rootAgent?: string): Promise<Acceptance> {
    if (!this.enabled()) throw new SubmissionError(503, "Submission is disabled. Start with serve --enable-submit.");
    if (this.busy()) throw new SubmissionError(409, "A request is already starting or running. Reload to see its saved progress.");
    const child = fork(this.runner, ["--prompt-stdin",
      ...(rootAgent === undefined ? [] : ["--root-agent", rootAgent])], {
      stdio: ["pipe", "inherit", "inherit", "ipc"],
      env: { ...process.env, OPENROUTER_API_KEY: "", GITHUB_TOKEN: "", GH_TOKEN: "", ...this.credentials },
    });
    this.child = child;
    return new Promise((resolve, reject) => {
      let accepted = false;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const stopWaiting = () => { if (deadline !== undefined) { clearTimeout(deadline); deadline = undefined; } };
      const failed = () => reject(new SubmissionError(409,
        "The request could not start. Reload to check saved records; an active run, recovery lock, or preflight failure may need attention. Nothing will be retried automatically."));
      deadline = setTimeout(() => {
        deadline = undefined;
        if (accepted) return;
        child.kill("SIGTERM");
        const escalating = setTimeout(() => child.kill("SIGKILL"), intakeKillGraceMs);
        escalating.unref();
        child.once("exit", () => clearTimeout(escalating));
        reject(new SubmissionError(504,
          "The request did not report acceptance before the startup deadline, so its startup was cancelled. Reload to inspect saved records before retrying; a partially started run is never replayed automatically."));
      }, this.intakeTimeoutMs);
      deadline.unref();
      child.once("error", () => { this.child = undefined; stopWaiting(); failed(); });
      child.once("exit", () => { this.child = undefined; stopWaiting(); if (!accepted) failed(); });
      child.on("message", (message: unknown) => {
        const data = message as Acceptance & { type?: string };
        if (data?.type === "accepted" && typeof data.requestId === "string" && typeof data.runId === "string") {
          accepted = true;
          stopWaiting();
          resolve({ requestId: data.requestId, runId: data.runId });
        }
      });
      child.stdin!.on("error", () => { /* Exit/error reports failed intake. */ });
      child.stdin!.end(prompt);
    });
  }
  async stop() {
    this.stopping = true;
    this.credentials = undefined;
    const child = this.child;
    if (child) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  }
}

/** Local activation channel, never an HTTP route or a credential file. Only the
 * explicit host launcher sends secrets here via Compose exec stdin. Trusted
 * container agents are not isolated from this channel or process memory.
 */
export async function listenForActivation(dispatcher: RequestDispatcher, path = activationSocket) {
  await rm(path, { force: true });
  const server = createServer(socket => {
    let text = "";
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", chunk => {
      text += chunk;
      if (text.length > 32768) { socket.destroy(); return; }
      if (!text.includes("\n")) return;
      try {
        dispatcher.enable(JSON.parse(text));
        socket.end("enabled\n");
      } catch { socket.end("rejected\n"); }
      text = "";
    });
  });
  server.listen(path);
  await once(server, "listening");
  await chmod(path, 0o600);
  return server;
}
