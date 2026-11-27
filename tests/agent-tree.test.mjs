import test from 'node:test';
import { writeGuidance } from './helpers/guidance.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { runOnce } from '../source/backend/runner.ts';
import { Store } from '../source/backend/storage.ts';
import { enqueue, loadRun, loadProduction } from '../source/backend/workflow.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { validateAgentCheckpoint } from '../source/backend/agent-validation.ts';
import { archiveRun } from '../source/backend/archive.ts';
import { createAppServer } from '../source/server.ts';
import { PiAdapter } from '../source/backend/pi.ts';
import { ProviderScheduler } from '../source/backend/scheduler.ts';

const json = (path, value) => writeFile(path, JSON.stringify(value));
const goal = agent => ({ agent, tool: 'get_goal', arguments: {} });
const spawn = (agent, child) => ({ agent, tool: 'spawn_agent', arguments: {
  kind: child, title: 'Delegation', goal: `Assignment for ${child}`,
} });
const done = agent => [{ agent, tool: 'update_goal', arguments: { status: 'complete' } }, { agent, text: 'Verified request.' }];
const nested = [goal('coordinator'), spawn('coordinator', 'implementer'), goal('implementer'),
  spawn('implementer', 'tester'), { agent: 'tester', text: 'Verification evidence.' },
  { agent: 'implementer', text: 'Implementation and tests complete.' }, ...done('coordinator')];
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-tree-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config'), storage = join(root, 'storage');
  await mkdir(join(config, 'agents'), { recursive: true }); await mkdir(storage);
  await writeGuidance(config);
  await json(join(config, 'agents.json'), { schemaVersion: 2, rootAgent: 'coordinator', agents: ['coordinator', 'implementer', 'tester'] });
  for (const [id, allowedAgents] of [['coordinator', ['implementer', 'tester']], ['implementer', ['tester', 'implementer']], ['tester', []]]) {
    await json(join(config, `agents/${id}.json`), { schemaVersion: 2, id, name: id,
      instructions: `Specialized ${id} instructions.`, allowedAgents,
      availableTools: ['get_goal', 'update_goal', 'read', 'write', 'edit', 'bash', ...(allowedAgents.length ? ['spawn_agent'] : [])],
    });
  }
  const model = JSON.parse(await readFile('/app/tests/fixtures/config/model.json', 'utf8'));
  return { root, config, storage, options: { config, storage, prompt: 'Build and verify', apiKey: '',
    selectedModel: model.model, contextWindow: model.contextWindow,
    compactionReserveTokens: model.compactionReserveTokens,
    registryURL: join('/app/tests/fixtures/config', model.registry), scenario: { prompt: 'Build and verify', responses: nested } } };
}
async function records(options) {
  const result = await runOnce(options), store = new Store(options.storage);
  return { result, store, run: await loadRun(store, result.runId), data: await loadProduction(store) };
}

test('missing catalogs and v1 personality configs never fall back to implicit roles', async t => {
  const { config, options, storage } = await setup(t);
  await rm(join(config, 'agents.json'));
  await json(join(config, 'agents/orchestrator.json'), {
    schemaVersion: 1, id: 'orchestrator', name: 'Old role', role: 'orchestrator',
  });
  await json(join(config, 'subagents.json'), { schemaVersion: 1, allowed: ['worker'] });
  await assert.rejects(loadAgentConfiguration(config), /Configuration error.*agents.json/);
  await assert.rejects(runOnce(options), /Configuration error.*agents.json/);
  const data = await loadProduction(new Store(storage));
  assert.deepEqual(data.requests, []); assert.deepEqual(data.runs, []);
  await assert.rejects(readFile(join(storage, '.writer-lock/owner.json')), { code: 'ENOENT' });
});

