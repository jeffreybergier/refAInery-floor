import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { loadConfiguration } from '../source/backend/config.ts';
import { PiAdapter, exportSession } from '../source/backend/pi.ts';
import { Store } from '../source/backend/storage.ts';
import { readJournal } from '../source/backend/journal.ts';
import { Workflow, enqueue } from '../source/backend/workflow.ts';
const calls = async (store, flow) => (await readJournal(store, flow.prefix)).entries
  .filter(e => e.type === 'inference' && e.data.revision === 2).map(e => e.data);
const objective = 'Original goal with literal {{ GOAL }} and $&.\n';
const plainText = message => typeof message.content === 'string' ? message.content
  : message.content.filter(part => part.type === 'text').map(part => part.text).join('');

async function setup(t, role, text, responses, maxCalls = 0, promptTimeoutMs = 0) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-prompt-slots-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root), config = await loadConfiguration(root);
  const personality = config.personalities.find(p => p.role === role);
  personality.resolvedPrompts = { ...personality.resolvedPrompts, ...text };
  const flow = new Workflow(store, await enqueue(store, objective), {
    ...config, id: 'config-test', models: [{ id: 'default', provider: 'faux', modelId: 'test', contextWindow: 250000 }],
    orchestratorModel: 'default',
  });
  await flow.save();
  for (const extension of config.extensions) await store.document(`${flow.prefix}/config/extensions/${extension.name}.ts`, extension.code);
  const workspace = store.path(flow.prefix, 'workspace');
  await mkdir(workspace, { recursive: true });
  const contexts = [];
  const scripted = { bind(faux) {
    faux.setResponses(responses.map((response, i) => context => {
      contexts.push(structuredClone(context));
      return fauxAssistantMessage(response.tool
        ? [fauxToolCall(response.tool, response.arguments, { id: `call-${i}` })]
        : [fauxText(response.text ?? 'Model reply')], {
        stopReason: response.stopReason ?? (response.tool ? 'toolUse' : 'stop'),
        ...(response.errorMessage ? { errorMessage: response.errorMessage } : {}),
      });
    }));
  } };
  const registry = {
    current: { models: [{ id: 'test', context_length: 250000, supported_parameters: ['tools'] }] },
    reference: () => ({ registrySnapshotId: null, registryFreshness: 'fresh' }),
  };
  const adapter = new PiAdapter(store, flow, registry, 'test', '', workspace, maxCalls, scripted, promptTimeoutMs);
  await adapter.initialize();
  const agent = await adapter.create(personality);
  if (role === 'orchestrator') {
    flow.state.orchestrator.sessionId = agent.sessionId;
    flow.state.orchestrator.sessionPath = agent.path;
    await flow.beginTurn();
  }
  t.after(() => agent.session.dispose());
  return { agent, adapter, store, flow, contexts };
}

for (const role of ['orchestrator', 'subagent']) {
  for (const timeout of [0, 25]) {
    test(`${role}: prompt timeout ${timeout} controls the phase deadline`, async t => {
      const { agent } = await setup(t, role, { finalAnswer: '' }, [], 0, timeout);
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const abort = t.mock.method(agent.session.agent, 'abort', () => {});
      t.mock.method(agent.session, 'prompt', async () => { t.mock.timers.tick(timeout || 180001); });
      if (timeout) {
        await assert.rejects(agent.prompt('Task'), /Run halted/);
        assert.equal(abort.mock.callCount(), 1);
      } else {
        await agent.prompt('Task');
        assert.equal(abort.mock.callCount(), 0);
      }
    });
  }
  for (const fails of [false, true]) {
    test(`${role}: prompt timer is cleared on ${fails ? 'failure' : 'success'}`, async t => {
      const { agent } = await setup(t, role, { finalAnswer: '' }, [], 0, 25);
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const abort = t.mock.method(agent.session.agent, 'abort', () => {});
      t.mock.method(agent.session, 'prompt', async () => { if (fails) throw new Error('Prompt failed'); });
      if (fails) await assert.rejects(agent.prompt('Task'), /Prompt failed/);
      else await agent.prompt('Task');
      t.mock.timers.tick(26);
      assert.equal(abort.mock.callCount(), 0);
    });
  }
  test(`${role}: firstReply remains one persisted assistant seed, not inference usage`, async t => {
    const seed = `Seeded ${role} reply`;
    const { agent, store, flow, contexts } = await setup(t, role, { firstReply: seed, finalAnswer: '' }, [{}, {}]);
    await agent.prompt('Initial task');
    await agent.prompt('Next round');
    assert.equal(contexts[1].messages.filter(m => m.role === 'assistant' && plainText(m) === seed).length, 1);
    const restored = SessionManager.open(agent.session.sessionFile).buildSessionContext().messages;
    const seeds = restored.filter(m => m.role === 'assistant' && m.model === 'firstReply');
    assert.equal(seeds.length, 1);
    assert.equal(seeds[0].provider, 'refainery');
    assert.equal(seeds[0].usage.totalTokens, 0);
    assert.equal((await calls(store, flow)).length, 2);
    const exported = await exportSession(store, flow.prefix, agent.session, role);
    assert.equal(exported.state, 'saved');
  });
}

