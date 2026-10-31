import { mkdir } from 'node:fs/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { Store } from '../../source/backend/storage.ts';
import { Workflow, enqueue } from '../../source/backend/workflow.ts';
import { captureSession } from '../../source/backend/sessions.ts';

export async function jsonlFixture(root, content = 'Fixture request') {
  const store = new Store(root);
  const request = await enqueue(store, content);
  const configuration = { id: 'config-fixture', personalities: [], extensions: [], sdkVersion: '1.4.0',
    toolCatalogVersion: 'refainery-tools-v3', models: [{ id: 'default', provider: 'faux', modelId: 'fixture', contextWindow: 250000 }], orchestratorModel: 'default' };
  const flow = new Workflow(store, request, configuration);
  // This fixture represents a historical v3 tool-catalog run.
  flow.state.plan = null; flow.state.plans = [];
  await mkdir(store.path(flow.prefix, 'sessions'), { recursive: true });
  const manager = SessionManager.create(root, store.path(flow.prefix, 'sessions'));
  manager.setSessionFile(store.path(flow.prefix, 'sessions/orchestrator.jsonl'));
  const session = { sessionManager: manager, sessionFile: manager.getSessionFile(), sessionId: manager.getSessionId() };
  flow.state.orchestrator.sessionId = session.sessionId;
  flow.state.orchestrator.sessionPath = 'sessions/orchestrator.jsonl';
  await flow.save();
  const userId = manager.appendMessage({ role: 'user', content, timestamp: Date.now() });
  async function publish() { const record = await captureSession(store, flow.prefix, session); await flow.recordSession(record); return record; }
  await publish();
  return { store, flow, manager, session, userId, publish };
}
export function assistant(content, stopReason = 'stop') {
  return { role: 'assistant', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
    api: 'faux', provider: 'faux', model: 'fixture', stopReason, timestamp: Date.now(),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
