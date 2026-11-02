import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { runOnce } from '../source/backend/runner.ts';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { validateAgentCheckpoint } from '../source/backend/agent-validation.ts';
import { ScriptedResponses } from '../source/backend/scenario.ts';
import { Store } from '../source/backend/storage.ts';
import { loadRun, loadProduction } from '../source/backend/workflow.ts';
import { loadTimeline } from '../source/backend/timeline.ts';
import { archiveRun } from '../source/backend/archive.ts';

const json = (path, value) => writeFile(path, JSON.stringify(value));
const call = (agent, tool, args = {}) => ({ agent, tool, arguments: args });
const spawn = (agent, child) => call(agent, 'spawn_agent', {
  agent: child, title: `Task for ${child}`, task: `Assigned work for ${child}`,
});
const finish = (agent = 'coordinator', status = 'complete') => [
  call(agent, 'update_goal', { status }), { agent, text: 'Final verified result.' },
];
const plain = message => typeof message.content === 'string' ? message.content
  : message.content.filter(part => part.type === 'text').map(part => part.text).join('');
const results = (messages, name) => messages.filter(message => message.role === 'toolResult' && message.toolName === name);
const injected = (messages, name) => results(messages, name).filter(message => message.details?.source === 'harness-injection');
const contextText = messages => results(messages, 'context_get').map(plain);

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-meta-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'config'), storage = join(dir, 'storage');
  await mkdir(join(config, 'agents'), { recursive: true }); await mkdir(storage);
  const definitions = {
    coordinator: { schemaVersion: 3, id: 'coordinator', name: 'Coordinator', extends: 'builtin:orchestrator',
      availableTools: ['update_goal', 'spawn_agent', 'context_get', 'agent_type_list'], allowedAgents: ['helper', 'leaf'] },
    helper: { schemaVersion: 3, id: 'helper', name: 'Helper', extends: 'builtin:worker',
      availableTools: ['spawn_agent', 'context_get', 'agent_type_list'], allowedAgents: ['leaf'] },
    leaf: { schemaVersion: 3, id: 'leaf', name: 'Leaf', extends: 'builtin:worker', availableTools: [] },
  };
  await json(join(config, 'agents.json'), { schemaVersion: 3, rootAgent: 'coordinator', agents: Object.keys(definitions) });
  const save = id => json(join(config, `agents/${id}.json`), definitions[id]);
  for (const id of Object.keys(definitions)) await save(id);
  const model = JSON.parse(await readFile('/app/tests/fixtures/config/model.json', 'utf8'));
  const options = { config, storage, prompt: 'Original objective', apiKey: '',
    selectedModel: model.model, contextWindow: model.contextWindow, compactionReserveTokens: model.compactionReserveTokens,
    registryURL: join('/app/tests/fixtures/config', model.registry), scenario: { prompt: 'Original objective', responses: finish() } };
  const contexts = [];
  const bind = ScriptedResponses.prototype.bind;
  t.mock.method(ScriptedResponses.prototype, 'bind', function(faux) {
    const set = faux.setResponses.bind(faux);
    return bind.call(this, { ...faux, setResponses: responses => set(responses.map(response => context => {
      contexts.push({ agent: this.agent, ...structuredClone(context) }); return response(context);
    })) });
  });
  const recorded = [], record = AgentWorkflow.prototype.recordFinalResponse;
  t.mock.method(AgentWorkflow.prototype, 'recordFinalResponse', function(text) {
    recorded.push(text); return record.call(this, text);
  });
  const run = async () => {
    const result = await runOnce(options), store = new Store(storage);
    const saved = await loadRun(store, result.runId);
    const messages = saved.sessions.flatMap(session => SessionManager.open(store.path(`runs/${result.runId}`, session.path)).buildSessionContext().messages);
    return { result, saved, store, messages };
  };
  return { dir, config, storage, definitions, save, options, contexts, recorded, run };
}

