import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { PiExtension } from "./pi-api.ts";
import { Type } from "typebox";
import { workerRequest } from "../backend/pi-worker-protocol.ts";
import { ToolOnlyRounds, toolOnlyRoundInterval } from "../backend/tool-only-rounds.ts";
import type { AgentConfiguration, AgentDefinition } from "../backend/agent-config.ts";
import type { createWorkflowExtension } from "./workflow.ts";
import { managedEntryType, type ManagedSession } from "../pi-session-marker.ts";

export interface HostWorkerOptions {
  socket: string;
  agent: AgentDefinition;
  workflowPath: string;
  guidance: AgentConfiguration["guidance"];
  provenance: ManagedSession;
}
interface HostNotice { customType: string; content: string; display: true; details?: unknown }

export default async function hostPi(pi: PiExtension) {
  const path = process.env.REFAINERY_WORKER_FILE;
  if (!path) return; // A normal interactive resume never reconnects workflow tools.
  const options: HostWorkerOptions = JSON.parse(await readFile(path, "utf8"));
  const { agent, guidance, socket } = options;
  const workflow: { createWorkflowExtension: typeof createWorkflowExtension } = await import(pathToFileURL(options.workflowPath).href);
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