test('catalog defines every agent, tools and delegation without reserved roles', async t => {
  const { config } = await setup(t);
  const value = await loadAgentConfiguration(config);
  assert.equal(value.rootAgent, 'coordinator');
  assert.equal(value.agents.some(agent => 'role' in agent), false);
  assert.deepEqual(value.agents[1].allowedAgents, ['tester', 'implementer']);
  const path = join(config, 'agents/implementer.json');
  const original = JSON.parse(await readFile(path, 'utf8'));
  for (const mutate of [a => { a.role = 'orchestrator'; }, a => { a.allowedAgents = ['missing']; },
    a => { a.availableTools = ['unknown']; }, a => { a.availableTools.push('update_plan'); }, a => { a.availableTools = ['read']; },
    a => { a.allowedSkills = ['missing.md']; }, a => { a.id = 'different'; },
    a => { a.model = ''; }, a => { a.model = 'two models'; }, a => { a.model = 42; }]) {
    const invalid = structuredClone(original); mutate(invalid); await json(path, invalid);
    await assert.rejects(loadAgentConfiguration(config), /Invalid|missing/);
  }
  await json(path, original);
  // Unlisted files are not implicit definitions.
  await writeFile(join(config, 'agents/extra.json'), '{');
  assert.equal((await loadAgentConfiguration(config)).agents.length, 3);
});

test('nested delegation persists an ordered tree, parent reviews and native sessions without plans', async t => {
  const { options } = await setup(t);
  const { run, data, store } = await records(options), state = run.state;
  assert.equal(state.schemaVersion, 3);
  assert.equal(state.status, 'completed');
  assert.deepEqual(state.agents.map(agent => [agent.id, agent.parentId, agent.agent]), [
    ['agent-001', null, 'coordinator'], ['agent-002', 'agent-001', 'implementer'], ['agent-003', 'agent-002', 'tester'],
  ]);
  assert.equal(data.requests[0].rootAgent, 'coordinator');
  for (const agent of state.agents) {
    for (const key of ['plan', 'plans', 'parentPlan']) assert(!Object.hasOwn(agent, key));
  }
  assert(!run.documents.some(document => document.path.startsWith('plans/')));
  assert.equal(run.inferences.length, nested.length);
  for (const inference of run.inferences) {
    assert.equal(inference.schemaVersion, 2);
    assert.equal(inference.personalityId, undefined);
    assert.equal(state.agents.find(agent => agent.id === inference.agentInstanceId).agent, inference.agentId);
  }
  assert.equal(run.sessions.length, 3);
  for (const agent of state.agents) {
    assert.equal(agent.sessions[0].transcript.state, 'saved');
    const native = (await readFile(store.path(`runs/${state.runId}/${agent.sessions[0].sessionPath}`), 'utf8')).trim().split('\n').map(JSON.parse);
    const userText = native.filter(entry => entry.message?.role === 'user').map(entry => JSON.stringify(entry.message.content)).join('\n');
    if (agent.agent === 'implementer') assert.match(userText, /Verification evidence/);
    if (agent.agent === 'coordinator') assert.match(userText, /Implementation and tests complete/);
    for (const entry of native.filter(entry => entry.message?.role === 'toolResult' && entry.message.toolName === 'spawn_agent')) {
      const result = JSON.parse(entry.message.content[0].text);
      const child = state.agents.find(child => child.parentId === agent.id);
      assert.deepEqual(result, { agentID: child.id, title: child.title });
      assert.deepEqual(entry.message.details, result);
    }
    const tools = native.filter(entry => entry.message?.role === 'system').flatMap(entry => entry.message.toolsAdded ?? []).map(tool => tool.name);
    assert.equal(tools.includes('update_goal'), agent.parentId === null);
  }
  const server = createAppServer(undefined, store, 'test');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const preview = await (await fetch(origin + '/api/v1/preview')).json();
    assert.equal(preview.runs[0].checkpoints[0].schemaVersion, 3);
    for (const document of preview.documents) assert.equal((await fetch(origin + document.url)).status, 200);
  } finally { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); }
  await archiveRun(store, state.runId);
  assert.equal((await loadRun(store, state.runId)).metadata.isArchived, true);
});

test('historical catalog plans and retired tool grants remain readable without execution', async t => {
  const { config, storage } = await setup(t);
  const value = await loadAgentConfiguration(config), store = new Store(storage);
  const flow = new AgentWorkflow(store, await enqueue(store, 'Historical plan', 'coordinator'), {
    ...value, id: 'historical-config', toolCatalogVersion: 'refainery-tools-v10',
    models: [{ id: 'default', provider: 'faux', modelId: 'test', contextWindow: 250000 }],
  });
  flow.state.configuration.agents[0].availableTools.push('update_plan');
  Object.assign(flow.state.agents[0], { plan: null, plans: [], parentPlan: null });
  await flow.save();
  const path = 'plans/agent-001-001.md';
  await flow.document(path, '# Historical plan\n\n- [in_progress] Original work');
  Object.assign(flow.state.agents[0], { plan: path, plans: [path], parentPlan: null });
  await flow.save();
  const saved = await loadRun(store, flow.state.runId);
  assert.equal(saved.state.agents[0].plan, path);
  assert.equal(saved.documents.find(document => document.path === path).text, '# Historical plan\n\n- [in_progress] Original work');
  const invalid = structuredClone(saved.state);
  invalid.agents[0].parentPlan = path;
  assert.throws(() => validateAgentCheckpoint(invalid), /instance/);
});