for (const firstReply of ['', 'Optional assistant seed']) {
  test(`initial get_goal is a real, paired, persisted exchange even with firstReply=${JSON.stringify(firstReply)}`, async t => {
    const { agent, store, flow, contexts } = await setup(t, 'orchestrator', { firstReply, finalAnswer: '' }, [{}, {}]);
    await agent.prompt('Start');
    const first = contexts[0].messages.filter(m => m.role !== 'system');
    const result = first.at(-1), call = first.at(-2);
    assert.equal(call.role, 'assistant');
    assert.equal(call.stopReason, 'toolUse');
    assert.deepEqual(call.content, [{ type: 'toolCall', name: 'get_goal', arguments: {}, id: result.toolCallId }]);
    assert.equal(call.model, 'seeded-get-goal');
    assert.equal(call.usage.totalTokens, 0);
    assert.equal(result.role, 'toolResult');
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0].text), { objective, status: 'active' });
    assert.equal(result.details.source, 'harness-startup');
    await agent.prompt('Review a handover');
    const restored = SessionManager.open(agent.session.sessionFile).buildSessionContext().messages;
    assert.equal(restored.filter(m => m.role === 'toolResult' && m.toolName === 'get_goal').length, 1);
    assert.equal(agent.session.sessionManager.getEntries().filter(e => e.customType === 'refainery-seeded-get-goal').length, 1);
    assert.equal((await calls(store, flow)).length, 2);
    const exported = await exportSession(store, flow.prefix, agent.session, 'seed');
    const html = await readFile(store.path(flow.prefix, exported.path), 'utf8');
    const encoded = html.match(/<script id="session-data" type="application\/json">\s*([A-Za-z0-9+/=]+)\s*<\/script>/)[1];
    const entries = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')).entries;
    assert.equal(entries.filter(e => e.message?.model === 'seeded-get-goal').length, 1);
  });
}

test('workers return ordinary final handovers, without goal seeds or completion reminders', async t => {
  const { agent, contexts } = await setup(t, 'subagent', { firstReply: '', finalAnswer: 'Reminder' }, [{ text: 'Verified X; Y remains blocked.' }]);
  const reply = await agent.prompt('Task');
  assert.deepEqual(reply, { text: 'Verified X; Y remains blocked.', stopReason: 'final-response' });
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].messages.some(m => m.role === 'toolResult'), false);
});

test('empty worker responses receive one reminder, never a manufactured handover', async t => {
  const { agent, contexts } = await setup(t, 'subagent', { firstReply: '', finalAnswer: 'Return your handover' }, [{ text: '' }, { text: '' }]);
  assert.equal((await agent.prompt('Task')).text, '');
  assert.equal(contexts.length, 2);
  assert.equal(plainText(contexts[1].messages.at(-1)), 'Return your handover');
});

test('active goals continue across text-only stops; update_goal is followed by a final response', async t => {
  const { agent, flow, contexts } = await setup(t, 'orchestrator', { firstReply: '', finalAnswer: 'Continue the active goal' }, [
    { text: 'Thinking about the work' }, { text: 'More work remains' },
    { tool: 'update_goal', arguments: { status: 'complete' } }, { text: 'Verified and complete.' },
  ]);
  assert.equal((await agent.prompt('Task')).text, 'Verified and complete.');
  assert.equal(contexts.length, 4);
  assert.equal(flow.state.goal.status, 'complete');
  assert.deepEqual(agent.session.getActiveToolNames(), []);
  assert.equal(flow.state.status, 'running', 'goal update alone is not durable run finalization');
});

for (const stopReason of ['error', 'aborted', 'length']) {
  test(`final responses never retry ${stopReason}`, async t => {
    const { agent, contexts } = await setup(t, 'orchestrator', { firstReply: '', finalAnswer: 'Reminder' }, [
      { stopReason, errorMessage: 'Unsuccessful response' },
    ]);
    await assert.rejects(agent.prompt('Initial task'), /did not finish successfully/);
    assert.equal(contexts.length, 1);
  });
}

test('unlimited inference permits more than 15 calls without reseeding the goal', async t => {
  const { agent, contexts } = await setup(t, 'orchestrator', { firstReply: '', finalAnswer: '' }, Array.from({ length: 17 }, () => ({})));
  for (let i = 0; i < 17; i++) await agent.prompt(`Round ${i}`);
  assert.equal(contexts.length, 17);
});

test('positive inference limit includes continuations but not the seeded exchange', async t => {
  const { agent, contexts, store, flow } = await setup(t, 'orchestrator', { firstReply: '', finalAnswer: 'Continue' }, [{}, {}, {}], 2);
  await assert.rejects(agent.prompt('Task'), /did not finish successfully|budget/);
  assert.equal(contexts.length, 2);
  assert.equal((await calls(store, flow)).length, 2);
});

test('unlimited inference does not bypass a halted run', async t => {
  const { agent, adapter, contexts } = await setup(t, 'orchestrator', { firstReply: '', finalAnswer: '' }, [{}]);
  adapter.fatal = true;
  await assert.rejects(agent.prompt('Halted'), /Run halted/);
  assert.equal(contexts.length, 0);
});
