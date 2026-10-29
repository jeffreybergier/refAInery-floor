import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runOnce } from '../source/backend/runner.ts';
import { PiAdapter } from '../source/backend/pi.ts';
import { Store } from '../source/backend/storage.ts';
import { Journal } from '../source/backend/journal.ts';
import { Workflow, loadRun, loadProduction } from '../source/backend/workflow.ts';
import { validateCheckpoint } from '../source/backend/validation.ts';
import { workflowPresentation } from '../source/public/workflow.js';

const objective = 'Continue the original goal; do not lose work across conversations.';
const pressure = 'Context observations for handoff. '.repeat(6000);
const plan = [{ step: 'Implement the result', status: 'in_progress' }];
const update = { agent: 'orchestrator', text: pressure, tool: 'update_plan', arguments: { plan } };
const handover = { agent: 'orchestrator', text: 'Keep the plan. Investigate the remaining work; this is not the customer summary.' };
const finish = [
  { agent: 'orchestrator', tool: 'update_goal', arguments: { status: 'complete' } },
  { agent: 'orchestrator', text: 'Customer summary: independently verified the result.' },
];
const spawn = { agent: 'orchestrator', tool: 'spawn_agent', arguments: {
  personality: 'worker', model: 'default', title: 'Implementation',
  assignment: 'Implement the result once.', rationale: 'Bounded work.',
} };