test('agent definitions select frozen models for nested sessions and parent resumption', async t => {
  const { options, config, root } = await setup(t);
  const registry = JSON.parse(await readFile(options.registryURL, 'utf8'));
  registry.data.push({ ...registry.data[0], id: 'scripted-tester', context_length: 120000 });
  options.registryURL = join(root, 'catalog.json'); await json(options.registryURL, registry);
  // Resolve each model's capacity independently rather than applying a shared override.
  delete options.contextWindow;
  const path = join(config, 'agents/tester.json'), definition = JSON.parse(await readFile(path, 'utf8'));
  definition.model = 'scripted-tester'; await json(path, definition);
  const { run } = await records(options);
  assert.equal(run.state.configuration.agents.find(agent => agent.id === 'tester').model, 'scripted-tester');
  assert.deepEqual(run.state.configuration.models.map(model => [model.modelId, model.contextWindow]),
    [[options.selectedModel, registry.data[0].context_length], ['scripted-tester', 120000]]);
  for (const inference of run.inferences) {
    assert.equal(inference.requestedModel, inference.agentId === 'tester' ? 'scripted-tester' : options.selectedModel);
  }
  const changed = structuredClone(run.state);
  changed.configuration.agents.find(agent => agent.id === 'tester').model = 'unfrozen-model';
  assert.throws(() => validateAgentCheckpoint(changed), /frozen agent models/);
  const storage = join(root, 'direct-tester'); await mkdir(storage);
  const direct = await records({ ...options, storage, rootAgent: 'tester', scenario: { prompt: options.prompt, responses: done('tester') } });
  assert(direct.run.inferences.every(inference => inference.requestedModel === 'scripted-tester'));
  const server = createAppServer(undefined, direct.store, 'test');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const listing = await (await fetch(`http://127.0.0.1:${server.address().port}/api/requests`)).json();
    assert.equal(listing.requests[0].model, 'scripted-tester');
  } finally { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); }
});

test('invalid agent model selections fail preflight before accepting intake', async t => {
  const { options, config, root, storage } = await setup(t);
  const path = join(config, 'agents/tester.json'), definition = JSON.parse(await readFile(path, 'utf8'));
  const registry = JSON.parse(await readFile(options.registryURL, 'utf8'));
  registry.data.push({ ...registry.data[0], id: 'no-tools', supported_parameters: [] });
  registry.data.push({ ...registry.data[0], id: 'too-small', context_length: 1 });
  options.registryURL = join(root, 'catalog.json'); await json(options.registryURL, registry);
  for (const model of ['missing', 'no-tools', 'too-small']) {
    await json(path, { ...definition, model });
    await assert.rejects(runOnce(options), /Configured model|contextWindow|compactionReserveTokens/);
    assert.equal((await loadProduction(new Store(storage))).requests.length, 0);
  }
});

test('any capable definition can be selected as root, and recursion makes new instances', async t => {
  const { options } = await setup(t);
  const { run, data } = await records({ ...options, rootAgent: 'implementer', scenario: { prompt: options.prompt, responses: [
    spawn('implementer', 'implementer'), spawn('implementer', 'tester'), { agent: 'tester', text: 'Tests passed' },
    { agent: 'implementer', text: 'Child implementation complete' }, ...done('implementer'),
  ] } });
  assert.equal(data.requests[0].rootAgent, 'implementer');
  assert.deepEqual(run.state.agents.map(agent => agent.agent), ['implementer', 'implementer', 'tester']);
  assert.equal(run.state.agents[1].parentId, run.state.agents[0].id);
  assert.equal(run.state.agents[2].parentId, run.state.agents[1].id);
  assert.equal(run.state.configuration.rootAgent, 'coordinator', 'default remains distinct from request selection');
});

