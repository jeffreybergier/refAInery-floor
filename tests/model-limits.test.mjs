import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testConfiguration, testWorkflow, boundAgent } from './helpers/catalog.mjs';
import { fixtureGuidance } from './helpers/guidance.mjs';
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
    if (role === 'orchestrator') {
      const call = requests[0].messages.find(m => m.role === 'assistant' && m.tool_calls?.some(c => c.function.name === 'get_goal'));
      assert.ok(call, 'the real OpenRouter adapter preserves the seeded assistant tool call');
      const result = requests[0].messages.find(m => m.role === 'tool' && m.tool_call_id === call.tool_calls[0].id);
      assert.ok(result, 'the wire result has the matching normalized tool-call ID');
      assert.match(JSON.stringify(result.content), /Output-limit regression/);
    }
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
const nearLimitUsage = { prompt_tokens: 27000, completion_tokens: 2000, total_tokens: 29000 };
const usefulWork = 'Useful work progress. '.repeat(4500);
const toolDelta = (name, args, content = '') => ({ role: 'assistant', content, tool_calls: [{ index: 0,
  id: `call-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

for (const initialStop of ['tool_calls']) {
  test(`Pi threshold after ${initialStop} delivers one persisted instruction and a real worker handoff`, async t => {
    const { agent, flow, store, config } = await setup(t, 'subagent', { contextWindow: 32768, compactionReserveTokens: 4096 });
    await startWorker(flow, agent);
    const requests = [], original = agent.session.agent.streamFunction;
    const handover = '# Handover\n' + 'Preserved work and next steps. '.repeat(500);
    agent.session.agent.streamFunction = (model, context, options) => original(model, context, {
      ...options,
      fetch: async (_url, init) => {
        const payload = JSON.parse(init.body);
        requests.push(payload);
        assert.equal('max_tokens' in payload || 'max_completion_tokens' in payload, false);
        if (requests.length === 1) return completion(initialStop === 'stop'
          ? { role: 'assistant', content: usefulWork }
          : toolDelta('skill_list', {}, usefulWork), initialStop, nearLimitUsage);
        assert.equal(requests.length, 2, 'no compaction/repeated handoff inference');
        assert.deepEqual((payload.tools ?? []).map(tool => tool.function.name), []);
        assert(payload.messages.some(message => ['developer', 'system'].includes(message.role)
          && JSON.stringify(message.content).includes('Your conversation is near its context limit.')));
        return completion({ role: 'assistant', content: handover }, 'stop', nearLimitUsage);
      },
    });
    const reply = await agent.prompt('Work until a handoff is needed.');
    await flow.settle(flow.state.activeAgentId, reply.text, reply.stopReason);
    assert.equal(requests.length, 2);
    const attempt = flow.state.agents[1].sessions[0];
    assert.equal(attempt.stopReason, 'context-limit');
    assert.equal(flow.readDocument(attempt.handover), handover);
    const entries = agent.session.sessionManager.getEntries();
    assert.equal(entries.filter(e => e.type === 'custom' && e.customType === 'refainery-context-handback').length, 1);
    assert.equal(entries.filter(e => e.type === 'message' && e.message.role === 'system'
      && e.message.content === fixtureGuidance.legacy.contextHandback).length, 1);
    assert.equal(entries.some(e => ['compaction', 'context_edit'].includes(e.type)), false);
    const reloaded = await loadRun(store, flow.state.runId);
    const publication = reloaded.sessions.find(s => s.sessionId === agent.sessionId);
    const native = await readSession(store, flow.prefix, publication);
    assert(native.entries.some(e => e.type === 'message' && e.message.content === fixtureGuidance.legacy.contextHandback));
  });
}

test('Pi handoff also works below the old 250K requirement and its default retained-tail size', async t => {
  const { agent, flow } = await setup(t, 'subagent', { contextWindow: 8192, compactionReserveTokens: 1024 });
  await startWorker(flow, agent);
  const original = agent.session.agent.streamFunction;
  const usage = { prompt_tokens: 7000, completion_tokens: 300, total_tokens: 7300 };
  let calls = 0;
  agent.session.agent.streamFunction = (model, context, options) => original(model, context, {
    ...options, fetch: async () => {
      if (++calls === 1) return completion(toolDelta('skill_list', {}), 'tool_calls', usage);
      assert.equal(calls, 2);
      assert.deepEqual(agent.session.getActiveToolNames(), []);
      return completion({ role: 'assistant', content: 'Small-model handoff' }, 'stop', usage);
    },
  });
  const reply = await agent.prompt('Work.');
  await flow.settle(flow.state.activeAgentId, reply.text, reply.stopReason);
  assert.equal(flow.state.agents[1].sessions[0].stopReason, 'context-limit');
  assert.equal(agent.session.sessionManager.getEntries().filter(e => e.customType === 'refainery-context-handback').length, 1);
});

test('cancellation during the handoff does not retry or manufacture an accepted handover', async t => {
  const { agent, flow } = await setup(t, 'subagent', { contextWindow: 32768, compactionReserveTokens: 4096 });
  await startWorker(flow, agent);
  const original = agent.session.agent.streamFunction;
  let calls = 0;
  agent.session.agent.streamFunction = (model, context, options) => original(model, context, {
    ...options, fetch: async () => {
      if (++calls === 1) return completion(toolDelta('skill_list', {}, usefulWork), 'tool_calls', nearLimitUsage);
      assert.equal(calls, 2);
      agent.session.agent.abort();
      throw new DOMException('Aborted', 'AbortError');
    },
  });
  await assert.rejects(agent.prompt('Work.'), /Pi turn did not finish successfully/);
  assert.equal(calls, 2);
  assert.equal(flow.state.agents[1].sessions[0].handover, null);
  const entries = agent.session.sessionManager.getEntries();
  assert.equal(entries.filter(e => e.customType === 'refainery-context-handback').length, 1);
  assert.equal(entries.some(e => ['compaction', 'context_edit'].includes(e.type)), false);
});

test('handoff mode rejects tool calls without reissuing the reminder', async t => {
  const { agent, flow } = await setup(t, 'subagent', { contextWindow: 32768, compactionReserveTokens: 4096 });
  await startWorker(flow, agent);
  let calls = 0;
  const original = agent.session.agent.streamFunction;
  agent.session.agent.streamFunction = (model, context, options) => original(model, context, {
    ...options,
    fetch: async () => {
      if (++calls === 1) return completion(toolDelta('skill_list', {}, usefulWork), 'tool_calls', nearLimitUsage);
      assert(calls <= 3);
      if (calls === 2) return completion(toolDelta('skill_list', {}), 'tool_calls', nearLimitUsage);
      return completion({ role: 'assistant', content: 'Handoff' }, 'stop', nearLimitUsage);
    },
  });
  const reply = await agent.prompt('Work.');
  await flow.settle(flow.state.activeAgentId, reply.text, reply.stopReason);
  assert.equal(calls, 3);
  assert.equal(flow.state.agents[1].sessions[0].stopReason, 'context-limit');
  const entries = agent.session.sessionManager.getEntries();
  assert.equal(entries.filter(e => e.customType === 'refainery-context-handback').length, 1);
  assert.equal(entries.some(e => e.type === 'compaction'), false);
});

test('a clean final handover is not followed by another threshold reminder', async t => {
  const { agent, flow } = await setup(t, 'subagent', { contextWindow: 32768, compactionReserveTokens: 4096 });
  await startWorker(flow, agent);
  const original = agent.session.agent.streamFunction;
  let calls = 0;
  agent.session.agent.streamFunction = (model, context, options) => original(model, context, {
    ...options, fetch: async () => {
      assert.equal(++calls, 1);
      return completion({ role: 'assistant', content: usefulWork }, 'stop', nearLimitUsage);
    },
  });
  const reply = await agent.prompt('Work.');
  await flow.settle(flow.state.activeAgentId, reply.text, reply.stopReason);
  assert.equal(flow.state.agents[1].sessions[0].stopReason, 'final-response');
  assert.equal(agent.session.sessionManager.getEntries().some(e => e.type === 'compaction' || e.customType === 'refainery-context-handback'), false);
});

test('orchestrator threshold produces one tool-free handover without changing the goal', async t => {
  const { agent, flow, config } = await setup(t, 'orchestrator', { contextWindow: 32768, compactionReserveTokens: 4096 });
  const original = agent.session.agent.streamFunction;
  let calls = 0;
  agent.session.agent.streamFunction = (model, context, options) => original(model, context, {
    ...options, fetch: async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (++calls === 1) return completion({ role: 'assistant', content: usefulWork }, 'stop', nearLimitUsage);
      assert.equal(calls, 2);
      assert.deepEqual(payload.tools ?? [], []);
      assert(payload.messages.some(m => ['system', 'developer'].includes(m.role) &&
        JSON.stringify(m.content).includes('A fresh conversation')));
      return completion({ role: 'assistant', content: 'Preserve the plan; verify the outstanding build.' }, 'stop', nearLimitUsage);
    },
  });
  assert.deepEqual(await agent.prompt('Work.'), {
    text: 'Preserve the plan; verify the outstanding build.', stopReason: 'context-limit',
  });
  assert.equal(flow.state.goal.status, 'active');
  assert.equal(flow.state.pendingAction, null);
  const entries = agent.session.sessionManager.getEntries();
  assert.equal(entries.filter(e => e.customType === 'refainery-context-handback').length, 1);
  assert(entries.some(e => e.message?.content === fixtureGuidance.legacy.contextHandback));
  assert.equal(entries.some(e => ['compaction', 'context_edit'].includes(e.type)), false);
});

test('provider overflow errors preserve the failed attempt without compaction or omission/retry', async t => {
  const { agent } = await setup(t, 'subagent', { contextWindow: 32768, compactionReserveTokens: 4096 });
  const original = agent.session.agent.streamFunction;
  let calls = 0;
  agent.session.agent.streamFunction = (model, context, options) => original(model, context, {
    ...options, fetch: async () => {
      assert.equal(++calls, 1);
      return Response.json({ error: { message: 'maximum context length exceeded', type: 'invalid_request_error', code: 'context_length_exceeded' } }, { status: 400 });
    },
  });
  await assert.rejects(agent.prompt('Work.'), /Pi turn did not finish successfully/);
  const entries = agent.session.sessionManager.getEntries();
  assert(entries.some(e => e.message?.stopReason === 'error'));
  assert.equal(entries.some(e => ['compaction', 'context_edit'].includes(e.type)), false);
});
