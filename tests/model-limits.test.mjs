import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testConfiguration, testWorkflow, boundAgent } from './helpers/catalog.mjs';
import { PiAdapter } from '../source/backend/pi.ts';
import { Store } from '../source/backend/storage.ts';
import { loadRun } from '../source/backend/workflow.ts';
import { readSession } from '../source/backend/sessions.ts';
import { resolveOutputLimit } from '../source/backend/model-limits.ts';

test('output metadata uses only valid provider capacity and never invents a completion budget', () => {
  assert.equal(resolveOutputLimit(undefined, 60000), undefined);
  assert.equal(resolveOutputLimit(null, 60000), undefined);
  assert.equal(resolveOutputLimit(4096, 60000), 4096);
  assert.equal(resolveOutputLimit(100000, 60000), 60000);
  for (const value of [0, -1, '4096', 2.5, NaN, Infinity]) assert.throws(() => resolveOutputLimit(value, 60000));
});

async function setup(t, role = 'orchestrator', limits = { contextWindow: 300000 }) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-model-limits-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root), config = await testConfiguration(root);
  const personality = config.agents.find(p => p.id === (role === 'orchestrator' ? role : 'worker'));
  const flow = await testWorkflow(store, config, 'Output-limit regression', 'test', limits);
  const workspace = store.path(flow.prefix, 'workspace');
  await mkdir(workspace, { recursive: true });
  const registry = {
    current: { models: [{ id: 'test', context_length: 300000, supported_parameters: ['tools'], pricing: {} }] },
    reference: () => ({ registrySnapshotId: null, registryFreshness: 'fresh' }),
  };
  const adapter = new PiAdapter(store, flow, registry, 'test', 'offline-test-key', workspace);
  await adapter.initialize();
  const agent = await boundAgent(adapter, flow, personality, role === 'orchestrator');
  t.after(() => agent.session.dispose());
  return { agent, flow, store, config };
}

function completion(delta, finishReason = 'stop', usage = { prompt_tokens: 249000, completion_tokens: 6000, total_tokens: 255000 }) {
  const chunks = [
    { id: 'offline', object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason: null }] },
    { id: 'offline', object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage },
  ];
  return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

for (const role of ['orchestrator', 'subagent']) {
  test(`${role}: real SDK payload has no output cap and context below Pi's threshold does not force a stop`, async t => {
    const { agent } = await setup(t, role);
    assert.equal(agent.session.model.contextWindow, 300000);
    assert.equal(agent.session.settingsManager.getCompactionEnabled(), true);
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
    assert.equal(agent.session.sessionManager.getEntries().some(e => e.type === 'compaction'), false);
  });
}

test('long tool arguments survive the real provider adapter and reach the workflow intact', async t => {
  const { agent, flow } = await setup(t);
  const markdown = '# Large assignment\n' + 'Detailed implementation instructions. '.repeat(1000);
  const original = agent.session.agent.streamFunction;
  let calls = 0;
  agent.session.agent.streamFunction = (model, context, options) => original(model, context, {
    ...options,
    fetch: async (_url, init) => {
      const payload = JSON.parse(init.body);
      assert.equal('max_tokens' in payload || 'max_completion_tokens' in payload, false);
      if (calls++ === 0) return completion({ role: 'assistant', tool_calls: [{ index: 0,
        id: 'large-task', type: 'function', function: { name: 'spawn_agent', arguments: JSON.stringify({ kind: 'worker', title: 'Large task', goal: markdown }) } }] }, 'tool_calls');
      return completion({ role: 'assistant', content: 'Task saved.' });
    },
  });
  await agent.prompt('Delegate the task.');
  assert.equal(calls, 1);
  assert.equal(flow.state.agents[1].assignment, markdown);
});

async function startWorker(flow, agent) {
  assert.equal(flow.state.agents[1].sessions[0].sessionId, agent.sessionId);
}
test('provider errors preserve the failed attempt without compaction or omission/retry', async t => {
  const { agent } = await setup(t, 'subagent', { contextWindow: 32768, compactionReserveTokens: 4096 });
  const original = agent.session.agent.streamFunction;
  let calls = 0;
  agent.session.agent.streamFunction = (model, context, options) => original(model, context, {
    ...options, fetch: async () => {
      assert.equal(++calls, 1);
      return Response.json({ error: { message: 'upstream exploded', type: 'invalid_request_error' } }, { status: 400 });
    },
  });
  await assert.rejects(agent.prompt('Work.'), /Pi turn did not finish successfully/);
  const entries = agent.session.sessionManager.getEntries();
  assert(entries.some(e => e.message?.stopReason === 'error'));
  assert.equal(entries.some(e => ['compaction', 'context_edit'].includes(e.type)), false);
});