test('unknown or incapable roots fail before accepting intake', async t => {
  const { options, config, storage } = await setup(t);
  await assert.rejects(runOnce({ ...options, rootAgent: 'missing' }), /Selected root/);
  const path = join(config, 'agents/tester.json'), value = JSON.parse(await readFile(path, 'utf8'));
  value.availableTools = ['read']; await json(path, value);
  await assert.rejects(runOnce({ ...options, rootAgent: 'tester' }), /Selected root/);
  assert.equal((await loadProduction(new Store(storage))).requests.length, 0);
});

test('scenario root selection supports a direct leaf request and failed/blocked outcomes', async t => {
  const { options } = await setup(t);
  for (const status of ['complete', 'failed', 'blocked']) {
    const storage = join(options.storage, status); await mkdir(storage);
    const { run, data } = await records({ ...options, storage, scenario: { prompt: options.prompt, rootAgent: 'tester', responses: [
      { agent: 'tester', tool: 'update_goal', arguments: { status } }, { agent: 'tester', text: 'Direct result.' },
    ] } });
    assert.equal(data.requests[0].rootAgent, 'tester');
    assert.equal(run.state.agents.length, 1);
    assert.equal(run.state.status, status === 'complete' ? 'completed' : status);
    if (status === 'blocked') await assert.rejects(runOnce({ ...options, storage }), /interrupted/);
  }
});