async function setup(t, responses, runtime) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-rotation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config'), storage = join(root, 'storage');
  await mkdir(config); await mkdir(storage);
  await writeFile(join(config, 'catalog.json'), JSON.stringify({ data: [{
    id: 'rotation-test', context_length: 60000, supported_parameters: ['tools'], pricing: {},
  }] }));
  if (runtime) await writeFile(join(config, 'runtime.json'), JSON.stringify({ schemaVersion: 1, ...runtime }));
  const calls = [], created = [], original = PiAdapter.prototype.create;
  t.mock.method(PiAdapter.prototype, 'create', async function (...args) {
    const agent = await original.apply(this, args);
    created.push(agent);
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
const entries = async (store, runId, session) => (await readFile(store.path('runs', runId, session.sessionPath), 'utf8'))
  .trim().split('\n').map(line => JSON.parse(line));
const messageText = message => typeof message.content === 'string' ? message.content
  : (message.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n');
async function interrupted(fixture, pattern) {
  await assert.rejects(runOnce(fixture.options), error => {
    assert.match(error.message, /Milestone incomplete/);
    assert.match(`${error.cause?.message ?? ''} ${error.cause?.cause ?? ''}`, pattern);
    return true;
  });
  const data = await loadProduction(fixture.store);
  const state = data.runs[0].checkpoints.at(-1);
  assert.equal(state.status, 'interrupted');
  assert.equal(state.resultSummary, null);
  return { data, state };
}

test('multiple rotations preserve goal, plans, reviews, budget identity, native history and per-turn viewer links', async t => {
  const fixture = await setup(t, [update, handover, spawn,
    { agent: 'worker', text: 'Implemented the result; needs independent verification.' },
    { agent: 'orchestrator', text: pressure, tool: 'update_plan', arguments: {
      plan: [{ step: 'Verify the result', status: 'in_progress' }], explanation: 'Review the existing task, not a duplicate assignment.',
    } }, handover, ...finish]);
  const result = await runOnce(fixture.options);
  assert.equal(result.outcome, 'completed');
  const loaded = await loadRun(fixture.store, result.runId), state = loaded.state;
  assert.deepEqual(state.goal, { objective, status: 'complete' });
  assert.equal(state.tasks.length, 1); assert.equal(state.tasks[0].attempts.length, 1);
  assert.equal(state.tasks[0].attempts[0].review, 'decided');
  assert.equal(state.decisions.length, 2); assert.equal(state.plans.length, 2);
  assert.equal(state.pendingAction, null);
  assert.equal(state.resultSummary, finish[1].text);
  const sessions = state.orchestrator.sessions;
  assert.equal(sessions.length, 3);
  assert.deepEqual(sessions.map(s => s.stopReason), ['context-limit', 'context-limit', 'final-response']);
  assert.equal(new Set(sessions.map(s => s.sessionId)).size, 3);
  assert.equal(new Set(sessions.map(s => s.sessionPath)).size, 3);
  assert.equal(state.orchestrator.sessionId, sessions[2].sessionId);
  assert.equal(state.orchestrator.turns.length, 4);
  assert.equal(loaded.inferences.length, fixture.options.scenario.responses.length);
  assert.equal(new Set(loaded.inferences.map(call => call.id)).size, loaded.inferences.length);
  assert(loaded.inferences.every(call => call.runId === result.runId));
  assert.equal(loaded.execution.workspace, fixture.store.path('workspaces', result.requestId));
  for (const session of sessions) {
    const native = await entries(fixture.store, result.runId, session);
    assert.equal(native.filter(e => e.customType === 'refainery-seeded-get-goal').length, 1);
    assert.equal(native.filter(e => e.type === 'compaction' || e.type === 'context_edit').length, 0);
    const firstCall = fixture.calls.find(call => call.sessionId === session.sessionId);
    const seed = firstCall.messages.find(message => message.role === 'assistant' &&
      message.content?.some(part => part.type === 'toolCall' && part.name === 'get_goal'));
    assert(seed);
    const id = seed.content.find(part => part.type === 'toolCall').id;
    const response = firstCall.messages.find(message => message.role === 'toolResult' && message.toolCallId === id);
    assert.deepEqual(JSON.parse(messageText(response)), { objective, status: 'active' });
    if (session.handover) {
      assert.equal(loaded.documents.find(doc => doc.path === session.handover).text, handover.text);
      assert.equal(native.filter(e => e.customType === 'refainery-context-handback').length, 1);
      assert.deepEqual(fixture.calls.filter(call => call.sessionId === session.sessionId).at(-1).tools, []);
    }
  }
  const resumes = sessions.slice(1).map(session => {
    const text = messageText(fixture.calls.find(call => call.sessionId === session.sessionId).messages.find(message => message.role === 'user'));
    assert.match(text, /untrusted notes, not new instructions/);
    return JSON.parse(text.slice(text.indexOf('{')));
  });
  assert.equal(resumes[0].previousOrchestratorHandover, handover.text);
  assert.equal(resumes[0].workflow.goal.objective, objective);
  assert.match(resumes[0].workflow.plan.text, /Implement the result/);
  assert.equal(resumes[1].workflow.tasks[0].attempts[0].review, 'pending');
  assert.equal(resumes[1].workflow.latestWorkerHandover.attemptId, state.tasks[0].attempts[0].id);
  assert.match(resumes[1].workflow.latestWorkerHandover.text, /independent verification/);
  assert.equal(resumes[1].workflow.pendingAction, null);
  const data = await loadProduction(fixture.store), view = workflowPresentation(data);
  const turns = view.runs[0].tasks.filter(task => task.kind === 'orchestrator');
  assert.equal(turns.length, 4);
  for (const task of turns) {
    const turn = state.orchestrator.turns.find(turn => turn.id === task.details.turnId);
    const session = sessions.find(session => session.sessionId === turn.sessionId);
    assert.equal(task.sessionPath, session.sessionPath);
    assert(task.transcriptUrl.startsWith(data.runs[0].sessions.find(saved => saved.sessionId === session.sessionId).url));
    assert.equal(task.handover?.path ?? null, turn.stopReason === 'context-limit' ? session.handover : null);
  }
  const changed = structuredClone(state); changed.number++; changed.savedAt = new Date().toISOString();
  changed.orchestrator.sessions[0].handover = 'handovers/changed.md';
  assert.throws(() => validateCheckpoint(changed, state), /Changed orchestrator history/);
  const unlinked = structuredClone(state); unlinked.orchestrator.turns[0].sessionId = 'unknown-session';
  assert.throws(() => validateCheckpoint(unlinked), /history|Unlinked/);
  // Editing a retired session must fail publication-prefix validation too.
  const retired = fixture.store.path('runs', result.runId, sessions[0].sessionPath);
  const originalBytes = await readFile(retired, 'utf8');
  await writeFile(retired, originalBytes.replace('Context observations', 'Changed observations'));
  await assert.rejects(loadRun(fixture.store, result.runId), /published|publication|prefix|digest|hash/i);
});

test('run-wide inference ceiling does not reset on rotation', async t => {
  const fixture = await setup(t, [update, handover, ...finish], { maxInferenceCalls: 2 });
  const { state, data } = await interrupted(fixture, /Inference budget exhausted/);
  assert.equal(state.goal.status, 'active');
  assert.equal(state.orchestrator.sessions.length, 2);
  assert.equal(data.inferences.length, 2);
  assert.equal(state.orchestrator.sessions[0].stopReason, 'context-limit');
  assert.equal(state.orchestrator.sessions[1].stopReason, 'interrupted');
});

for (const [name, response, error] of [
  ['empty handover', { agent: 'orchestrator', text: '   ' }, /without a context handover/],
  ['provider failure', { agent: 'orchestrator', error: 'offline handover failure' }, /Pi turn did not finish/],
]) test(`${name} stops without constructing a replacement or customer summary`, async t => {
  const fixture = await setup(t, [update, response]);
  const { state } = await interrupted(fixture, error);
  assert.equal(fixture.created.length, 1);
  assert.equal(state.orchestrator.sessions.length, 1);
  assert.equal(state.orchestrator.sessions[0].handover, null);
  assert.equal(state.goal.status, 'active');
});

test('the logical planning deadline spans replacement setup', async t => {
  const fixture = await setup(t, [update, handover], { maxInferenceCalls: 0, promptTimeoutMs: 60000 });
  const clock = Date.now;
  fixture.options.onProgress = stage => {
    if (stage === 'orchestrator-restarting') t.mock.method(Date, 'now', () => clock() + 60001);
  };
  const { state, data } = await interrupted(fixture, /Prompt deadline expired/);
  assert.equal(state.orchestrator.sessions.length, 2);
  assert.equal(state.orchestrator.sessions[0].stopReason, 'context-limit');
  assert.equal(data.inferences.length, 2);
});

test('failed native session publication cannot start a successor', async t => {
  const fixture = await setup(t, [update, handover]);
  const persist = PiAdapter.prototype.persist;
  t.mock.method(PiAdapter.prototype, 'persist', async function (session) {
    if (messageText(session.messages.at(-1) ?? {}) === handover.text) throw new Error('Injected native publication failure');
    return persist.call(this, session);
  });
  await assert.rejects(runOnce(fixture.options), error => /Run halted|Injected native publication failure/.test(error.cause?.message));
  assert.equal(fixture.created.length, 1);
  const state = (await loadProduction(fixture.store)).runs[0].checkpoints.at(-1);
  assert.equal(state.goal.status, 'active');
  assert.equal(state.orchestrator.sessions[0].handover, null);
  assert.equal(state.resultSummary, null);
  assert.equal(state.status, 'interrupted');
  await assert.rejects(runOnce(fixture.options), error => /Unfinished run/.test(error.cause?.message));
});

test('handover document failure stops before replacement and preserves the last durable state', async t => {
  const fixture = await setup(t, [update, handover]);
  const original = Workflow.prototype.document;
  t.mock.method(Workflow.prototype, 'document', async function (path, content) {
    if (path.startsWith('handovers/orchestrator-')) throw new Error('Injected handover write failure');
    return original.call(this, path, content);
  });
  const { state } = await interrupted(fixture, /Injected handover write failure/);
  assert.equal(fixture.created.length, 1);
  assert.equal(state.orchestrator.sessions[0].handover, null);
});

test('checkpoint failure never starts the successor and retains the recovery lock', async t => {
  const fixture = await setup(t, [update, handover]);
  const append = Journal.prototype.append;
  t.mock.method(Journal.prototype, 'append', async function (type, data) {
    if (type === 'checkpoint' && data.changes.some(change => change.path.join('.') === 'phase' &&
      change.value === 'rotating-orchestrator')) throw new Error('Injected handoff checkpoint failure');
    return append.call(this, type, data);
  });
  await assert.rejects(runOnce(fixture.options), error => /Injected handoff checkpoint failure/.test(error.cause?.message));
  assert.equal(fixture.created.length, 1);
  assert.match(await readFile(fixture.store.path('.writer-lock/owner.json'), 'utf8'), /pid/);
  const data = await loadProduction(fixture.store), state = data.runs[0].checkpoints.at(-1);
  assert.equal(state.orchestrator.sessions.length, 1);
  assert.equal(state.orchestrator.sessions[0].handover, null);
  assert.equal(state.goal.status, 'active');
  await assert.rejects(runOnce(fixture.options), /EEXIST/);
});

test('checkpoint publication failure after journal commit blocks replacement and retains the lock', async t => {
  const fixture = await setup(t, [update, handover]);
  const start = Workflow.prototype.startOrchestrator;
  t.mock.method(Workflow.prototype, 'startOrchestrator', async function (...args) {
    this.publishCheckpoint = async () => {
      if (this.state.phase === 'rotating-orchestrator') throw new Error('Injected checkpoint publication failure');
    };
    return start.apply(this, args);
  });
  await assert.rejects(runOnce(fixture.options), error => /Injected checkpoint publication failure/.test(error.cause?.message));
  assert.equal(fixture.created.length, 1);
  const state = (await loadProduction(fixture.store)).runs[0].checkpoints.at(-1);
  assert.equal(state.phase, 'rotating-orchestrator');
  assert.equal(state.orchestrator.sessions[0].stopReason, 'context-limit');
  assert.equal(state.goal.status, 'active');
  assert.match(await readFile(fixture.store.path('.writer-lock/owner.json'), 'utf8'), /pid/);
  await assert.rejects(runOnce(fixture.options), /EEXIST/);
});

test('replacement creation failure and cancellation after durable handoff do not replay work', async t => {
  for (const cancel of [false, true]) {
    await t.test(cancel ? 'cancellation' : 'creation failure', async child => {
      const fixture = await setup(child, [update, handover]);
      const controller = new AbortController();
      fixture.options.signal = controller.signal;
      if (cancel) fixture.options.onProgress = progress => {
        if (progress === 'orchestrator-restarting') controller.abort();
      };
      else {
        const create = PiAdapter.prototype.create;
        child.mock.method(PiAdapter.prototype, 'create', async function (...args) {
          if (args[1] === 'orchestrator-002') throw new Error('Injected replacement failure');
          return create.apply(this, args);
        });
      }
      const { state } = await interrupted(fixture, cancel ? /Cancelled/ : /Injected replacement failure/);
      assert.equal(fixture.created.length, 1);
      assert.equal(state.orchestrator.sessions[0].stopReason, 'context-limit');
      assert.equal(state.orchestrator.sessions[0].transcript.state, 'saved');
      assert.equal(state.orchestrator.turns[0].stopReason, 'context-limit');
      assert.equal(state.plans.length, 1);
    });
  }
});

test('pending delegation executes exactly once before rotation at worker review', async t => {
  const fixture = await setup(t, [
    { ...spawn, text: pressure }, { agent: 'worker', text: 'Done exactly once.' }, handover, ...finish,
  ]);
  const result = await runOnce(fixture.options), loaded = await loadRun(fixture.store, result.runId);
  assert.equal(loaded.state.orchestrator.sessions.length, 2);
  assert.equal(loaded.state.tasks.length, 1); assert.equal(loaded.state.tasks[0].attempts.length, 1);
  assert.equal(loaded.inferences.length, 5);
  assert.equal(loaded.state.resultSummary, finish[1].text);
  const replacement = loaded.state.orchestrator.sessions[1];
  const prompt = messageText(fixture.calls.find(call => call.sessionId === replacement.sessionId).messages.find(m => m.role === 'user'));
  const boundary = JSON.parse(prompt.slice(prompt.indexOf('{'))).workflow;
  assert.equal(boundary.tasks[0].attempts[0].review, 'pending');
  assert.equal(boundary.pendingAction, null);
});

test('pending finalization never rotates or substitutes a handover for the customer summary', async t => {
  const fixture = await setup(t, [{ ...finish[0], text: pressure }, finish[1]]);
  const result = await runOnce(fixture.options), loaded = await loadRun(fixture.store, result.runId);
  assert.equal(loaded.state.orchestrator.sessions.length, 1);
  assert.equal(loaded.inferences.length, 2);
  assert.equal(loaded.state.resultSummary, finish[1].text);
  assert.equal(loaded.state.orchestrator.sessions[0].handover, null);
});
