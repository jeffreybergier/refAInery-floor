import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { PiExtension } from "./pi-api.ts";
import { Type } from "typebox";
import { workerRequest } from "../backend/pi-worker-protocol.ts";
import { ToolOnlyRounds, toolOnlyRoundInterval } from "../backend/tool-only-rounds.ts";
import type { AgentConfiguration, AgentDefinition } from "../backend/agent-config.ts";
import type { createSkillsExtension } from "./skills.ts";
import type { createWorkflowExtension } from "./workflow.ts";
import { managedEntryType, type ManagedSession } from "../pi-session-marker.ts";

export interface HostWorkerOptions {
  socket: string;
  agent: AgentDefinition;
  workflowPath: string;
  skillsPath: string;
  skills: AgentConfiguration["skills"];
  guidance: AgentConfiguration["guidance"];
  tools: Record<string, { executable: string; description: string }>;
  home: string;
  provenance: ManagedSession;
}
interface HostNotice { customType: string; content: string; display: true; details?: unknown }

/** Direct, operator-mapped host executables, without a shell or separate daemon. */
async function execTool(executable: string, args: string[], cwd: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (Buffer.byteLength(JSON.stringify(args)) > 128 * 1024 || args.some(arg => arg.includes("\0"))) throw new Error("Invalid host tool arguments");
  const child = spawn(executable, args, { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const cap = 64 * 1024;
  let truncated = false;
  const collect = (stream: NodeJS.ReadableStream) => {
    let size = 0;
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => {
      if (chunk.length > cap - size) truncated = true;
      const keep = chunk.subarray(0, cap - size);
      size += keep.length; chunks.push(keep);
    });
    return () => Buffer.concat(chunks).toString("utf8");
  };
  const stdout = collect(child.stdout), stderr = collect(child.stderr);
  let stopped = false;
  const stop = () => {
    stopped = true;
    if (!child.pid) return;
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL"); }
  };
  const timer = setTimeout(stop, 120_000);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", () => reject(new Error("Could not launch the approved host executable")));
      child.once("close", resolve);
    });
    if (stopped) throw new Error("Host tool cancelled or timed out");
    return { exitCode: code ?? -1, stdout: stdout(), stderr: stderr(), truncated };
  } finally { clearTimeout(timer); signal?.removeEventListener("abort", stop); }
}

export default async function hostPi(pi: PiExtension) {
  const path = process.env.REFAINERY_WORKER_FILE;
  if (!path) return; // A normal interactive resume never reconnects workflow tools.
  const options: HostWorkerOptions = JSON.parse(await readFile(path, "utf8"));
  const { agent, guidance, socket } = options;
  const workflow: { createWorkflowExtension: typeof createWorkflowExtension } = await import(pathToFileURL(options.workflowPath).href);
  const skills: { createSkillsExtension: typeof createSkillsExtension } = await import(pathToFileURL(options.skillsPath).href);
  let terminal = false, failed = false, running = false;
  const rounds = new ToolOnlyRounds();
  const loopNotice = () => {
    rounds.prompted();
    return { customType: "refainery-tool-loop-check", content: guidance.toolOnlyLoopPrompt, display: true as const,
      details: { source: "harness-event", rounds: toolOnlyRoundInterval } };
  };
  workflow.createWorkflowExtension(Type, agent.availableTools, async (callId, name, args) => {
    const result = await workerRequest(socket, { type: "tool", callId, name, args });
    if (name === "spawn_agent" || name === "update_goal") terminal = true;
    return result;
  }, agent.allowedAgents, guidance.toolDescriptions)(pi);
  skills.createSkillsExtension(Type, options.skills, agent.allowedSkills, guidance.toolDescriptions)(pi);
  for (const [name, tool] of Object.entries(options.tools)) {
    pi.registerTool({ name, label: name, description: tool.description, executionMode: "sequential",
      parameters: Type.Object({ args: Type.Array(Type.String()) }, { additionalProperties: false }),
      async execute(_id, { args }, signal) {
        const details = await execTool(tool.executable, args, options.home, signal);
        return { content: [{ type: "text", text: JSON.stringify(details) }], details };
      },
    });
  }
  let marked = false;
  pi.on("session_start", async (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    pi.setActiveTools(agent.availableTools);
    if (!marked && sessionId === options.provenance.sessionId) {
      pi.appendEntry(managedEntryType, options.provenance);
      marked = true;
    }
    await workerRequest(socket, { type: "ready", sessionId, activeTools: pi.getActiveTools() });
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    terminal = false;
    running = false;
    try {
      const notice = await workerRequest<HostNotice | null>(socket, { type: "phase" });
      running = true;
      if (notice && rounds.due) {
        const loop = loopNotice();
        notice.content += `\n\n${loop.content}`;
        notice.details = { lifecycle: notice.details, loop: loop.details };
      }
      return { message: notice ?? (rounds.due ? loopNotice() : undefined) };
    } catch { failed = true; ctx.abort(); }
  });
  pi.on("before_provider_request", (_event, ctx) => {
    if (!running || failed || terminal) {
      // Abort the native request, rather than throw from an advisory payload hook.
      ctx.abort();
    }
  });
  pi.on("tool_call", (event, ctx) => {
    if (!running || failed || terminal) return { block: true, reason: "refAInery worker is not active" };
    const entry = [...ctx.sessionManager.getBranch()].reverse().find(e => e.type === "message" && e.message?.role === "assistant");
    const message = entry?.message;
    if (message?.role === "assistant") {
      const calls = message.content.filter(c => c.type === "toolCall");
      if (calls.length !== 1 && calls.some(c => c.name === "update_goal" || c.name === "spawn_agent")) {
        return { block: true, reason: guidance.terminalCallRequired };
      }
    }
    if (event.toolName === "bash") (event.input as { timeout?: number }).timeout ??= 30;
  });
  pi.on("session_before_compact", () => terminal || failed ? { cancel: true } : undefined);
  pi.on("cache_warming_decision", () => ({ action: "stop" }));
  pi.on("turn_end", async (event, ctx) => {
    if (event.message.role === "assistant") rounds.observe(event.message);
    try { await workerRequest(socket, { type: "checkpoint" }); }
    catch { failed = true; ctx.abort(); return; }
    if (rounds.due && !terminal && !failed && !ctx.signal?.aborted) {
      pi.sendMessage(loopNotice(), { deliverAs: "steer" });
    }
  });
}
