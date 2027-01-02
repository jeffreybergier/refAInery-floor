import { randomUUID } from 'node:crypto';
import type { AgentConfiguration } from './agent-config.ts';
import { AgentWorkflow } from './agent-workflow.ts';
import { CoordinatorState } from './coordinator-state.ts';
import type { HostPi } from './host-models.ts';
import { HostAdapter, WorkerConfigurationError, workerDefinition } from './host-runner.ts';
import { modelBinding, type FrozenModel } from './models.ts';
import { ProviderScheduler } from './scheduler.ts';

export class IntakePreflightError extends Error {
  readonly status: 400 | 503;
  constructor(status: 400 | 503, message: string) { super(message); this.status = status; }
}

// Probe processes are short-lived but still load Pi. Do not turn simultaneous
// submissions into an unbounded fan-out or borrow seats from existing jobs.
const probes = new ProviderScheduler({ preflight: 1 });

// @relation(RF-SW-FLOOR-206, scope=range_start, role=Implementation)
export async function probeIntakeWorkers(snapshot: { pi: HostPi; agents: AgentConfiguration; models: FrozenModel[] },
  root: string, overrides: Record<string, string> | undefined, signal: AbortSignal) {
  const { pi, agents: config, models } = snapshot;
  const permit = probes.session({ requestId: randomUUID(), agentId: 'intake', provider: 'preflight', model: 'pi',
    priority: 'user-initiated' });
  try {
    await permit.acquire(signal);
    const delegated = new Set(config.agents.flatMap(agent => agent.allowedAgents));
    for (const agent of config.agents) {
      // A root may also be reached as a delegate through a configured cycle.
      for (const ownsGoal of agent.id === root && delegated.has(root) ? [true, false] : [agent.id === root]) {
        signal.throwIfAborted();
        const level = overrides?.[agent.id];
        const definition = workerDefinition({ ...agent, ...(level === undefined ? {} : { thinkingLevel: level }) }, ownsGoal);
        const { provider, model } = modelBinding(definition.model, pi.defaultModel);
        const db = CoordinatorState.memory();
        try {
          const { request } = db.submit({ prompt: 'FLOOR startup probe; never sent.', rootAgent: agent.id, source: 'preflight' });
          db.claim(request.id);
          const workflow = new AgentWorkflow(db, request, config, pi.defaultWorkingDirectory);
          const scheduler = new ProviderScheduler({ [provider]: 1 });
          const initialSlot = scheduler.session({ requestId: request.id, agentId: workflow.rootId, provider, model, priority: 'agent' });
          const adapter = new HostAdapter(pi, workflow, pi.defaultWorkingDirectory, { scheduler, initialSlot }, models);
          const worker = await adapter.create(definition, 'preflight', {
            instanceId: workflow.rootId, action: async () => { throw new Error('Intake preflight cannot run tools'); },
            reports: () => undefined, yielded: () => false,
          }, signal, true);
          await worker.close();
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          if (error instanceof WorkerConfigurationError) {
            throw new IntakePreflightError(400, `${agent.id}: ${error.diagnostic}.`);
          }
          throw new IntakePreflightError(503, `${agent.id}: Pi worker startup probe unavailable.`);
        } finally { db.close(); }
      }
    }
  } finally { permit.close(); }
}
// @relation(RF-SW-FLOOR-206, scope=range_end)
