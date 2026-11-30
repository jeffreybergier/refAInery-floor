import { Store, identity, now, requestIdentity } from '../../source/backend/storage.ts';
import { AgentWorkflow } from '../../source/backend/agent-workflow.ts';
import { digest } from '../../source/backend/journal.ts';
import { emptyPrompts } from '../../source/backend/lifecycle-tools.ts';
import { fixtureGuidance } from './guidance.mjs';

export async function fixtureRequest(store, prompt, rootAgent = 'orchestrator') {
  const request = { schemaVersion: 2, id: requestIdentity(), prompt, rootAgent, source: 'fixture',
    priority: 'user-initiated', receivedAt: now() };
  await store.save(`requests/${request.id}.json`, request);
  return request;
}

/** Write the same storage contract as Pi; never launch a model in viewer tests. */
export const currentConfiguration = () => ({ schemaVersion: 3, id: identity('config'), rootAgent: 'orchestrator',
  agents: ['orchestrator', 'implementer', 'tester', 'specialist'].map(id => ({
    schemaVersion: 3, id, name: id[0].toUpperCase() + id.slice(1),
    instructions: `Synthetic ${id} instructions. Do not execute tools or contact services; this is a saved UI fixture.`,
    availableTools: ['get_goal', 'update_goal', 'spawn_agent', 'read', 'write', 'edit', 'bash'],
    allowedAgents: ['orchestrator', 'implementer', 'tester', 'specialist'], allowedSkills: [],
    prompts: emptyPrompts(), sources: [{ reference: `config:${id}`, sha256: 'a'.repeat(64) }],
  })), skills: [], guidance: fixtureGuidance, extensions: [], runtime: { schemaVersion: 1, promptTimeoutMs: 0 },
  piVersion: '1.7.0', toolCatalogVersion: 'refainery-tools-v14',
  models: [{ id: 'default', provider: 'fixture', modelId: 'offline-ui-fixture', contextWindow: 250000, reasoning: false, input: ['text'] }] });

export function fixtureSession(store, flow, path, cwd = flow.workspace) {
  const sessionId = identity('session'), sessionFile = store.path(flow.prefix, path);
  const header = { type: 'session', version: 3, id: sessionId, timestamp: now(), cwd };
  const entries = [];
  let leafId = null;
  function append(type, data) {
    const id = identity('entry');
    entries.push({ type, id, parentId: leafId, timestamp: now(), ...data });
    return (leafId = id);
  }
  const manager = {
    getSessionId: () => sessionId,
    appendMessage: message => append('message', { message }),
    appendCustomEntry: (customType, data) => append('custom', { customType, data }),
    appendCustomMessageEntry: (customType, content, display, details) => append('custom_message', { customType, content, display, details }),
    appendModelChange: (provider, modelId) => append('model_change', { provider, modelId }),
    appendThinkingLevelChange: thinkingLevel => append('thinking_level_change', { thinkingLevel }),
    appendUsage: (operation, provider, modelId, usage, description) => append('usage', { operation, provider, modelId, usage, description }),
    appendLabelChange: (targetId, label) => append('label', { targetId, label }),
    appendSessionInfo: name => append('session_info', { name }),
    appendContextEdit: (targetId, replacement) => append('context_edit', { targetId, replacement }),
    appendCompaction: (summary, firstKeptEntryId, tokensBefore) => append('compaction', { summary, firstKeptEntryId, tokensBefore }),
    branch: id => { leafId = id; },
    branchWithSummary: (id, summary) => { leafId = id; return append('branch_summary', { fromId: id, summary }); },
  };
  async function publish() {
    const bytes = Buffer.from([header, ...entries].map(record => JSON.stringify(record)).join('\n') + '\n');
    const publication = { path, sessionId, leafId, bytes: bytes.length, entries: entries.length, sha256: digest(bytes) };
    await store.replaceDocument(`${flow.prefix}/${path}`, bytes);
    await flow.recordSession(publication);
    return publication;
  }
  return { manager, session: { sessionId, sessionFile }, publish };
}

export async function currentJsonlFixture(root, content = 'Fixture request') {
  const store = new Store(root);
  const request = await fixtureRequest(store, content);
  const flow = new AgentWorkflow(store, request, currentConfiguration());
  await flow.save();
  const path = 'sessions/agent-001-001.jsonl';
  const { manager, session, publish } = fixtureSession(store, flow, path);
  await flow.startSession(flow.state.rootAgentId, session.sessionId, path);
  const userId = manager.appendMessage({ role: 'user', content, timestamp: Date.now() });
  await publish();
  return { store, flow, request, manager, session, userId, publish };
}
