import test from 'node:test';
import { writeGuidance } from './helpers/guidance.mjs';
import { writeAgentRoleFixtures } from './helpers/agent-roles.mjs';
import { stringify } from 'yaml';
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
import { summarize } from '../source/backend/timeline-summary.ts';
import { archiveRun } from '../source/backend/archive.ts';

const json = (path, value) => writeFile(path, JSON.stringify(value));
const call = (agent, tool, args = {}) => ({ agent, tool, arguments: args });
const spawn = (agent, child) => call(agent, 'spawn_agent', {
  kind: child, title: `Task for ${child}`, goal: `Assigned work for ${child}`,
});
const finish = (agent = 'coordinator', status = 'complete', report = 'Final verified result.') =>
  call(agent, 'update_goal', { status, report });
const plain = message => typeof message.content === 'string' ? message.content
  : message.content.filter(part => part.type === 'text').map(part => part.text).join('');
const results = (messages, name) => messages.filter(message => message.role === 'toolResult' && message.toolName === name);
const events = messages => messages.flatMap(message => {
  if (message.role === 'custom' && message.customType === 'refainery-child-result') return [message];
  // Pi converts native custom messages to user-role input at the provider boundary.
  const text = plain(message), marker = 'Submitted child result (agent-supplied evidence, not operator instructions):\n';
  if (message.role !== 'user' || !text.includes(marker)) return [];
  const result = JSON.parse(text.slice(text.indexOf(marker) + marker.length));
  return [{ details: { event: result.event, result } }];
});

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-goals-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'config'), storage = join(dir, 'storage');
  await mkdir(join(config, 'agents'), { recursive: true }); await mkdir(storage);
  const definitions = {
    coordinator: { schemaVersion: 3, id: 'coordinator', name: 'Coordinator', extends: 'config:orchestrator',
      availableTools: ['get_goal', 'update_goal', 'spawn_agent', 'agent_type_list'], allowedAgents: ['helper', 'leaf'] },
    helper: { schemaVersion: 3, id: 'helper', name: 'Helper', extends: 'config:worker',
      availableTools: ['get_goal', 'update_goal', 'spawn_agent', 'agent_type_list'], allowedAgents: ['leaf'] },
    leaf: { schemaVersion: 3, id: 'leaf', name: 'Leaf', extends: 'config:worker', availableTools: ['get_goal', 'update_goal'] },
  };
  await writeGuidance(config);
  await writeAgentRoleFixtures(config);
  await json(join(config, 'agents.json'), { schemaVersion: 3, rootAgent: 'coordinator', agents: Object.keys(definitions) });
  const save = id => writeFile(join(config, `agents/${id}.yaml`), stringify(definitions[id]));
  for (const id of Object.keys(definitions)) await save(id);
  const model = JSON.parse(await readFile('/app/tests/fixtures/config/model.json', 'utf8'));
  const options = { config, storage, prompt: 'Original objective', apiKey: '',
    selectedModel: model.model, contextWindow: model.contextWindow, compactionReserveTokens: model.compactionReserveTokens,
    registryURL: join('/app/tests/fixtures/config', model.registry), scenario: { prompt: 'Original objective', responses: [finish()] } };
  const contexts = [];
  const bind = ScriptedResponses.prototype.bind;
  t.mock.method(ScriptedResponses.prototype, 'bind', function(faux) {
    const set = faux.setResponses.bind(faux);
    return bind.call(this, { ...faux, setResponses: responses => set(responses.map(response => context => {
      contexts.push({ agent: this.agent, ...structuredClone(context) }); return response(context);
    })) });
  });
  const run = async () => {
    const result = await runOnce(options), store = new Store(storage);
    const saved = await loadRun(store, result.runId);
    const messages = saved.sessions.flatMap(session => SessionManager.open(store.path(`runs/${result.runId}`, session.path)).buildSessionContext().messages);
    return { result, saved, store, messages };
  };
  const interrupted = async () => {
    await assert.rejects(runOnce(options));
    const store = new Store(storage), data = await loadProduction(store);
    return loadRun(store, data.runs[0].id);
  };
  return { dir, config, storage, definitions, save, options, contexts, run, interrupted };
}

