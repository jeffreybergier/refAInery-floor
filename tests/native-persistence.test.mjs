import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { loadConfiguration } from '../source/backend/config.ts';
import { Store } from '../source/backend/storage.ts';
import { Workflow, enqueue, loadRun } from '../source/backend/workflow.ts';
import { PiAdapter } from '../source/backend/pi.ts';
import { readSession } from '../source/backend/sessions.ts';
import { readJournal } from '../source/backend/journal.ts';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-native-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = await loadConfiguration(root), store = new Store(root);
  config.agentText.orchestrator.firstReply = ''; config.agentText.orchestrator.finalAnswer = '';
  const flow = new Workflow(store, await enqueue(store, 'Offline live persistence'), {
    ...config, id: 'config-live', models: [{ id: 'default', provider: 'faux', modelId: 'probe', contextWindow: 250000 }], orchestratorModel: 'default',
  });
  await flow.save();
  for (const extension of config.extensions) await store.document(`${flow.prefix}/config/extensions/${extension.name}.ts`, extension.code);
  const workspace = store.path('workspaces', flow.state.requestId); await mkdir(workspace, { recursive: true });
  let modelCalls = 0;
  const responses = [
    fauxAssistantMessage([fauxText('Reading the goal.'), fauxToolCall('get_goal', {}, { id: 'goal-probe' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('Finished the second turn.')], { stopReason: 'stop' }),
  ];
  const scripted = { bind(faux) { faux.setResponses(responses.map(message => () => { modelCalls++; return message; })); } };
  const registry = { current: { models: [{ id: 'probe', context_length: 250000, supported_parameters: ['tools'] }] }, reference: () => ({ registrySnapshotId: null, registryFreshness: 'fresh' }) };
  const adapter = new PiAdapter(store, flow, registry, 'probe', '', workspace, 0, scripted);
  await adapter.initialize();
  const agent = await adapter.create(config.personalities.find(p => p.role === 'orchestrator'));
  t.after(() => agent.session.dispose());
  flow.state.orchestrator.sessionId = agent.sessionId; flow.state.orchestrator.sessionPath = agent.path;
  await flow.save(); await flow.beginTurn();
  return { flow, store, agent, adapter, calls: () => modelCalls };
}

test('real Pi turn publication is awaited and readable while the overall prompt is still running', async t => {
  const { flow, store, agent, calls } = await setup(t);
  const reached = Promise.withResolvers(), gate = Promise.withResolvers();
  let first = true, publicBeforePersistence = false;
  agent.session.subscribe(event => {
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      publicBeforePersistence = !agent.session.sessionManager.getEntries().some(e => e.type === 'message' && e.message === event.message);
    }
  });
  agent.session.agent.subscribe(async event => {
    if (event.type === 'turn_end' && first) { first = false; reached.resolve(); await gate.promise; }
  });
  const prompt = agent.prompt('Read the goal and then answer.');
  try {
    await reached.promise;
    assert.equal(calls(), 1); assert.equal(publicBeforePersistence, true);
    const saved = await loadRun(store, flow.state.runId);
    assert.equal(saved.state.status, 'running'); assert.equal(saved.state.orchestrator.transcript.state, 'not-due');
    const transcript = await readSession(store, flow.prefix, saved.sessions[0]);
    assert(transcript.entries.some(e => e.message?.role === 'toolResult' && e.message.toolName === 'get_goal'));
    assert.deepEqual(saved.documents, []);
    assert.equal(saved.inferences[0].revision, 2);
    assert(!transcript.entries.some(e => e.message?.content?.some?.(b => b.text === 'Finished the second turn.')));
  } finally { gate.resolve(); await prompt; }
  assert.equal(calls(), 2);
  const final = await loadRun(store, flow.state.runId);
  assert.equal(final.inferences.length, 2);
  assert((await readSession(store, flow.prefix, final.sessions[0])).entries.some(e => e.message?.content?.some?.(b => b.text === 'Finished the second turn.')));
});

test('inference intent persistence failure prevents any model call and never fabricates a result', async t => {
  const { flow, store, agent, calls } = await setup(t);
  flow.recordInference = async () => { throw new Error('injected intent write failure'); };
  await assert.rejects(agent.prompt('Must not dispatch'));
  assert.equal(calls(), 0);
  assert.equal((await readJournal(store, flow.prefix)).entries.filter(e => e.type === 'inference').length, 0);
});

test('inference result persistence failure prevents the requested workflow tool and continuation', async t => {
  const { flow, agent, calls } = await setup(t);
  const original = flow.recordInference.bind(flow);
  flow.recordInference = async record => { if (record.revision === 2) throw new Error('injected result write failure'); await original(record); };
  let executed = false;
  const action = flow.action.bind(flow);
  flow.action = async (...args) => {
    if (args[2] === 'goal-probe') { executed = true; throw new Error('Tool must not execute'); }
    return action(...args);
  };
  await assert.rejects(agent.prompt('Must not execute the proposed goal tool'));
  assert.equal(calls(), 1); assert.equal(executed, false);
});

test('checkpoint Git publication failure poisons the workflow before a subsequent dispatch', async t => {
  const { flow } = await setup(t);
  flow.publishCheckpoint = async () => { throw new Error('injected Git failure'); };
  await assert.rejects(flow.action('orchestrator', flow.state.orchestrator.sessionId, 'finish', 'update_goal', { status: 'complete' }), /Git failure/);
  await assert.rejects(flow.action('orchestrator', flow.state.orchestrator.sessionId, 'assign', 'spawn_agent', {
    personality: 'worker', model: 'default', title: 'Task', assignment: 'Task', rationale: 'Proceed',
  }), /degraded/);
});