test('meta tools are explicit, argument-free, scoped to frozen grants, and inject without model permission', async t => {
  const { definitions, save, options, contexts, run } = await setup(t);
  definitions.coordinator.availableTools = ['update_goal', 'spawn_agent', 'agent_type_list'];
  // Pin the injections being exercised instead of relying on template defaults.
  definitions.coordinator.prompts = { firstPrompt: { text: 'Only authored startup text.', tools: ['context_get'] },
    firstReply: { tools: ['get_goal', 'get_task', 'agent_type_list'] } };
  definitions.leaf.prompts = { firstReply: { tools: ['get_task', 'agent_type_list'] } };
  await save('coordinator'); await save('leaf');
  options.scenario.responses = [call('coordinator', 'agent_type_list'), spawn('coordinator', 'leaf'),
    { agent: 'leaf', text: 'Leaf report' }, ...finish()];
  const { saved, messages } = await run();
  assert.equal(saved.state.configuration.toolCatalogVersion, 'refainery-tools-v13');
  const initial = contexts[0].messages;
  assert.deepEqual(initial.filter(message => message.role === 'user').map(plain), ['Only authored startup text.']);
  assert.deepEqual(contextText(initial), ['null']);
  assert.deepEqual(JSON.parse(plain(injected(initial, 'get_task')[0])), { task: options.prompt });
  assert.deepEqual(JSON.parse(plain(injected(initial, 'get_goal')[0])), { objective: options.prompt, status: 'active' });
  const available = [{ id: 'helper', name: 'Helper' }, { id: 'leaf', name: 'Leaf' }];
  assert.deepEqual(JSON.parse(plain(injected(initial, 'agent_type_list')[0])), available);
  const actualList = results(messages, 'agent_type_list').find(message => message.details?.source !== 'harness-injection');
  assert.deepEqual(JSON.parse(plain(actualList)), available);
  const declared = initial.filter(message => message.role === 'system').flatMap(message => message.toolsAdded ?? []);
  assert(declared.some(tool => tool.name === 'agent_type_list'));
  assert(!declared.some(tool => ['get_goal', 'get_task', 'context_get'].includes(tool.name)));
  const leaf = contexts.find(context => context.agent === 'leaf').messages;
  assert.deepEqual(JSON.parse(plain(injected(leaf, 'get_task')[0])), { task: 'Assigned work for leaf' });
  assert.deepEqual(JSON.parse(plain(injected(leaf, 'agent_type_list')[0])), []);
  assert(!leaf.filter(message => message.role === 'user').map(plain).join('').includes(options.prompt));
});

test('get_task is model-callable and old getter names remain readable only in history', async t => {
  const { definitions, save, options, run, config } = await setup(t);
  definitions.leaf.availableTools = ['get_task'];
  await save('leaf');
  options.scenario.responses = [spawn('coordinator', 'leaf'), call('leaf', 'get_task'),
    { agent: 'leaf', text: 'Leaf report' }, ...finish()];
  const { saved, messages } = await run();
  const actual = results(messages, 'get_task').find(message => message.details?.source !== 'harness-injection');
  assert.deepEqual(JSON.parse(plain(actual)), { task: 'Assigned work for leaf' });
  for (const retired of ['assignment_get', 'task_get']) {
    const historical = JSON.parse(JSON.stringify(saved.state).replaceAll('get_task', retired));
    validateAgentCheckpoint(historical);
    definitions.leaf.availableTools = [retired];
    await save('leaf');
    await assert.rejects(async () => loadAgentConfiguration(config));
  }
});

test('one latest response handles nested returns, siblings, repeated reads and final-answer reminders', async t => {
  const { definitions, save, options, contexts, recorded, run } = await setup(t);
  definitions.coordinator.prompts = { finalAnswer: { text: 'Continue.', tools: ['context_get'] },
    spawnFinished: { tools: ['context_get'] } };
  definitions.helper.prompts = { spawnFinished: { tools: ['context_get'] } };
  await save('coordinator'); await save('helper');
  const leafReport = 'Leaf report with literal {{ SUPER }} and {{ CURRENT WORKING DIRECTORY }}.';
  options.scenario.responses = [spawn('coordinator', 'helper'), spawn('helper', 'leaf'),
    { agent: 'leaf', text: leafReport }, call('helper', 'context_get'), call('helper', 'context_get'),
    { agent: 'helper', text: 'Helper report' }, call('coordinator', 'context_get'),
    { agent: 'coordinator', text: 'More work remains.' }, spawn('coordinator', 'leaf'),
    { agent: 'leaf', text: 'Sibling report' }, ...finish()];
  const { messages, saved } = await run();
  assert.deepEqual(recorded, [leafReport, 'Helper report', 'More work remains.', 'Sibling report', 'Final verified result.']);
  assert.equal(contextText(contexts[3].messages).at(-1), leafReport);
  assert.equal(contextText(contexts[4].messages).at(-1), leafReport);
  assert.equal(contextText(contexts[5].messages).at(-1), leafReport);
  assert.equal(contextText(contexts[6].messages).at(-1), 'Helper report');
  assert.equal(contextText(contexts[8].messages).at(-1), 'More work remains.');
  assert.equal(contextText(contexts[10].messages).at(-1), 'Sibling report');
  assert.equal(saved.inferences.length, options.scenario.responses.length);
  assert.deepEqual(injected(messages, 'context_get').filter(message => message.details.event === 'finalAnswer').map(plain), ['More work remains.']);
  assert(!messages.filter(message => message.role === 'user').map(plain).join('').includes(leafReport));
});

