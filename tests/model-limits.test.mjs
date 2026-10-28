import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfiguration } from '../source/backend/config.ts';
import { PiAdapter } from '../source/backend/pi.ts';
import { Store } from '../source/backend/storage.ts';
import { Workflow, enqueue } from '../source/backend/workflow.ts';

async function setup(t, role = 'orchestrator') {
  const root = await mkdtemp(join(tmpdir(), 'refainery-model-limits-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root), config = await loadConfiguration(root);
  const personality = config.personalities.find(p => p.role === role);
  personality.resolvedPrompts = { ...config.agentText[role], firstReply: '', finalAnswer: '' };
  const flow = new Workflow(store, await enqueue(store, 'Output-limit regression'), {
    ...config, id: 'config-test',
    models: [{ id: 'default', provider: 'openrouter', modelId: 'test', contextWindow: 250000 }],
    orchestratorModel: 'default',
  });
  await flow.save();
  for (const extension of config.extensions) {
    await store.document(`${flow.prefix}/config/extensions/${extension.name}.ts`, extension.code);
  }
  const workspace = store.path(flow.prefix, 'workspace');
  await mkdir(workspace, { recursive: true });
  const registry = {
    current: { models: [{ id: 'test', context_length: 300000, supported_parameters: ['tools'], pricing: {} }] },
    reference: () => ({ registrySnapshotId: null, registryFreshness: 'fresh' }),
  };
  const adapter = new PiAdapter(store, flow, registry, 'test', 'offline-test-key', { workspace, tools: () => [] });
  await adapter.initialize();
  const agent = await adapter.create(personality);
  if (role === 'orchestrator') {
    flow.state.orchestrator.sessionId = agent.sessionId;
    flow.state.orchestrator.sessionPath = agent.path;
    await flow.save();
  }
  t.after(() => agent.session.dispose());
  return { agent, flow };
}

function completion(delta, finishReason = 'stop') {
  const chunks = [
    { id: 'offline', object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason: null }] },
    { id: 'offline', object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: { prompt_tokens: 249000, completion_tokens: 6000, total_tokens: 255000 } },
  ];
  return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

for (const role of ['orchestrator', 'subagent']) {
  test(`${role}: real SDK payload has no output cap and high context does not force a stop`, async t => {
    const { agent } = await setup(t, role);
    assert.equal(agent.session.model.contextWindow, 300000);
    assert.equal(agent.session.settingsManager.getCompactionEnabled(), false);
    t.mock.method(agent.session, 'getContextUsage', () => ({ tokens: 249999, contextWindow: 300000, percent: 83 }));
    const requests = [];
    const longReply = 'Long response content. '.repeat(1500);
    const original = agent.session.agent.streamFunction;
    agent.session.agent.streamFunction = (model, context, options) => original(model, context, {
      ...options,
      // Even an SDK default or earlier hook must not reintroduce a wire cap.
      onPayload: payload => ({ ...payload, max_tokens: 2048, max_completion_tokens: 1024, max_output_tokens: 512, marker: 'preserved' }),
      fetch: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return completion({ role: 'assistant', content: longReply });
      },
    });
    await agent.prompt('Continue without compaction or an early handback.');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].marker, 'preserved');
    for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) assert.equal(field in requests[0], false);
    assert.equal(agent.session.messages.at(-1).content[0].text, longReply);
    assert.equal(agent.session.sessionManager.getEntries().some(e => e.type === 'compaction'), false);
    await agent.prompt('Another turn, still without compaction.');
    agent.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 0 } });
    const callsBeforeCompaction = requests.length;
    await assert.rejects(agent.session.compact(), /cancel/i);
    assert.equal(requests.length, callsBeforeCompaction, 'manual compaction must not call the provider');
    assert.equal(agent.session.sessionManager.getEntries().some(e => e.type === 'compaction'), false);
  });
}

test('long tool arguments survive the real provider adapter and reach the workflow intact', async t => {
  const { agent, flow } = await setup(t);
  await flow.beginTurn();
  const markdown = '# Large plan\n' + 'Detailed implementation instructions. '.repeat(1000);
  const original = agent.session.agent.streamFunction;
  let calls = 0;
  agent.session.agent.streamFunction = (model, context, options) => original(model, context, {
    ...options,
    fetch: async (_url, init) => {
      const payload = JSON.parse(init.body);
      assert.equal('max_tokens' in payload || 'max_completion_tokens' in payload, false);
      if (calls++ === 0) return completion({ role: 'assistant', tool_calls: [{ index: 0,
        id: 'large-plan', type: 'function', function: { name: 'update_plan', arguments: JSON.stringify({ markdown }) } }] }, 'tool_calls');
      return completion({ role: 'assistant', content: 'Plan saved.' });
    },
  });
  await agent.prompt('Save the plan.');
  assert.equal(calls, 2);
  assert.equal(flow.readDocument(flow.state.plan), markdown);
});
