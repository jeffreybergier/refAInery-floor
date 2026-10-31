import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runOnce } from '../source/backend/runner.ts';
import { PiAdapter } from '../source/backend/pi.ts';
import { Store } from '../source/backend/storage.ts';
import { Journal } from '../source/backend/journal.ts';
import { loadRun, loadProduction } from '../source/backend/workflow.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { validateAgentCheckpoint } from '../source/backend/agent-validation.ts';
import { writeCatalog } from './helpers/catalog.mjs';

const objective = 'Continue the original goal; do not lose work across conversations.';
const pressure = 'Context observations for handoff. '.repeat(6000);
const update = { agent: 'orchestrator', text: pressure, tool: 'get_goal', arguments: {} };
const handover = { agent: 'orchestrator', text: 'Preserve progress. Investigate the remaining work; this is not the customer summary.' };
const finish = [
  { agent: 'orchestrator', tool: 'update_goal', arguments: { status: 'complete' } },
  { agent: 'orchestrator', text: 'Customer summary: independently verified the result.' },
];
const spawn = { agent: 'orchestrator', tool: 'spawn_agent', arguments: {
  agent: 'worker', title: 'Implementation', task: 'Implement the result once.',
} };
async function setup(t, responses, runtime) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-rotation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config'), storage = join(root, 'storage');
  await mkdir(config); await mkdir(storage); await writeCatalog(config);
  await writeFile(join(config, 'catalog.json'), JSON.stringify({ data: [{
    id: 'rotation-test', context_length: 60000, supported_parameters: ['tools'], pricing: {},
  }] }));
  if (runtime) await writeFile(join(config, 'runtime.json'), JSON.stringify({ schemaVersion: 1, ...runtime }));
  const calls = [], created = [], original = PiAdapter.prototype.create;
  t.mock.method(PiAdapter.prototype, 'create', async function (...args) {
    const agent = await original.apply(this, args); created.push(agent);
    const stream = agent.session.agent.streamFunction;
    agent.session.agent.streamFunction = (model, context, options) => {
      calls.push({ sessionId: agent.sessionId, messages: structuredClone(context.messages),
        tools: context.tools?.map(tool => tool.name) ?? [] });
      return stream(model, context, options);
    };
    return agent;
  });
  return { calls, created, store: new Store(storage), options: {
    config, storage, prompt: objective, selectedModel: 'rotation-test', contextWindow: 60000,
    compactionReserveTokens: 20000, registryURL: join(config, 'catalog.json'), apiKey: '',
    scenario: { prompt: objective, responses },
  } };
}
const sessions = state => state.agents[0].sessions;
const messageText = message => typeof message.content === 'string' ? message.content
  : (message.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n');
async function interrupted(fixture, pattern) {
  await assert.rejects(runOnce(fixture.options), error => {
    assert.match(error.message, /Agent run interrupted/);
    assert.match(`${error.cause?.message ?? ''} ${error.cause?.cause ?? ''}`, pattern); return true;
  });
  const data = await loadProduction(fixture.store), state = data.runs[0].checkpoints.at(-1);
  assert.equal(state.status, 'interrupted'); assert.equal(state.resultSummary, null);
  return { data, state };
}

test('multiple rotations preserve instance, goal, child results, budget identity and native history', async t => {
  const fixture = await setup(t, [update, handover, spawn,
    { agent: 'worker', text: 'Implemented the result; needs independent verification.' }, update, handover, ...finish]);
  const result = await runOnce(fixture.options), loaded = await loadRun(fixture.store, result.runId), state = loaded.state;
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(state.goal, { objective, status: 'complete' });
  assert.equal(state.agents.length, 2); assert.equal(state.agents[1].sessions.length, 1);
  assert.equal(state.pendingAction, null); assert.equal(state.resultSummary, finish[1].text);
  assert.deepEqual(sessions(state).map(s => s.stopReason), ['context-limit', 'context-limit', 'final-response']);
  assert.equal(new Set(sessions(state).map(s => s.sessionId)).size, 3);
  assert.equal(loaded.inferences.length, fixture.options.scenario.responses.length);
  assert.equal(new Set(loaded.inferences.map(call => call.id)).size, loaded.inferences.length);
  for (const session of sessions(state)) {
    const native = (await readFile(fixture.store.path('runs', result.runId, session.sessionPath), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(native.filter(e => e.customType === 'refainery-seeded-get-goal').length, 1);
    assert.equal(native.filter(e => e.type === 'compaction' || e.type === 'context_edit').length, 0);
    if (session.stopReason === 'context-limit') {
      assert.equal(loaded.documents.find(doc => doc.path === session.handover).text, handover.text);
      assert.equal(native.filter(e => e.customType === 'refainery-context-handback').length, 1);
      assert.deepEqual(fixture.calls.filter(call => call.sessionId === session.sessionId).at(-1).tools, []);
    }
  }
  const resumes = sessions(state).slice(1).map(session => {
    const text = messageText(fixture.calls.find(call => call.sessionId === session.sessionId).messages.find(m => m.role === 'user'));
    return JSON.parse(text.slice(text.indexOf('{')));
  });
  assert.equal(resumes[0].handover, handover.text); assert.equal(resumes[0].goal.objective, objective);
  assert.equal(resumes[1].children[0].status, 'completed');
  assert.match(resumes[1].children[0].result, /independent verification/);
  const changed = structuredClone(state); changed.number++; changed.savedAt = new Date().toISOString();
  changed.agents[0].sessions[0].handover = 'handovers/changed.md';
  assert.throws(() => validateAgentCheckpoint(changed, state));
  const retired = fixture.store.path('runs', result.runId, sessions(state)[0].sessionPath);
  await writeFile(retired, (await readFile(retired, 'utf8')).replace('Context observations', 'Changed observations'));
  await assert.rejects(loadRun(fixture.store, result.runId), /published|publication|prefix|digest|hash/i);
});

test('run-wide inference ceiling does not reset on rotation', async t => {
  const fixture = await setup(t, [update, handover, ...finish], { maxInferenceCalls: 2 });
  const { state, data } = await interrupted(fixture, /Inference budget exhausted/);
  assert.equal(state.goal.status, 'active'); assert.equal(data.inferences.length, 2);
  assert.deepEqual(sessions(state).map(s => s.stopReason), ['context-limit', 'interrupted']);
});
for (const [name, response, error] of [
  ['empty handover', { agent: 'orchestrator', text: '   ' }, /without a final response/],
  ['provider failure', { agent: 'orchestrator', error: 'offline handover failure' }, /Pi turn did not finish/],
]) test(`${name} stops without replacement or customer summary`, async t => {
  const fixture = await setup(t, [update, response]);
  const { state } = await interrupted(fixture, error);
  assert.equal(fixture.created.length, 1); assert.equal(sessions(state)[0].handover, null);
  assert.equal(state.goal.status, 'active');
});

test('the logical planning deadline spans replacement setup', async t => {
  const fixture = await setup(t, [update, handover], { maxInferenceCalls: 0, promptTimeoutMs: 60000 });
  const clock = Date.now;
  fixture.options.onProgress = stage => {
    if (stage === 'agent-starting' && fixture.created.length) t.mock.method(Date, 'now', () => clock() + 60001);
  };
  const { state, data } = await interrupted(fixture, /Prompt deadline expired/);
  assert.equal(sessions(state).length, 2); assert.equal(data.inferences.length, 2);
});

test('failed native session publication cannot start a successor', async t => {
  const fixture = await setup(t, [update, handover]), persist = PiAdapter.prototype.persist;
  t.mock.method(PiAdapter.prototype, 'persist', async function (session) {
    if (messageText(session.messages.at(-1) ?? {}) === handover.text) throw new Error('Injected native publication failure');
    return persist.call(this, session);
  });
  await assert.rejects(runOnce(fixture.options), error => /Run halted|Injected native publication failure/.test(error.cause?.message));
  assert.equal(fixture.created.length, 1);
  const state = (await loadProduction(fixture.store)).runs[0].checkpoints.at(-1);
  assert.equal(sessions(state)[0].handover, null); assert.equal(state.resultSummary, null);
  await assert.rejects(runOnce(fixture.options), error => /Unfinished run/.test(error.cause?.message));
});

test('handover document failure stops before replacement', async t => {
  const fixture = await setup(t, [update, handover]), original = AgentWorkflow.prototype.document;
  t.mock.method(AgentWorkflow.prototype, 'document', async function (path, content) {
    if (path.startsWith('handovers/')) throw new Error('Injected handover write failure');
    return original.call(this, path, content);
  });
  const { state } = await interrupted(fixture, /Injected handover write failure/);
  assert.equal(fixture.created.length, 1); assert.equal(sessions(state)[0].handover, null);
});

test('checkpoint failure never starts a successor and retains the recovery lock', async t => {
  const fixture = await setup(t, [update, handover]), append = Journal.prototype.append;
  t.mock.method(Journal.prototype, 'append', async function (type, data) {
    if (type === 'checkpoint' && data.changes.some(change => change.path.join('.') === 'phase' &&
      change.value === 'rotating-agent')) throw new Error('Injected handoff checkpoint failure');
    return append.call(this, type, data);
  });
  await assert.rejects(runOnce(fixture.options), error => /Injected handoff checkpoint failure/.test(error.cause?.message));
  assert.equal(fixture.created.length, 1);
  assert.match(await readFile(fixture.store.path('.writer-lock/owner.json'), 'utf8'), /pid/);
  const state = (await loadProduction(fixture.store)).runs[0].checkpoints.at(-1);
  assert.equal(sessions(state)[0].handover, null);
  await assert.rejects(runOnce(fixture.options), /EEXIST/);
});

test('checkpoint publication failure after journal commit blocks replacement and retains the lock', async t => {
  const fixture = await setup(t, [update, handover]), start = AgentWorkflow.prototype.startSession;
  t.mock.method(AgentWorkflow.prototype, 'startSession', async function (...args) {
    this.publishCheckpoint = async () => {
      if (this.state.phase === 'rotating-agent') throw new Error('Injected checkpoint publication failure');
    };
    return start.apply(this, args);
  });
  await assert.rejects(runOnce(fixture.options), error => /Injected checkpoint publication failure/.test(error.cause?.message));
  assert.equal(fixture.created.length, 1);
  const state = (await loadProduction(fixture.store)).runs[0].checkpoints.at(-1);
  assert.equal(state.phase, 'rotating-agent'); assert.equal(sessions(state)[0].stopReason, 'context-limit');
  assert.match(await readFile(fixture.store.path('.writer-lock/owner.json'), 'utf8'), /pid/);
  await assert.rejects(runOnce(fixture.options), /EEXIST/);
});

test('replacement creation failure and cancellation after durable handoff do not replay work', async t => {
  for (const cancel of [false, true]) await t.test(cancel ? 'cancellation' : 'creation failure', async child => {
    const fixture = await setup(child, [update, handover]), controller = new AbortController();
    fixture.options.signal = controller.signal;
    if (cancel) fixture.options.onProgress = progress => {
      if (progress === 'agent-starting' && fixture.created.length) controller.abort();
    };
    else {
      const create = PiAdapter.prototype.create;
      child.mock.method(PiAdapter.prototype, 'create', async function (...args) {
        if (args[1] === 'agent-001-002') throw new Error('Injected replacement failure');
        return create.apply(this, args);
      });
    }
    const { state } = await interrupted(fixture, cancel ? /Cancelled/ : /Injected replacement failure/);
    assert.equal(fixture.created.length, 1); assert.equal(sessions(state)[0].stopReason, 'context-limit');
    assert.equal(sessions(state)[0].transcript.state, 'saved');
  });
});

test('pending delegation executes exactly once before rotation at child review', async t => {
  const fixture = await setup(t, [{ ...spawn, text: pressure }, { agent: 'worker', text: 'Done exactly once.' }, handover, ...finish]);
  const result = await runOnce(fixture.options), loaded = await loadRun(fixture.store, result.runId);
  assert.equal(sessions(loaded.state).length, 2); assert.equal(loaded.state.agents.length, 2);
  assert.equal(loaded.state.agents[1].sessions.length, 1); assert.equal(loaded.inferences.length, 5);
  assert.equal(loaded.state.resultSummary, finish[1].text);
});

test('pending finalization never rotates or substitutes a handover for the customer summary', async t => {
  const fixture = await setup(t, [{ ...finish[0], text: pressure }, finish[1]]);
  const result = await runOnce(fixture.options), loaded = await loadRun(fixture.store, result.runId);
  assert.equal(sessions(loaded.state).length, 1); assert.equal(loaded.inferences.length, 2);
  assert.equal(loaded.state.resultSummary, finish[1].text);
  assert.equal(sessions(loaded.state)[0].stopReason, 'final-response');
});