test('context_get returns the same handover after rollover; firstReply seeds do not replace it', async t => {
  const { options, contexts, recorded, run } = await setup(t);
  options.contextWindow = 60000; options.compactionReserveTokens = 20000;
  options.scenario.responses = [spawn('coordinator', 'helper'),
    { agent: 'helper', text: 'Preparing continuation. '.repeat(8000), tool: 'agent_type_list', arguments: {} },
    { agent: 'helper', text: 'Saved continuation: verify the remaining work.' },
    call('helper', 'context_get'), { agent: 'helper', text: 'Completed helper task.' }, ...finish()];
  const { saved, messages } = await run();
  assert.deepEqual(saved.state.agents[1].sessions.map(session => session.stopReason), ['context-limit', 'final-response']);
  assert.deepEqual(injected(messages, 'context_get').filter(message => message.details.event === 'contextResume').map(plain),
    ['Saved continuation: verify the remaining work.']);
  assert.equal(contextText(contexts[3].messages).at(-1), 'Saved continuation: verify the remaining work.');
  assert.equal(contextText(contexts[4].messages).at(-1), 'Saved continuation: verify the remaining work.');
  assert.equal(contextText(contexts[5].messages).at(-1), 'Completed helper task.');
  assert.deepEqual(recorded, ['Saved continuation: verify the remaining work.', 'Completed helper task.', 'Final verified result.']);
  assert.equal(injected(contexts[3].messages, 'get_task').length, 1);
  assert(!contexts[3].messages.filter(message => message.role === 'user').some(message => plain(message).includes('Saved continuation:')));
});

test('without configured injections startup, child returns and rollover have no hidden task JSON', async t => {
  const { definitions, save, options, contexts, run } = await setup(t);
  definitions.coordinator.prompts = { firstReply: { text: '', tools: [] }, spawnFinished: { text: 'Review.', tools: [] },
    contextResume: { text: 'Continue.', tools: [] } };
  await save('coordinator');
  options.contextWindow = 60000; options.compactionReserveTokens = 20000;
  options.scenario.responses = [spawn('coordinator', 'leaf'), { agent: 'leaf', text: 'Do not silently append this result.' },
    { agent: 'coordinator', text: 'Context pressure. '.repeat(10000), tool: 'agent_type_list', arguments: {} },
    { agent: 'coordinator', text: 'Do not silently append this handover.' }, ...finish()];
  const { saved } = await run();
  assert.equal(saved.state.agents[0].sessions.length, 2);
  assert.equal(contexts[2].messages.filter(message => message.role === 'user').map(plain).at(-1), 'Review.');
  assert.deepEqual(contexts[4].messages.filter(message => message.role === 'user').map(plain), ['Continue.']);
  assert.equal(results(contexts[4].messages, 'get_goal').length, 0);
  assert.equal(results(contexts[4].messages, 'context_get').length, 0);
});

for (const status of ['complete', 'blocked', 'paused']) {
  test(`a granted nested agent can finalize the whole goal (${status}); waiting callers are stopped, not completed`, async t => {
    const { definitions, save, options, run } = await setup(t);
    definitions.coordinator.availableTools = ['spawn_agent'];
    definitions.leaf.availableTools = ['update_goal'];
    await save('coordinator'); await save('leaf');
    options.scenario.responses = [spawn('coordinator', 'helper'), spawn('helper', 'leaf'), ...finish('leaf', status)];
    const { saved, store, messages } = await run();
    assert.equal(saved.state.status, status === 'complete' ? 'completed' : status);
    assert.deepEqual(saved.state.agents.map(agent => agent.status), ['stopped', 'stopped', 'completed']);
    assert.deepEqual(saved.state.agents.map(agent => agent.sessions.at(-1).stopReason), ['goal-finalized', 'goal-finalized', 'final-response']);
    assert(saved.state.agents.slice(0, 2).every(agent => agent.result === null));
    assert.equal(saved.state.resultSummary, 'Final verified result.');
    assert.equal(injected(messages, 'context_get').length, 0, 'no callers resume after goal finalization');
    validateAgentCheckpoint(saved.state);
    const timeline = await loadTimeline(store, saved.state.runId);
    assert.deepEqual(timeline.agents.map(agent => agent.status), ['stopped', 'stopped', 'completed']);
    for (const mutate of [state => { state.agents[0].status = 'completed'; },
      state => { state.agents[0].sessions[0].stopReason = 'interrupted'; },
      state => { state.configuration.toolCatalogVersion = 'refainery-tools-v12'; },
      state => { state.configuration.agents.find(agent => agent.id === 'leaf').availableTools = []; }]) {
      const invalid = structuredClone(saved.state); mutate(invalid);
      assert.throws(() => validateAgentCheckpoint(invalid));
    }
    await archiveRun(store, saved.state.runId);
    assert.equal((await loadRun(store, saved.state.runId)).metadata.isArchived, true);
  });
}