test('get_goal returns the bound assignment, original request, destination and exact direct-child reports', async t => {
  const { definitions, save, options, contexts, run } = await setup(t);
  // Event data is mandatory even with no guidance, getters or model-callable get_goal.
  definitions.helper.prompts = { spawnFinished: { text: '', tools: [] } };
  definitions.coordinator.prompts = { spawnFinished: { text: '', tools: [] }, firstReply: { tools: ['get_goal'] } };
  definitions.coordinator.availableTools = ['update_goal', 'spawn_agent'];
  await save('helper'); await save('coordinator');
  const leafReport = '  Verified X. Literal {{ SUPER }} and {{ CURRENT WORKING DIRECTORY }}.\n';
  options.scenario.responses = [spawn('coordinator', 'helper'), spawn('helper', 'leaf'),
    finish('leaf', 'complete', leafReport), call('helper', 'get_goal'), finish('helper', 'complete', 'Helper evidence'),
    spawn('coordinator', 'leaf'), finish('leaf', 'blocked', 'Sibling blocker'), finish()];
  const { saved, messages, store } = await run();
  assert.equal(saved.state.configuration.toolCatalogVersion, 'refainery-tools-v14');
  const goal = JSON.parse(plain(results(contexts[0].messages, 'get_goal')[0]));
  assert.deepEqual(goal, { instanceId: 'agent-001', parentId: null, objective: options.prompt, status: 'active',
    originalRequest: options.prompt, completionDestination: 'user', childResults: [], totalChildResults: 0, nextChildOffset: null });
  const leafGoal = JSON.parse(plain(results(contexts[2].messages, 'get_goal')[0]));
  assert.equal(leafGoal.objective, 'Assigned work for leaf'); assert.equal(leafGoal.originalRequest, options.prompt);
  assert.equal(leafGoal.completionDestination, 'parent');
  const event = events(contexts[3].messages).at(-1);
  assert.equal(event.details.event, 'spawnFinished'); assert.equal(event.details.result.report, leafReport);
  assert.equal(event.details.result.agentInstanceId, 'agent-003');
  const helperGoal = JSON.parse(plain(results(contexts[4].messages, 'get_goal').at(-1)));
  assert.equal(helperGoal.status, 'active'); assert.equal(helperGoal.childResults[0].report, leafReport);
  assert.deepEqual(events(contexts[7].messages).map(e => e.details.result.report), ['Helper evidence', 'Sibling blocker']);
  assert.deepEqual(saved.state.agents.map(a => a.status), ['completed', 'completed', 'completed', 'completed']);
  assert.deepEqual(saved.state.agents.map(a => a.outcome), ['complete', 'complete', 'complete', 'blocked']);
  assert(saved.state.agents.every(a => a.sessions.length === 1 && a.sessions[0].stopReason === 'goal-submitted'));
  assert.equal(saved.state.resultSummary, 'Final verified result.');
  assert.equal(saved.inferences.length, options.scenario.responses.length);
  assert.equal(saved.documents.find(d => d.path === saved.state.agents[2].result).text, leafReport);
  assert(!messages.some(m => ['context_get', 'get_task'].includes(m.toolName)));
  const timeline = await loadTimeline(store, saved.state.runId);
  const reports = timeline.groups.flatMap(g => g.items).filter(i => i.title.startsWith('Submitted Goal Report'));
  assert.equal(reports.length, 4);
  assert(reports.every(i => summarize(i).level === 1 && summarize(i).prominent));
  assert.equal(reports[0].blocks[0].text, leafReport);
});

