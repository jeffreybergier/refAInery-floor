import { Store, identity, localIdentity, now, readJSON, names } from "./storage.ts";
import { GitPublisher } from "./git-publisher.ts";
import { readJournal } from "./journal.ts";
import { loadConfiguration } from "./config.ts";
import { hasAgentCatalog } from "./agent-config.ts";
import { runAgentTree } from "./agent-runner.ts";
import { Registry } from "./registry.ts";
import { Workflow, enqueue, queuedRequests, notDue, type Checkpoint } from "./workflow.ts";
import { PiAdapter, ContextCapacityError } from "./pi.ts";
import { createWorkspace } from "./workspace.ts";
import { ScriptedResponses, type Scenario } from "./scenario.ts";
import { firstPrompt as orchestratorFirstPrompt, subagentReview, contextResume } from "../agents/orchestrator.ts";
import { firstPrompt as subagentFirstPrompt } from "../agents/subagent.ts";
import { resolveWorkspaceInstructions } from "../agents/shared.ts";
import { resolveModelLimits, ModelConfigurationError, type ModelLimits } from "./model-limits.ts";

export interface RunOptions extends ModelLimits {
  storage: string; config: string; prompt: string; selectedModel: string;
  registryURL: string; apiKey: string; signal?: AbortSignal;
  scenario?: Scenario;
  rootAgent?: string;
  git?: { root: string; environment: "test" | "prod" };
  onProgress?: (stage: string) => void;
  onAccepted?: (record: { requestId: string; runId: string }) => void;
}

