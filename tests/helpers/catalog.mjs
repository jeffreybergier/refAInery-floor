import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { loadAgentConfiguration } from '../../source/backend/agent-config.ts';
import { AgentWorkflow } from '../../source/backend/agent-workflow.ts';
import { enqueue } from '../../source/backend/workflow.ts';
import { writeGuidance } from './guidance.mjs';

/** Explicit YAML catalog fixtures, never implicit runtime defaults. */
export async function writeCatalog(root) {
  await mkdir(join(root, 'agents'), { recursive: true });
  await writeGuidance(root);
  await writeFile(join(root, 'agents.json'), JSON.stringify({
    schemaVersion: 3, rootAgent: 'orchestrator', agents: ['orchestrator', 'worker'],
  }));
  await writeFile(join(root, 'agents', 'orchestrator.yaml'), stringify({
    schemaVersion: 3, id: 'orchestrator', name: 'Orchestrator', extends: 'builtin:agent',
    instructions: 'Offline orchestrator fixture.',
    availableTools: ['get_goal', 'update_goal', 'spawn_agent', 'agent_type_list',
      'read', 'write', 'edit', 'bash', 'skill_list', 'skill_read'],
    allowedAgents: ['worker'], allowedSkills: [],
  }));
  await writeFile(join(root, 'agents', 'worker.yaml'), stringify({
    schemaVersion: 3, id: 'worker', name: 'Worker', extends: 'builtin:agent',
    instructions: 'Offline worker fixture.',
    availableTools: ['get_goal', 'update_goal', 'read', 'write', 'edit', 'bash', 'skill_list', 'skill_read'],
    allowedAgents: [], allowedSkills: [],
  }));
}
export async function testConfiguration(root) {
  await writeCatalog(root);
  return loadAgentConfiguration(root);
}
export async function testWorkflow(store, config, objective, modelId = 'test', limits = { contextWindow: 250000 }) {
  const flow = new AgentWorkflow(store, await enqueue(store, objective, config.rootAgent), {
    ...config, id: 'config-test', models: [{ id: 'default', provider: 'faux', modelId, ...limits }],
  });
  await flow.save();
  for (const extension of config.extensions) {
    await store.document(`${flow.prefix}/config/extensions/${extension.name}.ts`, extension.code);
  }
  return flow;
}
export async function boundAgent(adapter, flow, definition, root = true) {
  if (!root) {
    const parentDefinition = flow.state.configuration.agents.find(a => a.id === flow.instance(flow.state.rootAgentId).agent);
    const parent = await boundAgent(adapter, flow, parentDefinition);
    parent.session.sessionManager.appendMessage({ role: 'user', content: 'Fixture delegation', timestamp: Date.now() });
    await adapter.persist(parent.session);
    await flow.action(flow.state.rootAgentId, parent.sessionId, 'fixture-spawn', 'spawn_agent', {
      kind: definition.id, title: 'Fixture assignment', goal: 'Do useful work',
    });
    await flow.dispatch();
    adapter.dispose(parent.session);
  }
  const id = flow.state.activeAgentId;
  const agent = await adapter.create(definition, id, {
    instanceId: id, allowedAgents: definition.allowedAgents, lifecycle: definition.prompts,
    action: (sessionId, callId, name, args) => flow.action(id, sessionId, callId, name, args),
    yielded: () => !!flow.state.pendingAction,
  });
  await flow.startSession(id, agent.sessionId, agent.path);
  return agent;
}
