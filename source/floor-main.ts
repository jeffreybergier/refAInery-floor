import { RequestDispatcher, SubmissionError } from './backend/web-dispatch.ts';
import { connectToNoc, loadNocConfig } from './noc-connection.ts';
import { priorities, type Priority } from './backend/scheduler.ts';
// @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
import { timeBounds, type TimeBound } from './backend/time-bound.ts';
// @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
import { isThinkingOverrideMap } from './backend/models.ts';
import { openNocSessions } from './backend/noc-sessions.ts';

// @relation(RF-SW-FLOOR-109, scope=range_start, role=Implementation)
const operationId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const requestId = (value: unknown): value is string => typeof value === 'string' && /^request-[\w-]+$/.test(value);
// @relation(RF-SW-FLOOR-109, scope=range_end)

// @relation(RF-SW-FLOOR-108, scope=range_start, role=Implementation)
async function main() {
  const config = await loadNocConfig();
  const dispatcher = new RequestDispatcher();
  let stopping = false;
  let disconnect: ReturnType<typeof connectToNoc> | undefined;
  let sessions: Awaited<ReturnType<typeof openNocSessions>> | undefined;
  let unsubscribe: (() => void) | undefined;
  async function stop() {
    if (stopping) return;
    stopping = true;
    unsubscribe?.();
    disconnect?.();
    try { await sessions?.close(); } finally { await dispatcher.stop(); }
  }
  await dispatcher.start();
  try {
    const invalidate = () => disconnect?.invalidateSessions();
    sessions = await openNocSessions(dispatcher, invalidate);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
      void stop().catch(() => { process.exitCode = 1; });
    });
    unsubscribe = dispatcher.onQueueChange(invalidate);
    dispatcher.resumeQueue();
