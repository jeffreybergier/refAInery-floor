import { mkdir } from 'node:fs/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { Store, identity } from '../../source/backend/storage.ts';
import { AgentWorkflow } from '../../source/backend/agent-workflow.ts';
import { enqueue } from '../../source/backend/workflow.ts';
import { captureSession } from '../../source/backend/sessions.ts';

/** Current saved-run contract; no live tools or model calls. */
export const currentConfiguration = () => ({ schemaVersion: 3, id: identity('config'), rootAgent: 'orchestrator',
  agents: ['orchestrator', 'implementer', 'tester', 'specialist'].map(id => ({
    schemaVersion: 3, id, name: id[0].toUpperCase() + id.slice(1),
    instructions: `Synthetic ${id} instructions. Do not execute tools or contact services; this is a saved UI fixture.`,
    availableTools: ['get_goal', 'update_goal', 'spawn_agent', 'read', 'write', 'edit', 'bash'],
    allowedAgents: ['orchestrator', 'implementer', 'tester', 'specialist'], allowedSkills: [],
    prompts: Object.fromEntries(['firstPrompt', 'firstReply', 'finalAnswer', 'spawnFinished']
      .map(name => [name, { text: '', tools: [] }])),
    sources: [{ reference: `config:${id}`, sha256: 'a'.repeat(64) }],
  })), skills: [], extensions: [], runtime: { schemaVersion: 1, maxInferenceCalls: 0, promptTimeoutMs: 0 },
  sdkVersion: '1.5.0', toolCatalogVersion: 'refainery-tools-v14',
  models: [{ id: 'default', provider: 'faux', modelId: 'offline-ui-fixture', contextWindow: 250000 }] });

export async function currentJsonlFixture(root, content = 'Fixture request') {
  const store = new Store(root);
  const request = await enqueue(store, content, 'orchestrator');
  const flow = new AgentWorkflow(store, request, currentConfiguration());
  await flow.save();
  await mkdir(store.path(flow.prefix, 'sessions'), { recursive: true });
  const manager = SessionManager.create(root, store.path(flow.prefix, 'sessions'));
  manager.setSessionFile(store.path(flow.prefix, 'sessions/agent-001-001.jsonl'));
  const session = { sessionManager: manager, sessionFile: manager.getSessionFile(), sessionId: manager.getSessionId() };
  await flow.startSession(flow.state.rootAgentId, session.sessionId, 'sessions/agent-001-001.jsonl');
  const userId = manager.appendMessage({ role: 'user', content, timestamp: Date.now() });
  async function publish() {
    const record = await captureSession(store, flow.prefix, session);
    await flow.recordSession(record); return record;
  }
  await publish();
  return { store, flow, request, manager, session, userId, publish };
}