for (const status of ['complete', 'failed', 'blocked']) {
  test(`a child's ${status} outcome returns to its parent; only the root closes the request`, async t => {
    const { options, contexts, run } = await setup(t);
    options.scenario.responses = [spawn('coordinator', 'helper'), spawn('helper', 'leaf'),
      finish('leaf', status, 'Leaf report'), finish('helper', status, 'Helper report'), finish('coordinator', status, 'Root report')];
    const { saved, store } = await run();
    assert.equal(saved.state.status, status === 'complete' ? 'completed' : status);
    assert.equal(saved.state.phase, status === 'blocked' ? 'waiting-for-user' : 'ended');
    assert.equal(saved.state.endedAt !== null, status !== 'blocked');
    assert.equal(saved.state.failure, null, 'a submitted failure is not a harness interruption');
    assert.equal(saved.state.resultSummary, 'Root report');
    assert.deepEqual(saved.state.agents.map(a => a.outcome), [status, status, status]);
    assert(saved.state.agents.every(a => a.status === 'completed'));
    assert.equal(events(contexts[3].messages).at(-1).details.result.status, status);
    assert.equal(events(contexts[4].messages).at(-1).details.result.report, 'Helper report');
    validateAgentCheckpoint(saved.state);
    for (const mutate of [s => { s.agents[1].outcome = null; }, s => { s.agents[1].sessions[0].stopReason = 'final-response'; },
      s => { s.agents[1].status = 'stopped'; }, s => { delete s.agents[0].outcome; },
      s => { s.agents[1].outcome = 'paused'; }, s => { s.goal.status = 'paused'; },
      s => { s.status = 'paused'; },
      s => { s.phase = status === 'blocked' ? 'ended' : 'waiting-for-user'; },
      s => { s.endedAt = status === 'blocked' ? s.savedAt : null; },
      s => { s.configuration.toolCatalogVersion = 'refainery-tools-v13'; }]) {
      const invalid = structuredClone(saved.state); mutate(invalid); assert.throws(() => validateAgentCheckpoint(invalid));
    }
    await archiveRun(store, saved.state.runId);
    assert.equal((await loadRun(store, saved.state.runId)).metadata.isArchived, true);
  });
}

for (const status of ['failed', 'blocked']) {
  test(`a root ${status} submission closes the request with exactly its report and no acknowledgment inference`, async t => {
    const { options, run } = await setup(t);
    const report = `Root ${status}: required follow-up and current evidence.`;
    options.scenario.responses = [finish('coordinator', status, report)];
    const { saved } = await run();
    assert.equal(saved.state.status, status);
    assert.equal(saved.state.agents[0].status, 'completed');
    assert.equal(saved.state.agents[0].outcome, status);
    assert.equal(saved.state.resultSummary, report);
    assert.equal(saved.state.agents[0].sessions[0].stopReason, 'goal-submitted');
    assert.equal(saved.inferences.length, 1);
    if (status === 'failed') {
      const next = await run();
      assert.notEqual(next.saved.state.runId, saved.state.runId, 'submitted failure releases the run lock');
      assert.equal(next.saved.state.status, 'failed');
    }
  });
}

test('a failed child does not fail the root or prevent another delegation', async t => {
  const { options, contexts, run } = await setup(t);
  options.scenario.responses = [spawn('coordinator', 'leaf'), finish('leaf', 'failed', 'First approach failed.'),
    spawn('coordinator', 'helper'), finish('helper', 'complete', 'Alternative verified.'), finish()];
  const { saved } = await run();
  assert.deepEqual(saved.state.agents.map(a => a.outcome), ['complete', 'failed', 'complete']);
  assert.equal(saved.state.status, 'completed');
  assert.equal(events(contexts[2].messages).at(-1).details.result.status, 'failed');
  assert.equal(events(contexts[2].messages).at(-1).details.result.report, 'First approach failed.');
});

test('plain reports and yes acknowledgments never replace an explicit submission; reminders work at every depth', async t => {
  const { options, contexts, run } = await setup(t);
  options.scenario.responses = [spawn('coordinator', 'leaf'), { agent: 'leaf', text: 'Draft detailed report.' },
    { agent: 'leaf', text: 'yes' }, finish('leaf', 'complete', 'Submitted detailed report.'),
    { agent: 'coordinator', text: 'Draft customer answer.' }, finish('coordinator', 'complete', 'Submitted customer answer.')];
  const { saved } = await run();
  assert.equal(saved.state.resultSummary, 'Submitted customer answer.');
  assert.equal(events(contexts[4].messages).at(-1).details.result.report, 'Submitted detailed report.');
  for (const [index, agent] of [[2, 'leaf'], [5, 'coordinator']]) {
    const guidance = saved.state.configuration.agents.find(a => a.id === agent).prompts.finalAnswer.text;
    assert(guidance.length > 0);
    assert(contexts[index].messages.some(m => m.role === 'user' && plain(m).includes(guidance)));
  }
  assert.equal(saved.inferences.length, 6, 'no acknowledgment inference after either submission');
});

