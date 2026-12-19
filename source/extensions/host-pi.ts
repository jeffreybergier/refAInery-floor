import { readFile } from "node:fs/promises";
import type { PiExtension } from "./pi-api.ts";
import { Type } from "typebox";
import { workerRequest } from "../backend/pi-worker-protocol.ts";
import { ToolOnlyRounds, toolOnlyRoundInterval } from "../backend/tool-only-rounds.ts";
import type { AgentConfiguration, AgentDefinition } from "../backend/agent-config.ts";
import { createWorkflowExtension } from "./workflow.ts";
import { managedEntryType, type ManagedSession } from "../pi-session-marker.ts";

export interface HostWorkerOptions {
  socket: string;
  agent: AgentDefinition;
  guidance: AgentConfiguration["guidance"];
  provenance: ManagedSession;
  resumed?: boolean;
}
interface HostNotice { customType: string; content: string; display: true; details?: unknown }
// @relation(RF-SW-FLOOR-178, scope=line, role=Implementation)
type BudgetNotice = { sequence: string; text: string };

export default async function hostPi(pi: PiExtension) {
  const path = process.env.REFAINERY_WORKER_FILE;
  if (!path) return; // A normal interactive resume never reconnects workflow tools.
  const options: HostWorkerOptions = JSON.parse(await readFile(path, "utf8"));
  const { agent, guidance, socket } = options;
  let terminal = false, failed = false, running = false;
  const rounds = new ToolOnlyRounds();
  // @relation(RF-SW-FLOOR-051, scope=range_start, role=Implementation)
  const loopNotice = () => {
    rounds.prompted();
    return { customType: "refainery-tool-loop-check", content: guidance.toolOnlyLoopPrompt, display: true as const,
      details: { source: "harness-event", rounds: toolOnlyRoundInterval } };
  };
  // @relation(RF-SW-FLOOR-051, scope=range_end)
  createWorkflowExtension(Type, agent.availableTools, async (callId, name, args) => {
    const result = await workerRequest(socket, { type: "tool", callId, name, args });
    // @relation(RF-SW-FLOOR-017, scope=line, role=Implementation)
    if (name === "update_goal") terminal = true;
    return result;
  }, agent.allowedAgents, guidance.toolDescriptions)(pi);
  let marked = options.resumed === true, first = !marked;
  let budgetContext: BudgetNotice | null = null;
  pi.on("session_start", async (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    // @relation(RF-SW-FLOOR-014, scope=line, role=Implementation)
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
    budgetContext = null;
    try {
      let notice = await workerRequest<HostNotice | null>(socket, { type: "phase" });
      running = true;
      // @relation(RF-SW-FLOOR-013, scope=range_start, role=Implementation)
      if (first && agent.availableTools.includes("spawn_agent")) {
        const hint = "To delegate independent assignments concurrently, call spawn_agent once per assignment in the same tool round. " +
          "Each spawn returns immediately with a staged receipt; it never blocks your session. " +
          "Your session waits after the round and is resumed with an agent_returned event as soon as a child reports. " +
          "Reports that arrive while you are away are coalesced into one wake-up, in spawn order. " +
          "Children start in the same directory; avoid conflicting writes. " +
          "Call list_agents for a read-only roster of your own direct children and their status. " +
          "To wait for outstanding reports without delegating again, end your turn without submitting. " +
          "Call update_goal on its own.";
        if (notice) notice.content += `\n\n${hint}`;
        else notice = { customType: "refainery-lifecycle", content: hint, display: true };
      }
      // @relation(RF-SW-FLOOR-013, scope=range_end)
      if (first) {
        const hint = "This is a managed FLOOR worker (REFAINERY_FLOOR=1). If you work on refAInery, read ~/Developer/refAInery/AGENTS.md before restarting services. Never stop or kill FLOOR from this worker.";
        if (notice) notice.content += `\n\n${hint}`;
        else notice = { customType: "refainery-lifecycle", content: hint, display: true };
      }
      first = false;
      if (notice && rounds.due) {
        const loop = loopNotice();
        notice.content += `\n\n${loop.content}`;
        notice.details = { lifecycle: notice.details, loop: loop.details };
      }
      return { message: notice ?? (rounds.due ? loopNotice() : undefined) };
    } catch { failed = true; ctx.abort(); }
  });
  // Pull at the model boundary instead of relying on Pi's in-memory steer queue:
  // a handoff can end a native phase before Pi consumes a queued message.
  let steeringContext: string[] = [];
  // Persistent mirrors of the harness notices for the NOC transcript. Plain
  // custom entries never enter model context, so the transient injection below
  // stays the single delivery path; the entries only make the notices visible.
  const persistedNotices = new Set<string>();
  let noticesSeeded = false;
  pi.on("context", async (event, ctx) => {
    steeringContext = [];
    if (!running || failed || terminal || ctx.signal?.aborted) return;
    try {
      const { instructions, budgetNotice } = await workerRequest<{
        instructions: { operationId: string; kind: string; message: string }[];
        budgetNotice: BudgetNotice | null;
      }>(socket, { type: "steering" });
      // Keep one transient notice in context. Refresh it per budget tick or
      // stage change; skipped ticks never enqueue extra turns or history.
      if (budgetContext?.sequence !== budgetNotice?.sequence) budgetContext = budgetNotice;
      steeringContext = instructions.map(item => item.operationId);
      // @relation(RF-SW-FLOOR-179, scope=line, role=Implementation)
      // Per-agent steers arrive addressed to this worker only; the label names
      // the operator entry point (the agent's own timeline page), not the Desk.
      const text = instructions.map(item =>
        `${item.kind === "wrap-up" ? "GOAL Desk wrap-up instruction" : "Operator steering instruction"}:\n${item.message}`);
      if (budgetContext) text.push(budgetContext.text);
      try {
        if (!noticesSeeded) {
          noticesSeeded = true;
          for (const entry of ctx.sessionManager.getBranch()) {
            if (entry.type !== "custom") continue;
            const data = entry.data as { operationId?: string; sequence?: string } | undefined;
            if (entry.customType === "refainery-steering" && typeof data?.operationId === "string") persistedNotices.add(`steering:${data.operationId}`);
            if (entry.customType === "refainery-budget" && typeof data?.sequence === "string") persistedNotices.add(`budget:${data.sequence}`);
          }
        }
        for (const item of instructions) {
          const key = `steering:${item.operationId}`;
          if (persistedNotices.has(key)) continue;
          pi.appendEntry("refainery-steering", { operationId: item.operationId, kind: item.kind, message: item.message });
          persistedNotices.add(key);
        }
        if (budgetNotice) {
          const key = `budget:${budgetNotice.sequence}`;
          if (!persistedNotices.has(key)) {
            pi.appendEntry("refainery-budget", { sequence: budgetNotice.sequence, text: budgetNotice.text });
            persistedNotices.add(key);
          }
        }
      } catch { /* Visibility only: model delivery must never depend on the mirror. */ }
      // An empty RPC prompt is only the transport trigger for a harness turn.
      // Keep the native custom message, but do not send an empty user message.
      const messages = event.messages.filter(message => !(message.role === "user" && message.content.length === 1 &&
        message.content[0]?.type === "text" && message.content[0].text === ""));
      if (text.length) return { messages: [...messages,
        { role: "user", content: [{ type: "text", text: text.join("\n\n") }], timestamp: Date.now() }] };
      if (messages.length !== event.messages.length) return { messages };
    } catch { failed = true; ctx.abort(); }
  });
  // @relation(RF-SW-FLOOR-017, scope=range_start, role=Implementation)
  pi.on("before_provider_request", async (_event, ctx) => {
    if (!running || failed || terminal) {
      // Abort the native request, rather than throw from an advisory payload hook.
      ctx.abort();
      return;
    }
    if (!ctx.signal?.aborted) {
      try { await workerRequest(socket, { type: "steeringContext", operations: steeringContext }); }
      catch { failed = true; ctx.abort(); }
    }
  });
  // @relation(RF-SW-FLOOR-017, scope=range_end)
  pi.on("tool_call", (event, ctx) => {
    if (!running || failed || terminal) return { block: true, reason: "refAInery worker is not active" };
    const entry = [...ctx.sessionManager.getBranch()].reverse().find(e => e.type === "message" && e.message?.role === "assistant");
    const message = entry?.message;
    if (message?.role === "assistant") {
      // @relation(RF-SW-FLOOR-016, scope=range_start, role=Implementation)
      const calls = message.content.filter(c => c.type === "toolCall");
      if (calls.length !== 1 && calls.some(c => c.name === "update_goal")) {
        return { block: true, reason: "Call update_goal separately from all other tools." };
      }
      // @relation(RF-SW-FLOOR-016, scope=range_end)
    }
    if (event.toolName === "bash") (event.input as { timeout?: number }).timeout ??= 30;
  });
  pi.on("session_before_compact", () => terminal || failed ? { cancel: true } : undefined);
  pi.on("cache_warming_decision", () => ({ action: "stop" }));
  pi.on("turn_end", async (event, ctx) => {
    for (const result of event.toolResults) {
      if (result.toolName === "list_agents" && !result.isError && Array.isArray(result.details)) {
        pi.appendEntry("refainery-roster", { event: "list_agents", caller: options.provenance.agentId,
          children: result.details.map(child => child.instanceId) });
      }
    }
    if (running && !terminal && !failed && !ctx.signal?.aborted &&
        event.toolResults.some(result => result.toolName === "spawn_agent" && !result.isError)) {
      try {
        const controlledAbort = event.toolResults.length > 1;
        await workerRequest(socket, { type: "handoff", assistantEntryId: event.messageEntryId, controlledAbort });
        terminal = true;
        // Pi ends a tool batch natively only when all results opt into termination.
        // An intentional abort here is after all tools have finished, not a cancelled run.
        if (controlledAbort) ctx.abort();
      } catch { failed = true; ctx.abort(); }
      return;
    }
    // @relation(RF-SW-FLOOR-051, scope=range_start, role=Implementation)
    if (event.message.role === "assistant") rounds.observe(event.message);
    if (rounds.due && !terminal && !failed && !ctx.signal?.aborted) {
      pi.sendMessage(loopNotice(), { deliverAs: "steer" });
    }
  });
  // @relation(RF-SW-FLOOR-051, scope=range_end)
}