test('configured finalAnswer reminders work at any depth, independent of goal permissions', async t => {
  const { definitions, save, options, contexts, recorded, run } = await setup(t);
  definitions.helper.prompts = { finalAnswer: { text: 'Finish the whole goal if verified.', tools: ['context_get'] } };
  definitions.helper.availableTools.push('update_goal');
  await save('helper');
  options.scenario.responses = [spawn('coordinator', 'helper'), { agent: 'helper', text: 'I stopped before finishing.' }, ...finish('helper')];
  const { saved } = await run();
  assert.equal(saved.state.status, 'completed');
  assert.equal(contextText(contexts[2].messages).at(-1), 'I stopped before finishing.');
  assert.deepEqual(recorded, ['I stopped before finishing.', 'Final verified result.']);
});

test('an initial agent without update_goal is allowed, but a text response never implies goal completion', async t => {
  const { config, definitions, save, options, storage, recorded } = await setup(t);
  definitions.coordinator.extends = 'builtin:agent';
  definitions.coordinator.availableTools = []; definitions.coordinator.allowedAgents = [];
  await save('coordinator');
  await loadAgentConfiguration(config);
  options.scenario.responses = [{ agent: 'coordinator', text: 'Task result without a goal update.' }];
  await assert.rejects(runOnce(options), /interrupted/);
  const data = await loadProduction(new Store(storage)), state = data.runs[0].checkpoints[0];
  assert.equal(state.status, 'interrupted'); assert.equal(state.goal.status, 'active');
  assert.equal(state.resultSummary, null);
  assert.deepEqual(recorded, ['Task result without a goal update.']);
});

test('failed model output and failed persistence never replace the latest successful response', async t => {
  const { options, recorded, contexts, definitions, save } = await setup(t);
  definitions.coordinator.prompts = { finalAnswer: { text: 'Continue.', tools: ['context_get'] } };
  await save('coordinator');
  options.scenario.responses = [{ agent: 'coordinator', text: 'Previous final.' },
    { agent: 'coordinator', text: 'Partial failed text.', error: 'Provider failure' }];
  await assert.rejects(runOnce(options), /interrupted/);
  assert.deepEqual(recorded, ['Previous final.']);
  assert.equal(contextText(contexts[1].messages).at(-1), 'Previous final.');
  const original = AgentWorkflow.prototype.recordInference;
  t.mock.method(AgentWorkflow.prototype, 'recordInference', async function(record) {
    if (record.status === 'stop') throw new Error('Failed inference publication');
    return original.call(this, record);
  });
  options.storage = join(options.storage, 'another-request'); await mkdir(options.storage);
  options.scenario.responses = [{ agent: 'coordinator', text: 'Not durably recorded.' }];
  await assert.rejects(runOnce(options), /interrupted/);
  assert.deepEqual(recorded, ['Previous final.']);
});

test('latest context is request-local and an empty successful final response is still recorded', async t => {
  const { options, definitions, save, contexts, recorded, run } = await setup(t);
  definitions.coordinator.prompts = { firstPrompt: { text: 'Begin.', tools: ['context_get'] },
    finalAnswer: { text: 'Continue.', tools: ['context_get'] } };
  await save('coordinator');
  options.scenario.responses = [{ agent: 'coordinator', text: '' }, ...finish()];
  await run();
  assert.deepEqual(contextText(contexts[0].messages), ['null']);
  assert.equal(contextText(contexts[1].messages).at(-1), '');
  assert.deepEqual(recorded, ['', 'Final verified result.']);
  const next = contexts.length;
  options.scenario.responses = finish();
  await run();
  assert.deepEqual(contextText(contexts[next].messages), ['null']);
});
