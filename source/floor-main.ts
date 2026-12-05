import { RequestDispatcher, SubmissionError } from './backend/web-dispatch.ts';
import { connectToNoc, loadNocConfig } from './noc-connection.ts';

async function main() {
  const config = await loadNocConfig();
  const dispatcher = new RequestDispatcher();
  let stopping = false;
  let disconnect: (() => void) | undefined;
  function stop() {
    stopping = true;
    disconnect?.();
    void dispatcher.stop().catch(() => { process.exitCode = 1; });
  }
  await dispatcher.start();
  try {
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    dispatcher.resumeQueue();
    disconnect = connectToNoc(config, () => ({ enabled: !stopping && dispatcher.enabled(),
      busy: dispatcher.busy(), halted: dispatcher.halted() }), {
      'floor.roots': () => {
        const catalog = dispatcher.catalog();
        if (!dispatcher.enabled() || !catalog) throw new SubmissionError(503, 'FLOOR is unavailable.');
        return { defaultRoot: catalog.rootAgent, roots: catalog.agents.map(({ id }) => id) };
      },
      'floor.submit': params => {
        const p = params as { goal?: string; root?: string; priority?: import('./backend/scheduler.ts').Priority;
          operationId?: string; source?: string } | null;
        if (!p || typeof p.goal !== 'string' || (p.root !== undefined && typeof p.root !== 'string') ||
            typeof p.operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(p.operationId) ||
            (p.source !== 'web' && p.source !== 'cli')) throw new SubmissionError(400, 'Invalid submission.');
        return dispatcher.submit(p.goal, p.root, { priority: p.priority, source: p.source, sourceRequestId: p.operationId });
      },
      'floor.requests': params => {
        if (!dispatcher.enabled()) throw new SubmissionError(503, 'FLOOR is unavailable.');
        const id = (params as { id?: string } | null)?.id;
        const rows = dispatcher.activeRequests().filter(row => id === undefined || row.request.id === id);
        if (id !== undefined && rows.length === 0) throw new SubmissionError(404, 'Unknown active request.');
        return rows.map(({ request, status, runId }) => ({ id: request.id, root: request.rootAgent,
          priority: request.priority, status, runId, title: request.prompt.trim().replace(/\s+/g, ' ').slice(0, 180) }));
      },
    });
    console.log('refAInery FLOOR: coordinator started in headless mode');
  } catch (error) {
    await dispatcher.stop();
    throw error;
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'FLOOR startup failed.');
  process.exitCode = 1;
});