/** Single-request scheduler with sequential workers. Never replays uncertain work. */
export async function runOnce(options: RunOptions) {
  if (await hasAgentCatalog(options.config)) return runAgentTree(options);
  if (options.rootAgent) throw new Error("Root selection requires an agents.json catalog");
  const store = new Store(options.storage);
  const scripted = options.scenario ? new ScriptedResponses(options.scenario) : undefined;
  const registry = scripted
    ? new Registry(store, options.registryURL,
      async () => Response.json(await readJSON(options.registryURL)), "faux")
    : new Registry(store, options.registryURL);
  await store.acquire();
  let engine: Workflow | undefined;
  let orchestrator: Awaited<ReturnType<PiAdapter["create"]>> | undefined;
  let worker: Awaited<ReturnType<PiAdapter["create"]>> | undefined;
  const abort = () => { orchestrator?.session.agent.abort(); worker?.session.agent.abort(); };
  options.signal?.addEventListener("abort", abort);
  const stage = (name: string) => {
    if (options.signal?.aborted) throw new Error("Cancelled");
    options.onProgress?.(name);
    if (options.signal?.aborted) throw new Error("Cancelled");
  };
  try {
    stage("preflight");
    const publisher = options.git ? new GitPublisher(options.git.root, options.git.environment) : null;
    await publisher?.preflight();
    // Block before accepting more intake when prior execution needs recovery.
    const queued = await queuedRequests(store);
    if (queued.length) throw new Error("Queued intake requires explicit operator selection; no automatic dispatch");
    const config = await loadConfiguration(options.config);
    await registry.start();
    if (!registry.current || registry.reference().registryFreshness !== "fresh") throw new Error("Fresh registry required for milestone");
    const selected = registry.current.models.find((m) => m.id === options.selectedModel);
    if (!selected) throw new Error("Selected model unavailable");
    const modelLimits = resolveModelLimits(options, selected.context_length);
    const request = await enqueue(store, options.prompt);
    const workspace = store.path("workspaces", request.id);
    await createWorkspace(workspace);
    for (const personality of config.personalities) {
      personality.instructions = resolveWorkspaceInstructions(
        personality.instructions, workspace);
    }
    engine = new Workflow(store, request, { ...config, id: identity("config"),
      models: [{ id: "default", provider: scripted ? "faux" : "openrouter", modelId: options.selectedModel, ...modelLimits }], orchestratorModel: "default" });
    await engine.save();
    for (const extension of config.extensions) {
      await store.document(`${engine.prefix}/config/extensions/${extension.name}.ts`, extension.code);
    }
    if (publisher) {
      const workflow = engine;
      workflow.publishCheckpoint = async () => {
        const paths = [`requests/${request.id}.json`, `${workflow.prefix}/workflow.jsonl`, `${workflow.prefix}/config/frozen.json`,
          ...config.extensions.map(extension => `${workflow.prefix}/config/extensions/${extension.name}.ts`),
          ...[...workflow.publications.values()].map(session => `${workflow.prefix}/${session.path}`)];
        const referenced = new Set((await readJournal(store, workflow.prefix)).entries
          .filter(entry => entry.type === "inference")
          .map(entry => (entry.data as { registrySnapshotId: string | null }).registrySnapshotId).filter(Boolean));
        for (const id of referenced) {
          const file = (await names(store.path("registry/snapshots"))).find(path => path.endsWith(`-${id}.json`));
          if (!file) throw new Error("Missing referenced registry snapshot");
          paths.push(`registry/snapshots/${file}`);
        }
        await publisher.publish(paths.map(path => ({ path, source: store.path(path) })),
          `chore(storage): ${workflow.state.runId} checkpoint ${workflow.state.number} ${workflow.state.phase}`);
      };
      await workflow.publishCheckpoint();
    }
    await engine.journal.append("execution", {
      mode: "shared-container", tools: "pi-built-in", workspace,
    });
    options.onAccepted?.({ requestId: request.id, runId: engine.state.runId });
    const adapter = new PiAdapter(store, engine, registry, options.selectedModel, options.apiKey, workspace,
      config.runtime.maxInferenceCalls, scripted, config.runtime.promptTimeoutMs);
    await adapter.initialize();
    options.apiKey = "";
    const flow = engine;
    const orchestratorPersonality = config.personalities.find((p) => p.role === "orchestrator")!;
    orchestrator = await adapter.create(orchestratorPersonality);
    await flow.startOrchestrator(orchestrator.sessionId, orchestrator.path);
    const orchestrate = async (initialPrompt: string) => {
      // A replacement conversation does not reset this logical phase's deadline
      // or the adapter's run-wide inference budget. Zero remains unlimited.
      const deadline = config.runtime.promptTimeoutMs > 0 ? Date.now() + config.runtime.promptTimeoutMs : undefined;
      let prompt = initialPrompt;
      for (;;) {
        stage("orchestrator-planning");
        await flow.beginTurn();
        const reply = await orchestrator!.prompt(prompt, deadline);
        if (reply.stopReason !== "context-limit") {
          await flow.endTurn();
          return reply;
        }
        if (!reply.text?.trim()) throw new Error("Orchestrator stopped without a context handover");
        stage("saving-orchestrator-handoff");
        if (!await adapter.persist(orchestrator!.session)) throw new Error("Orchestrator session missing");
        await flow.handoffOrchestrator(orchestrator!.sessionId, reply.text);
        // Handover, session prefix and checkpoint publication must all succeed
        // before disposing the old conversation or constructing its successor.
        adapter.dispose(orchestrator!.session);
        orchestrator = undefined;
        stage("orchestrator-restarting");
        const number = flow.state.orchestrator.sessions!.length + 1;
        orchestrator = await adapter.create(orchestratorPersonality, `orchestrator-${String(number).padStart(3, "0")}`);
        await flow.startOrchestrator(orchestrator.sessionId, orchestrator.path);
        prompt = contextResume(flow.orchestratorContext(), reply.text, config.agentText.orchestrator.contextResume);
      }
    };
    let orchestratorReply = await orchestrate(orchestratorFirstPrompt(request.prompt,
      config.agentText.orchestrator.firstPrompt, config.agentText.orchestrator.planTemplate));
    while (engine.state.pendingAction?.kind === "assign") {
      stage("worker-starting");
      // Each worker gets a fresh Pi conversation in the same container/workspace.
      engine.state.phase = "dispatching";
      await engine.save();
      const task = engine.state.tasks.at(-1)!;
      const personality = config.personalities.find((p) => p.role === "subagent" && p.id === task.personality);
      if (!personality || !config.subagentIds.includes(personality.id)) throw new Error("Selection outside frozen allowlist");
      worker = await adapter.create(personality, `${task.id}-attempt-001`);
      const workerText = personality.resolvedPrompts!;
      const assignment = task.assignment;
      const attemptNumber = task.attempts.length + 1;
      // Qualify the local attempt ID: decisions, handovers and sessions are run-wide.
      task.attempts.push({ id: `${task.id}-${localIdentity("attempt", attemptNumber)}`, title: task.title, number: attemptNumber, model: "default", personality: personality.id,
        sessionId: worker.sessionId, sessionPath: worker.path, status: "running", startedAt: now(), endedAt: null,
        handover: null, transcript: notDue(), stopReason: null, review: "not-submitted", reviewedAt: null,
        retryReason: null, planRevision: engine.state.plan });
      engine.state.pendingAction = null;
      engine.state.phase = "executing";
      await engine.save(); // Dispatch intent saved before calling Pi.
      stage("worker-executing");
      const plan = engine.state.plan === null ? "" : engine.readDocument(engine.state.plan);
      const handoverReply = await worker.prompt(subagentFirstPrompt(assignment, workerText.firstPrompt, {
        request: request.prompt, plan, handoverTemplate: workerText.handover,
      }));
      if (!handoverReply.text?.trim()) throw new Error("Worker stopped without a final handover");
      await engine.handback(worker.sessionId, handoverReply.text, handoverReply.stopReason);
      let attempt = engine.state.tasks.at(-1)!.attempts.at(-1)!;
      attempt.endedAt = now();
      if (!attempt.handover) throw new Error("Worker stopped without a handover");
      attempt.status = "completed";
      attempt.transcript = { state: "pending", path: null, error: null };
      engine.state.phase = "saving-session";
      await engine.save();
      stage("saving-worker-session");
      if (!await adapter.persist(worker.session)) throw new Error("Worker session missing");
      engine.state.tasks.at(-1)!.attempts.at(-1)!.transcript = { state: "saved", path: worker.path, error: null };
      adapter.dispose(worker.session); worker = undefined;
      attempt = engine.state.tasks.at(-1)!.attempts.at(-1)!;
      attempt.review = "pending";
      engine.state.phase = "awaiting-review";
      await engine.save();
      const handover = engine.readDocument(attempt.handover!);
      stage("orchestrator-reviewing");
      orchestratorReply = await orchestrate(subagentReview(attempt, handover, config.agentText.orchestrator.subagentReview));
    }
    const decision = engine.state.pendingAction as Checkpoint["pendingAction"];
    if (decision?.kind !== "finish") throw new Error("Orchestrator did not update the goal");
    if (!orchestratorReply.text?.trim()) throw new Error("Orchestrator stopped without a final summary");
    scripted?.assertComplete();
    stage("saving-final-session");
    engine.state.phase = "finalizing";
    engine.setOrchestratorTranscript({ state: "pending", path: null, error: null });
    await engine.save();
    if (!await adapter.persist(orchestrator!.session)) throw new Error("Orchestrator session missing");
    engine.setOrchestratorTranscript({ state: "saved", path: orchestrator!.path, error: null });
    await engine.finishGoal(orchestratorReply.text);
    stage(engine.state.phase === "waiting-for-user" ? engine.state.status : "complete");
    return { runId: engine.state.runId, requestId: request.id, outcome: engine.state.status, storage: store.root };
  } catch (cause) {
    abort();
    await orchestrator?.session.agent.waitForIdle();
    await worker?.session.agent.waitForIdle();
    if (engine) {
      engine.state.status = "interrupted"; engine.state.phase = "recovery-required";
      engine.state.failure = cause instanceof ContextCapacityError ? cause.message
        : "Execution stopped; inspect records before explicit recovery. No automatic replay.";
      for (const execution of [...engine.state.orchestrator.turns, ...engine.state.tasks.flatMap((t) => t.attempts)]) {
        if (!execution.endedAt || execution.status === "running") {
          execution.endedAt ??= now(); execution.status = "interrupted";
        }
      }
      const current = engine.state.orchestrator.sessions?.at(-1);
      if (current && !current.endedAt) { current.endedAt = now(); current.stopReason = "interrupted"; }
      try { await engine.save(); } catch { /* last committed checkpoint remains authoritative */ }
    }
    if (cause instanceof ModelConfigurationError || cause instanceof ContextCapacityError) throw cause;
    throw new Error("Milestone incomplete; inspect saved state. No automatic retry.", { cause });
  } finally {
    options.signal?.removeEventListener("abort", abort);
    orchestrator?.session.dispose(); worker?.session.dispose();
    try { await registry.stop(); }
    finally {
      // A failed sync/publication can leave a terminal-looking record visible.
      // Preserve the lock so another process cannot interpret it as permission
      // to dispatch. Only an operator may reconcile that uncertain boundary.
      if (!engine?.requiresRecovery) await store.release();
    }
  }
}