// @relation(RF-SW-FLOOR-108, scope=range_end)
    // @relation(RF-SW-FLOOR-098, RF-SW-FLOOR-108, scope=range_start, role=Implementation)
    disconnect = connectToNoc(config, () => ({ enabled: !stopping && dispatcher.enabled(),
      busy: dispatcher.busy(), halted: dispatcher.halted() }), {
    // @relation(RF-SW-FLOOR-098, RF-SW-FLOOR-108, scope=range_end)
      // @relation(RF-SW-FLOOR-103, RF-SW-FLOOR-108, scope=range_start, role=Implementation)
      'floor.sessionSnapshot': sessions.snapshot,
      'floor.sessionOperation': sessions.operate,
      // @relation(RF-SW-FLOOR-103, RF-SW-FLOOR-108, scope=range_end)
      // @relation(RF-SW-FLOOR-107, RF-SW-FLOOR-108, scope=range_start, role=Implementation)
      'floor.sessionMonitor': active => {
        if (typeof active !== 'boolean') throw new SubmissionError(400, 'Invalid monitoring state.');
        sessions?.monitor(active);
        return { monitoring: active };
      },
      // @relation(RF-SW-FLOOR-107, RF-SW-FLOOR-108, scope=range_end)
      // @relation(RF-SW-FLOOR-109, scope=range_start, role=Implementation)
      'floor.roots': () => {
        const catalog = dispatcher.catalog();
        if (!dispatcher.enabled() || !catalog) throw new SubmissionError(503, 'FLOOR is unavailable.');
        // @relation(RF-SW-FLOOR-182, scope=line, role=Implementation)
        // The agent catalog carries each kind's model, offered thinking levels, and
        // delegation edges so clients can offer per-kind thinking choices at intake.
        return { defaultRoot: catalog.rootAgent, roots: catalog.agents.map(({ id }) => id),
          agents: dispatcher.thinkingCatalog() };
      // @relation(RF-SW-FLOOR-182, scope=line, role=Implementation)
      },
      'floor.submit': params => {
        // @relation(RF-SW-FLOOR-177, scope=range_start, role=Implementation)
        // @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
        const p = params as { goal?: string; root?: string; priority?: Priority; operationId?: string; source?: string;
          timeBound?: string; thinkingLevels?: Record<string, string> } | null;
        if (!p || typeof p.goal !== 'string' || !p.goal.trim() || p.goal.length > 65536 ||
            (p.root !== undefined && (typeof p.root !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(p.root))) ||
            (p.priority !== undefined && !priorities.includes(p.priority)) ||
            (p.timeBound !== undefined && !timeBounds.includes(p.timeBound as TimeBound)) ||
            (p.thinkingLevels !== undefined && !isThinkingOverrideMap(p.thinkingLevels)) ||
            !operationId(p.operationId) ||
            (p.source !== 'web' && p.source !== 'cli')) throw new SubmissionError(400, 'Invalid submission.');
        return dispatcher.submitCommand(p.goal, p.root, p.priority, p.source, p.operationId,
          p.timeBound as TimeBound | undefined, p.thinkingLevels);
        // @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
        // @relation(RF-SW-FLOOR-177, scope=range_end)
      },
      'floor.cancel': params => {
        const p = params as { requestId?: string; operationId?: string } | null;
        if (!requestId(p?.requestId) || !operationId(p?.operationId)) throw new SubmissionError(400, 'Invalid cancellation.');
        return dispatcher.cancelCommand(p.requestId, p.operationId);
      },
      // @relation(RF-SW-FLOOR-197, scope=range_start, role=Implementation)
      'floor.resume': params => {
        const p = params as { requestId?: string; operationId?: string; source?: string } | null;
        if (!requestId(p?.requestId) || !operationId(p?.operationId) ||
            (p.source !== undefined && p.source !== 'web' && p.source !== 'cli')) {
          throw new SubmissionError(400, 'Invalid resume.');
        }
        return dispatcher.resumeCommand(p.requestId, p.operationId, p.source ?? 'web');
      },
      // @relation(RF-SW-FLOOR-197, scope=range_end)
      // @relation(RF-SW-FLOOR-179, scope=range_start, role=Implementation)
      // Kind "steer" is addressed to exactly one agent instance of the request;
      // kind "wrap-up" keeps its whole-tree shape and rejects agent addressing.
      'floor.steer': params => {
        const p = params as { requestId?: unknown; operationId?: unknown; kind?: unknown; message?: unknown;
          agentInstanceId?: unknown } | null;
        if (!requestId(p?.requestId) || !operationId(p?.operationId) ||
            (p.kind !== 'steer' && p.kind !== 'wrap-up') || (p.kind === 'steer'
              ? typeof p.message !== 'string' || !p.message.trim() || p.message.length > 4096 ||
                typeof p.agentInstanceId !== 'string' || !/^agent-\d{3,6}$/.test(p.agentInstanceId)
              : p.message !== undefined || p.agentInstanceId !== undefined)) {
          throw new SubmissionError(400, 'Invalid steering instruction.');
        }
        return dispatcher.steerCommand(p.requestId, p.kind, p.message as string | undefined, p.operationId,
          p.agentInstanceId as string | undefined);
      },
      // @relation(RF-SW-FLOOR-179, scope=range_end)
      'floor.requestState': params => {
        const id = (params as { id?: unknown } | null)?.id;
        if (!requestId(id)) throw new SubmissionError(400, 'Invalid request ID.');
        if (!dispatcher.enabled()) throw new SubmissionError(503, 'FLOOR is unavailable.');
        const row = dispatcher.requestStatus(id);
        if (!row) throw new SubmissionError(404, 'Unknown request.');
        // steeringStatus carries the budget, escalation stage and cancellation reason (RF-SW-FLOOR-177).
        return { id, status: row.status, runId: row.runId, cancelRequested: row.cancelRequested, ...dispatcher.steeringStatus(row) };
      },
      'floor.requests': params => {
        if (!dispatcher.enabled()) throw new SubmissionError(503, 'FLOOR is unavailable.');
        const id = (params as { id?: string } | null)?.id;
        const rows = dispatcher.activeRequests().filter(row => id === undefined || row.request.id === id);
        if (id !== undefined && rows.length === 0) throw new SubmissionError(404, 'Unknown active request.');
        return rows.map(row => ({ id: row.request.id, root: row.request.rootAgent,
          priority: row.request.priority, status: row.status, runId: row.runId,
          title: row.request.prompt.trim().replace(/\s+/g, ' ').slice(0, 180), ...dispatcher.steeringStatus(row) }));
      },
      // @relation(RF-SW-FLOOR-109, scope=range_end)
    // @relation(RF-SW-FLOOR-107, scope=range_start, role=Implementation)
    }, { onDisconnect: () => sessions?.monitor(false) });
    // @relation(RF-SW-FLOOR-107, scope=range_end)
    // @relation(RF-SW-FLOOR-108, scope=range_start, role=Implementation)
    console.log('refAInery FLOOR: coordinator started in headless mode');
  } catch (error) {
    await stop();
    throw error;
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'FLOOR startup failed.');
  process.exitCode = 1;
});
    // @relation(RF-SW-FLOOR-108, scope=range_end)