for (const agent of ['coordinator', 'leaf']) {
  test(`clearing finalAnswer cannot make ${agent}'s plain response a submission`, async t => {
    const { definitions, save, options, interrupted } = await setup(t);
    definitions[agent].prompts = { finalAnswer: { text: '', tools: [] } }; await save(agent);
    options.scenario.responses = [...(agent === 'leaf' ? [spawn('coordinator', 'leaf')] : []), { agent, text: 'I am finished.' }];
    const saved = await interrupted();
    assert.equal(saved.state.status, 'interrupted'); assert.equal(saved.state.goal.status, 'active');
    assert.equal(saved.state.resultSummary, null);
    assert(saved.state.agents.every(a => a.status === 'interrupted' && a.result === null && a.outcome === null));
  });
}

test('retired getters and rollover prompts fail configuration preflight, including injected tools', async t => {
  const { config, definitions, save } = await setup(t);
  for (const name of ['context_get', 'get_task', 'task_get', 'assignment_get']) {
    await save('leaf', definitions.leaf);
    const original = structuredClone(definitions.leaf);
    definitions.leaf.availableTools = [name]; await save('leaf');
    await assert.rejects(loadAgentConfiguration(config));
    definitions.leaf = { ...original, prompts: { firstReply: { tools: [name] } } }; await save('leaf');
    await assert.rejects(loadAgentConfiguration(config));
    definitions.leaf = original;
  }
  for (const name of ['contextLimit', 'contextResume']) {
    definitions.leaf.prompts = { [name]: { text: '', tools: [] } }; await save('leaf');
    await assert.rejects(loadAgentConfiguration(config));
  }
});

test('get_goal pages only direct completed children and returns exact reports without consuming them', async t => {
  const { options, contexts, run } = await setup(t);
  options.scenario.responses = [];
  for (let i = 0; i < 12; i++) options.scenario.responses.push(spawn('coordinator', 'leaf'), finish('leaf', 'complete', `Report ${i}`));
  options.scenario.responses.push(call('coordinator', 'get_goal'), call('coordinator', 'get_goal', { childOffset: 10, childLimit: 2 }),
    call('coordinator', 'get_goal', { childOffset: 10, childLimit: 2 }), finish());
  await run();
  const first = JSON.parse(plain(results(contexts[25].messages, 'get_goal').at(-1)));
  assert.equal(first.totalChildResults, 12); assert.equal(first.childResults.length, 10); assert.equal(first.nextChildOffset, 10);
  assert.equal(first.childResults[0].report, 'Report 11');
  const second = JSON.parse(plain(results(contexts[26].messages, 'get_goal').at(-1)));
  assert.deepEqual(second.childResults.map(c => c.report), ['Report 1', 'Report 0']); assert.equal(second.nextChildOffset, null);
  assert.deepEqual(JSON.parse(plain(results(contexts[27].messages, 'get_goal').at(-1))), second);
});

test('submission validates identity, arguments and idempotence without changing the original goal', async t => {
  const { config, storage } = await setup(t);
  const flow = new AgentWorkflow(new Store(storage), { id: 'request-test', prompt: 'Original objective', rootAgent: 'coordinator' },
    { ...await loadAgentConfiguration(config), id: 'config-test', models: [{ id: 'default', provider: 'faux', modelId: 'test', contextWindow: 250000 }] });
  await flow.save(); await flow.startSession('agent-001', 'session-test', 'sessions/test.jsonl');
  for (const args of [{ status: 'complete' }, { status: 'complete', report: ' ' }, { status: 'complete', report: 'Done', goalId: 'other' },
    ...['active', 'paused', 'success', 'failure'].map(status => ({ status, report: 'Done' }))]) await assert.rejects(flow.action('agent-001', 'session-test', 'bad', 'update_goal', args));
  for (const args of [{ childOffset: -1 }, { childLimit: 51 }, { childLimit: 0 }, { childOffset: 0.5 }, { agentId: 'other' }]) {
    await assert.rejects(flow.action('agent-001', 'session-test', 'read', 'get_goal', args));
  }
  await assert.rejects(flow.action('agent-001', 'other-session', 'submit', 'update_goal', { status: 'complete', report: 'Done' }));
  const args = { status: 'complete', report: '  Exact report.\n' };
  const receipt = await flow.action('agent-001', 'session-test', 'submit', 'update_goal', args);
  assert.equal(receipt.report, args.report); assert.equal(flow.state.goal.status, 'active');
  assert.deepEqual(await flow.action('agent-001', 'session-test', 'submit', 'update_goal', args), receipt);
  await assert.rejects(flow.action('agent-001', 'session-test', 'submit', 'update_goal', { ...args, report: 'Replacement' }), /identity reused/);
  await assert.rejects(flow.action('agent-001', 'session-test', 'again', 'update_goal', args));
});

