import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import type { Checkpoint, RequestRecord } from "./workflow.ts";

const ajv = new Ajv2020({ strict: true });
const addFormats = addFormatsModule as unknown as (instance: Ajv2020) => void;
addFormats(ajv);
const schema = (name: string) => JSON.parse(readFileSync(new URL(`../../schemas/storage/v1/${name}.schema.json`, import.meta.url), "utf8"));
const request = ajv.compile<RequestRecord>(schema("request"));
const checkpoint = ajv.compile<Checkpoint>(JSON.parse(readFileSync(new URL("../../schemas/storage/v2/state.schema.json", import.meta.url), "utf8")));
export function validateRequest(value: unknown): asserts value is RequestRecord {
  if (!request(value)) throw new Error("Invalid production request");
}
export function validateCheckpoint(value: unknown, previous?: Checkpoint): asserts value is Checkpoint {
  if (!checkpoint(value)) throw new Error("Invalid production checkpoint");
  const state = value;
  const current = state.configuration.toolCatalogVersion === "refainery-tools-v11";
  if (current && (["plan", "plans"].some(key => Object.hasOwn(state, key)) ||
      state.decisions.some(decision => Object.hasOwn(decision, "plan")) ||
      state.tasks.some(task => task.attempts.some(attempt => Object.hasOwn(attempt, "planRevision"))) ||
      state.configuration.personalities.some(agent => agent.availableTools.includes("update_plan")) ||
      Object.values(state.receipts).some(receipt => receipt.action === "update_plan"))) {
    throw new Error("Retired plan bookkeeping in current protocol");
  }
  if (state.configuration.models.some(model => model.compactionReserveTokens !== undefined &&
      model.compactionReserveTokens >= model.contextWindow)) throw new Error("Invalid model context reserve");
  const allowed = state.configuration.subagentIds;
  if (["refainery-tools-v4", "refainery-tools-v5", "refainery-tools-v6", "refainery-tools-v7", "refainery-tools-v11"].includes(state.configuration.toolCatalogVersion) && !allowed) {
    throw new Error("Missing frozen subagent allowlist");
  }
  if (allowed) {
    const personalities = state.configuration.personalities;
    const subagents = personalities.filter(p => p.role === "subagent");
    if (new Set(personalities.map(p => p.id)).size !== personalities.length ||
        personalities.filter(p => p.role === "orchestrator").length !== 1 ||
        subagents.length !== allowed.length || allowed.includes("orchestrator") ||
        allowed.some(id => !subagents.some(p => p.id === id))) {
      throw new Error("Invalid frozen subagent allowlist");
    }
  }
  for (const task of state.tasks) {
    if (allowed ? !task.personality || !allowed.includes(task.personality)
      : task.personality !== undefined && task.personality !== "worker") {
      throw new Error("Task outside frozen subagent allowlist");
    }
    for (const attempt of task.attempts) {
      if (attempt.personality !== (task.personality ?? "worker")) {
        throw new Error("Attempt personality differs from task selection");
      }
    }
  }
  if (current || state.configuration.toolCatalogVersion === "refainery-tools-v7") {
    if (!state.goal) throw new Error("Missing goal");
    if (["failed", "waiting-for-user"].includes(state.status) ||
        (["completed", "blocked", "paused"].includes(state.status) &&
         (!state.resultSummary?.trim() || state.pendingAction !== null || state.failure !== null))) {
      throw new Error("Invalid goal run boundary");
    }
  }
  if (state.goal) {
    const expected = { completed: "complete", blocked: "blocked", paused: "paused" }[state.status];
    if ((expected && state.goal.status !== expected) ||
        (state.pendingAction?.kind === "finish" && state.pendingAction.outcome !== state.goal.status) ||
        (state.status === "running" && state.goal.status !== "active" && state.pendingAction?.kind !== "finish")) {
      throw new Error("Invalid goal boundary");
    }
    if ((current || state.configuration.toolCatalogVersion === "refainery-tools-v7") &&
        (state.decisions.some(d => !["spawn_agent", "update_goal"].includes(d.action)) ||
         Object.values(state.receipts).some(r => !["spawn_agent", "update_goal", "update_plan"].includes(r.action)) ||
         state.tasks.some(t => t.attempts.some(a => a.stopReason !== null &&
           !["final-response", "context-limit"].includes(a.stopReason))))) throw new Error("Legacy action in goal protocol");
  }
  const waiting = ["waiting-for-user", "blocked", "paused"].includes(state.status);
  const before = (a: string, b: string) => Date.parse(a) <= Date.parse(b);
  if (!before(state.startedAt, state.savedAt) ||
      (state.endedAt && !before(state.endedAt, state.savedAt)) ||
      ((state.phase === "ended") !== ["completed", "failed"].includes(state.status)) ||
      (state.phase === "ended" && (!state.endedAt || state.orchestrator.transcript.state !== "saved")) ||
      ((state.phase === "waiting-for-user") !== waiting) ||
      (waiting && (state.endedAt !== null ||
        state.orchestrator.transcript.state !== "saved" || !state.resultSummary?.trim() ||
        state.pendingAction !== null || state.failure !== null ||
        state.orchestrator.turns.some((turn) => !turn.endedAt) ||
        state.tasks.some((task) => task.attempts.some((attempt) => !attempt.endedAt))))) {
    throw new Error("Invalid run boundary");
  }
  const history = state.orchestrator.sessions;
  const orchestrators = history ?? [state.orchestrator];
  if (history) {
    const current = history.at(-1)!;
    if (state.orchestrator.sessionId !== current.sessionId || state.orchestrator.sessionPath !== current.sessionPath ||
        JSON.stringify(state.orchestrator.transcript) !== JSON.stringify(current.transcript)) throw new Error("Changed orchestrator projection");
    for (const [index, session] of history.entries()) {
      const earlier = history[index - 1];
      const turns = state.orchestrator.turns.filter(turn => turn.sessionId === session.sessionId);
      if (!before(state.startedAt, session.startedAt) || !before(session.startedAt, state.savedAt) ||
          ((session.endedAt === null) !== (session.stopReason === null)) ||
          (session.endedAt && (!before(session.startedAt, session.endedAt) || !before(session.endedAt, state.savedAt))) ||
          (earlier && (!earlier.endedAt || !before(earlier.endedAt, session.startedAt) || earlier.stopReason !== "context-limit")) ||
          (index < history.length - 1 && session.stopReason !== "context-limit") ||
          ((session.handover !== null) !== (session.stopReason === "context-limit")) ||
          (session.stopReason === "context-limit" && (session.transcript.state !== "saved" ||
            !turns.length || turns.at(-1)!.stopReason !== "context-limit" || turns.at(-1)!.endedAt !== session.endedAt)) ||
          (session.stopReason === "final-response" && (session.transcript.state !== "saved" ||
            !["completed", "blocked", "paused"].includes(state.status))) ||
          (session.stopReason === "interrupted" && state.status !== "interrupted") ||
          turns.some(turn => !before(session.startedAt, turn.startedAt) ||
            (session.endedAt && (!turn.endedAt || !before(turn.endedAt, session.endedAt))))) {
        throw new Error("Invalid orchestrator session history");
      }
    }
    if (state.orchestrator.turns.some(turn => !history.some(session => session.sessionId === turn.sessionId) ||
        (turn.stopReason === "context-limit" && history.find(session => session.sessionId === turn.sessionId)?.stopReason !== "context-limit"))) {
      throw new Error("Unlinked orchestrator turn");
    }
  } else if (state.orchestrator.turns.some(turn => turn.sessionId || turn.stopReason)) throw new Error("Missing orchestrator session history");
  if (state.phase === "rotating-orchestrator" && (!history || state.pendingAction || state.goal?.status !== "active" ||
      state.status !== "running" || (history.at(-1)!.stopReason !== "context-limit" &&
        !(history.length > 1 && history.at(-1)!.endedAt === null)))) throw new Error("Invalid orchestrator rotation boundary");
  const paths = new Set((state.plans ?? []).map((plan) => plan.path));
  if (!current && (!state.plans || paths.size !== state.plans.length || state.plan !== (state.plans.at(-1)?.path ?? null))) throw new Error("Invalid plan history");
  const attempts = state.tasks.flatMap((task) => task.attempts);
  const executions = [...state.orchestrator.turns, ...attempts].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const sessions = [...orchestrators, ...attempts].filter(record => record.sessionId);
  if (new Set(state.tasks.map(task => task.id)).size !== state.tasks.length ||
      new Set(executions.map(execution => execution.id)).size !== executions.length ||
      new Set(sessions.map(session => session.sessionId)).size !== sessions.length ||
      new Set(sessions.map(session => session.sessionPath)).size !== sessions.length) throw new Error("Duplicate workflow identity");
  for (let index = 0; index < executions.length; index++) {
    const e = executions[index], previousExecution = executions[index - 1];
    if ((e.status === "running") !== (e.endedAt === null) ||
        !before(e.startedAt, state.savedAt) || (e.endedAt && (!before(e.startedAt, e.endedAt) || !before(e.endedAt, state.savedAt))) ||
        (previousExecution && (!previousExecution.endedAt || !before(previousExecution.endedAt, e.startedAt)))) throw new Error("Invalid sequential execution");
  }
  for (const record of [...orchestrators, ...attempts]) {
    const transcript = record.transcript;
    if ((transcript.state === "saved") !== (transcript.path !== null) ||
        (transcript.state === "failed") !== (transcript.error !== null) ||
        (transcript.path !== null && transcript.path !== record.sessionPath)) throw new Error("Invalid transcript state");
  }
  for (const a of attempts) {
    if ((a.planRevision != null && !paths.has(a.planRevision)) ||
        (a.status === "completed" && (!a.handover || !a.stopReason || a.transcript.state === "not-due")) ||
        (a.review !== "not-submitted" && (!a.handover || !a.endedAt || a.transcript.state !== "saved")) ||
        (a.review === "decided") !== (a.reviewedAt !== null) ||
        (a.review === "decided" && !state.decisions.some((d) => d.attemptId === a.id)) ||
        a.sessionId === state.orchestrator.sessionId || a.sessionPath === state.orchestrator.sessionPath) {
      throw new Error("Invalid handback state");
    }
  }
  if (previous) {
    if (state.number !== previous.number + 1 || state.requestId !== previous.requestId || state.runId !== previous.runId ||
        state.startedAt !== previous.startedAt || !before(previous.savedAt, state.savedAt) ||
        JSON.stringify(state.configuration) !== JSON.stringify(previous.configuration) ||
        (previous.phase === "ended" && (state.status !== previous.status || state.endedAt !== previous.endedAt))) throw new Error("Invalid checkpoint chain");
    if (JSON.stringify(previous.goal) !== JSON.stringify(state.goal) &&
        (!previous.goal || !state.goal || previous.goal.objective !== state.goal.objective ||
         previous.goal.status !== "active")) throw new Error("Changed goal history");
    const oldHistory = previous.orchestrator.sessions;
    if (oldHistory) {
      if (!history || history.length < oldHistory.length || history.length > oldHistory.length + 1) throw new Error("Lost orchestrator history");
      for (const [index, old] of oldHistory.entries()) {
        const current = history[index]!;
        if (current.sessionId !== old.sessionId || current.sessionPath !== old.sessionPath || current.startedAt !== old.startedAt ||
            (old.endedAt && JSON.stringify(current) !== JSON.stringify(old))) throw new Error("Changed orchestrator history");
      }
      if (history.length > oldHistory.length && (previous.phase !== "rotating-orchestrator" ||
          oldHistory.at(-1)!.stopReason !== "context-limit" || oldHistory.at(-1)!.transcript.state !== "saved" ||
          JSON.stringify(state.tasks) !== JSON.stringify(previous.tasks) ||
          JSON.stringify(state.decisions) !== JSON.stringify(previous.decisions) ||
          JSON.stringify(state.receipts) !== JSON.stringify(previous.receipts) ||
          state.plan !== previous.plan || JSON.stringify(state.goal) !== JSON.stringify(previous.goal))) {
        throw new Error("Orchestrator rotation changed workflow state");
      }
    } else if (previous.orchestrator.sessionId && (history || state.orchestrator.sessionId !== previous.orchestrator.sessionId ||
        state.orchestrator.sessionPath !== previous.orchestrator.sessionPath)) throw new Error("Changed orchestrator identity");
    for (const old of previous.orchestrator.turns) {
      const current = state.orchestrator.turns.find(turn => turn.id === old.id);
      if (!current || current.sessionId !== old.sessionId || (old.stopReason && current.stopReason !== old.stopReason)) {
        throw new Error("Changed orchestrator turn identity");
      }
    }
    for (const old of previous.tasks) {
      const current = state.tasks.find(task => task.id === old.id);
      if (!current || current.personality !== old.personality) throw new Error("Changed task personality");
      if (current.title !== old.title || current.assignment !== old.assignment || current.model !== old.model) throw new Error("Changed task assignment");
      for (const attempt of old.attempts) {
        const next = current.attempts.find(value => value.id === attempt.id);
        if (!next || next.sessionId !== attempt.sessionId || next.sessionPath !== attempt.sessionPath ||
            next.planRevision !== attempt.planRevision || next.model !== attempt.model || next.number !== attempt.number ||
            (attempt.handover !== null && (next.handover !== attempt.handover || next.stopReason !== attempt.stopReason)) ||
            (attempt.reviewedAt !== null && (next.reviewedAt !== attempt.reviewedAt || next.review !== attempt.review)) ||
            (attempt.transcript.state === "saved" && JSON.stringify(next.transcript) !== JSON.stringify(attempt.transcript))) throw new Error("Changed attempt history");
      }
    }
    const oldExecutions = [...previous.orchestrator.turns, ...previous.tasks.flatMap((t) => t.attempts)];
    for (const old of oldExecutions) {
      const current = executions.find((e) => e.id === old.id);
      if (!current || current.startedAt !== old.startedAt || (old.endedAt && (current.endedAt !== old.endedAt || current.status !== old.status))) throw new Error("Lost execution history");
    }
    if ((previous.plans ?? []).some((plan, i) => JSON.stringify(plan) !== JSON.stringify(state.plans?.[i]))) throw new Error("Lost plan history");
    if (previous.decisions.some((decision, i) => JSON.stringify(decision) !== JSON.stringify(state.decisions[i])) ||
        Object.entries(previous.receipts).some(([key, receipt]) => JSON.stringify(receipt) !== JSON.stringify(state.receipts[key]))) throw new Error("Lost decision or receipt history");
  }
}