test('backend enforces frozen permissions, active identity, root authority and idempotent spawn', async t => {
  const { config, storage } = await setup(t);
  const value = await loadAgentConfiguration(config), store = new Store(storage);
  const flow = new AgentWorkflow(store, await enqueue(store, 'Test', 'coordinator'), {
    ...value, id: 'config-test', models: [{ id: 'default', provider: 'faux', modelId: 'test', contextWindow: 250000 }],
  });
  await flow.save(); await flow.startSession('agent-001', 'session-root', 'sessions/root.jsonl');
  const action = spawn('coordinator', 'implementer').arguments;
  await assert.rejects(flow.action('agent-001', 'session-root', 'retired', 'update_plan', { plan: [] }), /authorized/);
  assert(!Object.hasOwn(flow.context('agent-001'), 'plan'));
  assert(!Object.hasOwn(flow.context('agent-001'), 'parentPlan'));
  await assert.rejects(flow.action('agent-001', 'wrong-session', 'bad', 'spawn_agent', action), /authorized/);
  await assert.rejects(flow.action('agent-001', 'session-root', 'bad', 'spawn_agent', { ...action, kind: 'missing' }), /allowlist/);
  for (const extra of [{ model: 'default' }, { assignment: 'Old input' }, { rationale: 'Old input' },
    { title: 'x'.repeat(129) }, { title: '😀'.repeat(129) }, { title: '' }, { title: ' ' }, { goal: '' },
    { goal: ' ' }, { agent: 'implementer' }, { task: 'Old input' }]) {
    await assert.rejects(flow.action('agent-001', 'session-root', 'bad', 'spawn_agent', { ...action, ...extra }));
    assert.equal(flow.state.agents.length, 1);
  }
  action.title = ' ' + '😀'.repeat(126) + ' ';
  const result = await flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent', action);
  assert.deepEqual(result, { agentID: 'agent-002', title: action.title });
  assert.deepEqual(flow.state.receipts['session-root:spawn'].result, result);
  assert.deepEqual(await flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent', action), result);
  assert.equal(flow.state.agents.length, 2);
  await assert.rejects(flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent', { ...action, title: 'Other' }), /identity reused/);
  await assert.rejects(flow.action('agent-001', 'session-root', 'later', 'get_goal', {}), /authorized/);
  await assert.rejects(flow.dispatch(), /not durable/);
  // Directly exercise authorization with an active child; no fake session publication is saved.
  flow.state.activeAgentId = 'agent-002'; flow.state.pendingAction = null;
  await flow.startSession('agent-002', 'session-child', 'sessions/child.jsonl');
  await assert.rejects(flow.action('agent-002', 'session-child', 'finish', 'update_goal', { status: 'complete' }), /Only the root/);
  await assert.rejects(flow.action('agent-002', 'session-child', 'spawn', 'spawn_agent', { ...action, kind: 'coordinator' }), /allowlist/);
  await assert.rejects(flow.action('agent-001', 'session-root', 'read', 'get_goal', {}), /authorized/);
});

test('reader validation rejects changed parents, catalog, retired plans and conversation history', async t => {
  const { options } = await setup(t);
  const { run } = await records(options), state = run.state;
  for (const mutate of [s => { s.agents[1].parentId = 'agent-003'; },
    s => { s.agents[2].parentId = null; }, s => { s.agents[1].agent = 'missing'; },
    s => { s.agents[2].parentPlan = s.agents[0].plan; },
    s => { s.agents[1].sessions[0].sessionId = s.agents[0].sessions[0].sessionId; },
    s => { s.agents[2].sessions[0].transcript.state = 'pending'; }]) {
    const invalid = structuredClone(state); mutate(invalid);
    assert.throws(() => validateAgentCheckpoint(invalid));
  }
  const changed = structuredClone(state); changed.number++; changed.agents[1].assignment = 'Changed';
  assert.throws(() => validateAgentCheckpoint(changed, state), /chain|history/);
});

test('provider errors unwind the active branch without replay or false completion', async t => {
  const { options } = await setup(t);
  await assert.rejects(runOnce({ ...options, scenario: { prompt: options.prompt, responses: [
    spawn('coordinator', 'implementer'), spawn('implementer', 'tester'), { agent: 'tester', error: 'Scripted failure' },
  ] } }), /interrupted/);
  const data = await loadProduction(new Store(options.storage)), state = data.runs[0].checkpoints[0];
  assert.equal(state.status, 'interrupted');
  assert.equal(state.activeAgentId, null);
  assert.ok(state.agents.every(agent => agent.status === 'interrupted' && agent.endedAt));
  assert.equal(data.inferences.length, 3);
  await archiveRun(new Store(options.storage), state.runId);
});

test('a run-wide inference budget applies across all descendants', async t => {
  const { options, config } = await setup(t);
  await json(join(config, 'runtime.json'), { schemaVersion: 1, maxInferenceCalls: 2 });
  await assert.rejects(runOnce({ ...options, scenario: { prompt: options.prompt, responses: [
    spawn('coordinator', 'implementer'), spawn('implementer', 'tester'), { agent: 'tester', text: 'Must not run' },
  ] } }), /interrupted/);
  const data = await loadProduction(new Store(options.storage));
  assert.equal(data.inferences.length, 2);
  assert.equal(data.runs[0].checkpoints[0].status, 'interrupted');
});

test('cancellation unwinds waiting ancestors and does not dispatch a descendant', async t => {
  const { options } = await setup(t), controller = new AbortController();
  let starts = 0;
  await assert.rejects(runOnce({ ...options, signal: controller.signal,
    scenario: { prompt: options.prompt, responses: [spawn('coordinator', 'implementer'), spawn('implementer', 'tester')] },
    onProgress: stage => { if (stage === 'agent-starting' && ++starts === 3) controller.abort(); },
  }), /interrupted/);
  const data = await loadProduction(new Store(options.storage));
  assert.equal(data.inferences.length, 2);
  assert.ok(data.runs[0].checkpoints[0].agents.every(agent => agent.status === 'interrupted'));
  assert.equal(data.runs[0].checkpoints[0].agents[2].sessions.length, 0);
});

test('failed delegation checkpoint publication forbids child dispatch and retains recovery lock', async t => {
  const { options } = await setup(t);
  const save = AgentWorkflow.prototype.save;
  AgentWorkflow.prototype.save = async function() {
    if (this.state.pendingAction?.kind === 'assign') {
      this.publishCheckpoint = async () => { throw new Error('Injected publication failure'); };
    }
    return save.call(this);
  };
  try { await assert.rejects(runOnce(options), /interrupted/); }
  finally { AgentWorkflow.prototype.save = save; }
  const data = await loadProduction(new Store(options.storage));
  assert.equal(data.inferences.length, 2);
  assert.equal(data.runs[0].sessions.length, 1);
  assert.equal(data.runs[0].checkpoints[0].agents[1].sessions.length, 0);
  assert.match(await readFile(join(options.storage, '.writer-lock/owner.json'), 'utf8'), /pid/);
});

test('failed child session publication does not hand control back for parent review', async t => {
  const { options } = await setup(t);
  const persist = PiAdapter.prototype.persist;
  PiAdapter.prototype.persist = async function(session) {
    if (this.workflow.state.schemaVersion === 3 && this.workflow.state.activeAgentId === 'agent-003' &&
        session.messages.at(-1)?.role === 'assistant') throw new Error('Injected native publication failure');
    return persist.call(this, session);
  };
  try { await assert.rejects(runOnce(options), /interrupted/); }
  finally { PiAdapter.prototype.persist = persist; }
  const data = await loadProduction(new Store(options.storage));
  assert.equal(data.inferences.length, 5);
  assert.notEqual(data.runs[0].checkpoints[0].agents[2].status, 'completed');
  assert.equal(data.runs[0].checkpoints[0].resultSummary, null);
});

test('catalog edits during a run cannot grant tools or delegation choices', async t => {
  const { options, config } = await setup(t);
  let edited = false;
  const data = await records({ ...options, onProgress: stage => {
    if (stage === 'agent-executing' && !edited) {
      edited = true;
      // Synchronous source edit is deliberate: the active run must use its snapshot.
      writeFileSync(join(config, 'agents/implementer.json'), '{}');
    }
  } });
  assert.equal(data.run.state.status, 'completed');
  assert.deepEqual(data.run.state.configuration.agents[1].allowedAgents, ['tester', 'implementer']);
});

test('managed legacy root rollover acquires a new slot instead of reusing its retired initial lease', async t => {
  const { options, config, storage } = await setup(t);
  const store = new Store(storage); await store.acquire();
  const request = await enqueue(store, options.prompt, 'coordinator');
  const scheduler = new ProviderScheduler({ faux: 1 });
  const initialSlot = scheduler.session({ requestId: request.id, agentId: 'agent-001', provider: 'faux',
    model: options.selectedModel, priority: 'user-initiated' });
  await initialSlot.beforeWork();
  const responses = [
    { agent: 'coordinator', text: 'Preserved implementation progress. '.repeat(5000), tool: 'skill_list', arguments: {} },
    { agent: 'coordinator', text: 'Continuation handover.' }, ...done('coordinator'),
  ];
  try {
    const result = await runOnce({ ...options, scenario: { prompt: options.prompt, responses }, managed: {
      request, configuration: await loadAgentConfiguration(config), models: [{ id: 'default', provider: 'faux',
        modelId: options.selectedModel, contextWindow: 60000, compactionReserveTokens: 20000, pricing: null,
        connection: { adapter: 'openai-completions', baseUrl: 'http://127.0.0.1:1', auth: { type: 'none' } } }],
      execution: { scheduler, initialSlot, priority: 'user-initiated', credentials: {} },
      onStorageFailure() { assert.fail('Unexpected storage failure'); },
    } });
    const run = await loadRun(store, result.runId);
    assert.equal(run.state.status, 'completed');
    assert.deepEqual(run.state.agents[0].sessions.map(s => s.stopReason), ['context-limit', 'final-response']);
    assert.equal(run.inferences.length, responses.length); assert.equal(scheduler.snapshot()[0].occupiedSlots, 0);
  } finally { await store.release(); }
});

test('child context rollover keeps its instance and definition model before returning to its parent', async t => {
  const { options, config, root } = await setup(t);
  const registry = JSON.parse(await readFile(options.registryURL, 'utf8'));
  registry.data.push({ ...registry.data[0], id: 'scripted-implementer' });
  options.registryURL = join(root, 'catalog.json'); await json(options.registryURL, registry);
  const path = join(config, 'agents/implementer.json'), definition = JSON.parse(await readFile(path, 'utf8'));
  await json(path, { ...definition, model: 'scripted-implementer' });
  const responses = [spawn('coordinator', 'implementer'),
    { agent: 'implementer', text: 'Preserved implementation progress. '.repeat(5000), tool: 'skill_list', arguments: {} },
    { agent: 'implementer', text: 'Continuation handover.' },
    spawn('implementer', 'tester'), { agent: 'tester', text: 'Verified after rollover.' },
    { agent: 'implementer', text: 'Assignment finished.' }, ...done('coordinator')];
  const { run } = await records({ ...options, contextWindow: 60000, compactionReserveTokens: 20000,
    scenario: { prompt: options.prompt, responses } });
  assert.equal(run.state.agents.length, 3);
  assert.deepEqual(run.state.agents[1].sessions.map(session => session.stopReason), ['context-limit', 'final-response']);
  assert.equal(run.sessions.length, 4);
  assert.equal(run.inferences.length, responses.length);
  for (const inference of run.inferences) {
    assert.equal(inference.requestedModel, inference.agentId === 'implementer' ? 'scripted-implementer' : options.selectedModel);
  }
});