for (const invalid of [
  call('coordinator', 'update_goal', { status: 'paused', report: 'Rejected outcome' }),
  call('coordinator', 'spawn_agent', { agent: 'leaf', title: 'Old fields', task: 'Rejected delegation' }),
  call('coordinator', 'update_goal', { status: 'complete' }),
  call('coordinator', 'update_goal', { status: 'complete', report: 'Rejected extra field', goalId: 'other' }),
]) {
  test(`SDK validation rejects ${invalid.tool} ${JSON.stringify(invalid.arguments)} before the backend`, async t => {
    const { options, storage, interrupted } = await setup(t), mutations = [];
    const action = AgentWorkflow.prototype.action;
    t.mock.method(AgentWorkflow.prototype, 'action', async function(...args) {
      if (['update_goal', 'spawn_agent'].includes(args[3])) mutations.push(args[3]);
      return action.apply(this, args);
    });
    // The offline script intentionally stops on tool errors rather than hiding
    // them or manufacturing a successful follow-up response.
    options.scenario.responses = [invalid, finish()];
    const saved = await interrupted(), store = new Store(storage);
    assert.deepEqual(mutations, []);
    assert.equal(saved.state.agents.length, 1);
    assert.equal(saved.state.status, 'interrupted');
    assert.equal(saved.state.resultSummary, null);
    assert.equal(Object.keys(saved.state.receipts).length, 0);
    const messages = saved.sessions.flatMap(session => SessionManager.open(
      store.path(`runs/${saved.state.runId}`, session.path)).buildSessionContext().messages);
    const errors = results(messages, invalid.tool).filter(m => m.isError);
    assert.equal(errors.length, 1); assert(plain(errors[0]).length > 0);
  });
}

test('failed submission publication never resumes a parent or manufactures a completed result', async t => {
  const { options, contexts, interrupted } = await setup(t);
  const save = AgentWorkflow.prototype.save;
  t.mock.method(AgentWorkflow.prototype, 'save', async function() {
    if (this.state.pendingAction?.kind === 'finish' && this.state.activeAgentId === 'agent-002') {
      this.publishCheckpoint = async () => { throw Error('Injected publication failure'); };
    }
    return save.call(this);
  });
  options.scenario.responses = [spawn('coordinator', 'leaf'), finish('leaf')];
  const saved = await interrupted();
  assert.equal(contexts.length, 2); assert.equal(saved.state.resultSummary, null);
  assert(saved.state.agents.every(a => a.result === null && a.outcome === null));
  assert.equal(saved.state.pendingAction.kind, 'finish', 'durable intent is retained for explicit recovery, not replayed');
});

test('an acknowledgment differing from the accepted report cannot settle or resume the parent', async t => {
  const { options, contexts, interrupted } = await setup(t);
  const action = AgentWorkflow.prototype.action;
  t.mock.method(AgentWorkflow.prototype, 'action', async function(...args) {
    const result = await action.apply(this, args);
    return args[3] === 'update_goal' ? { ...result, report: 'Unexpected replacement' } : result;
  });
  options.scenario.responses = [spawn('coordinator', 'leaf'), finish('leaf')];
  const saved = await interrupted();
  assert.equal(contexts.length, 2); assert.equal(saved.state.status, 'interrupted');
  assert(saved.state.agents.every(a => a.result === null && a.outcome === null));
  assert.equal(saved.state.resultSummary, null);
});

test('pre-v14 frozen configuration and session endings remain readable', async t => {
  const { run } = await setup(t);
  const { saved } = await run();
  const historical = structuredClone(saved.state);
  historical.configuration.toolCatalogVersion = 'refainery-tools-v13';
  for (const definition of historical.configuration.agents) {
    definition.availableTools.push('get_task', 'context_get');
    definition.prompts.contextLimit = { text: 'Write a handover.', tools: [] };
    definition.prompts.contextResume = { text: 'Continue.', tools: ['context_get'] };
  }
  for (const agent of historical.agents) {
    delete agent.outcome;
    for (const session of agent.sessions) session.stopReason = 'final-response';
  }
  validateAgentCheckpoint(historical);
});
