// Provider admission and durable workflow settlement, exercised directly on the
// backend classes: the HostConversation seat/timer contract, the AgentWorkflow
// report and receipt gates against the coordinator database, and the HTTP
// separation of native session rows from queued request rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { DatabaseSync } from 'node:sqlite';
import { HostConversation } from '../source/backend/host-runner.ts';
import { ProviderScheduler } from '../source/backend/scheduler.ts';
import { CoordinatorState } from '../source/backend/coordinator-state.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { createAppServer } from '../source/server.ts';
import { fixtureGuidance, writeGuidance } from './helpers/guidance.mjs';
import { piSessionsFixture } from './helpers/pi-sessions.mjs';

// Captured before any test spies on the global timer APIs (t.mock.method wrappers
// would otherwise count the harness's own waits).
const realSetTimeout = globalThis.setTimeout;
const delay = ms => new Promise(resolve => realSetTimeout(resolve, ms));

// A minimal native transcript: session header bound to the workspace plus one
// complete assistant message, so the durable post-prompt read succeeds.
const transcript = (sessionId, workspace) =>
  JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd: workspace }) + '\n' +
  JSON.stringify({ type: 'message', id: 'reply', parentId: null,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Phase reply' }], stopReason: 'stop' } }) + '\n';

/** HostConversation with a fake PiRpc/control server and a real ProviderScheduler.
 * The fake RPC consumes the pending lifecycle phase from inside the prompt the way
 * production Pi does through the worker socket. `mode` selects prompt behaviour:
 * 'hold' keeps the provider call open, 'fail' throws like a broken provider. */
async function hostFixture(t, { capacity = 1, mode = 'hold' } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'refainery-host-seat-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const tmp = join(workspace, 'pi-tmp');
  await mkdir(tmp);
  const sessionId = 'run-fixture-agent-001';
  const sessionFile = join(workspace, 'session.jsonl');
  await writeFile(sessionFile, transcript(sessionId, workspace));
  const scheduler = new ProviderScheduler({ fixture: capacity });
  const slot = scheduler.session({ requestId: 'request-x', agentId: 'agent-001', provider: 'fixture', model: 'm', priority: 'user-initiated' });
  const state = { entries: 0, aborts: 0, drains: 0, heldAtEntry: undefined };
  let resolveEntered, resolveDrained, resolvePrompt;
  const events = {
    entered: new Promise(resolve => { resolveEntered = resolve; }),
    drained: new Promise(resolve => { resolveDrained = resolve; }),
    promptReturned: new Promise(resolve => { resolvePrompt = resolve; }),
    resolvePrompt: () => resolvePrompt(),
  };
  const worker = { current: undefined };
  const rpc = {
    prompt: async () => {
      state.entries++;
      state.heldAtEntry = slot.held;
      resolveEntered();
      // Production Pi fetches the lifecycle notice via the worker socket first.
      await worker.current.startPhase();
      if (mode === 'fail') throw new Error('Provider exploded mid-phase');
      if (mode === 'hold') await events.promptReturned;
      return { aborted: false };
    },
    abort: async () => { state.aborts++; },
    close: async () => {},
  };
  const server = { drain: async () => { state.drains++; resolveDrained(); }, close: async () => {} };
  const flow = { configuration: { guidance: fixtureGuidance }, requiresRecovery: false, recordInference() {} };
  const binding = {
    instanceId: 'agent-001',
    lifecycle: { firstReply: { text: '', tools: [] }, finalAnswer: { text: '', tools: [] }, spawnFinished: { text: '', tools: [] } },
    action: async () => ({}), injectedAction: async () => ({}), yielded: () => true,
  };
  worker.current = new HostConversation(flow, workspace, sessionFile, sessionId, binding, rpc, server, tmp, slot);
  const firstPrompt = { event: 'firstPrompt', message: { text: 'go', tools: [] } };
  return { scheduler, slot, state, events, conversation: worker.current, firstPrompt };
}

// @relation(RF-SWT-FLOOR-023, scope=line, role=Test)
test('a prompted phase acquires its provider seat before prompting Pi and releases it when the phase returns', async t => {
  const { scheduler, slot, state, events, conversation, firstPrompt } = await hostFixture(t);
  const observer = scheduler.session({ requestId: 'request-observer', agentId: 'agent-000', provider: 'fixture', model: 'm', priority: 'user-initiated' });
  await observer.acquire(); // The only seat is occupied, so admission must block the phase.
  const phase = conversation.prompt(firstPrompt, 0);
  await delay(25);
  assert.equal(state.entries, 0, 'the Pi RPC prompt is not entered without a seat');
  observer.release();
  await events.entered; // Seat acquired, provider call underway, result read still pending.
  assert.equal(slot.held, true, 'the seat is held before and during the Pi RPC prompt');
  let admitted = false;
  const competing = observer.acquire().then(() => { admitted = true; });
  await delay(25);
  assert.equal(admitted, false, 'the seat stays held across the prompt, its tool calls and the durable result read');
  events.resolvePrompt();
  await phase;
  assert.equal(slot.held, false, 'the returning phase releases its seat');
  await competing;
  assert.equal(admitted, true, 'the released seat admits the waiter');
  slot.close(); observer.close();
});

// @relation(RF-SWT-FLOOR-023, scope=line, role=Test)
test('a failing prompted phase releases its seat on the failure path', async t => {
  const { slot, state, events, conversation, firstPrompt } = await hostFixture(t, { mode: 'fail' });
  const phase = conversation.prompt(firstPrompt, 0);
  await events.entered;
  assert.equal(state.entries, 1);
  assert.equal(state.heldAtEntry, true, 'the seat is held when the provider call begins');
  await assert.rejects(phase, /Provider exploded mid-phase/);
  assert.equal(slot.held, false, 'a failed phase releases its seat');
  slot.close();
});

// @relation(RF-SWT-FLOOR-024, scope=line, role=Test)
test('a positive prompt timeout arms exactly that timer and clears it during phase cleanup', async t => {
  const { slot, events, conversation, firstPrompt } = await hostFixture(t);
  const arm = t.mock.method(globalThis, 'setTimeout');
  const cancel = t.mock.method(globalThis, 'clearTimeout');
  const phase = conversation.prompt(firstPrompt, 60_000);
  await events.entered;
  assert.deepEqual(arm.mock.calls.map(call => call.arguments[1]), [60_000],
    'the timer is armed once with the configured positive timeout');
  const armed = arm.mock.calls[0].result;
  events.resolvePrompt();
  await phase;
  assert.ok(cancel.mock.calls.some(call => call.arguments[0] === armed),
    'phase cleanup clears the armed prompt timer');
  slot.close();
});

// @relation(RF-SWT-FLOOR-024, scope=line, role=Test)
test('a non-positive prompt timeout never arms a timer even while the phase stays unresolved', async t => {
  const { slot, state, events, conversation, firstPrompt } = await hostFixture(t);
  const arm = t.mock.method(globalThis, 'setTimeout');
  const phase = conversation.prompt(firstPrompt, 0);
  await events.entered;
  await delay(50); // A timer armed with the non-positive value would have fired by now.
  assert.equal(arm.mock.callCount(), 0, 'a timeout of 0 never arms the abort timer');
  assert.equal(state.aborts, 0);
  events.resolvePrompt();
  await phase;
  assert.equal(state.aborts, 0, 'the phase returns without an abort');
  slot.close();
});

// @relation(RF-SWT-FLOOR-024, scope=line, role=Test)
test('prompt timer expiry triggers abort while the provider call runs, and cleanup releases the seat', async t => {
  const { slot, state, events, conversation, firstPrompt } = await hostFixture(t);
  const phase = conversation.prompt(firstPrompt, 250);
  await events.entered;
  assert.equal(state.aborts, 0, 'no abort before expiry');
  await events.drained; // Only the expiry-triggered abort closes the worker control server.
  assert.equal(state.aborts, 1, 'timer expiry triggers abort');
  assert.equal(state.entries, 1, 'the abort fired while the prompted phase was still running');
  events.resolvePrompt(); // The provider call unwinds after the abort, as real Pi does.
  await assert.rejects(phase, /Host Pi prompt timed out/);
  assert.equal(slot.held, false, 'the aborted phase releases its seat in cleanup');
  slot.close();
});

// @relation(RF-SWT-FLOOR-024, scope=line, role=Test)
test('the prompt timer arms only after admission, never while the phase waits for a seat', async t => {
  const { scheduler, slot, state, events, conversation, firstPrompt } = await hostFixture(t);
  const observer = scheduler.session({ requestId: 'request-observer', agentId: 'agent-000', provider: 'fixture', model: 'm', priority: 'user-initiated' });
  await observer.acquire(); // The sole seat is taken, so the phase queues behind it.
  const phase = conversation.prompt(firstPrompt, 250);
  const released = delay(600).then(() => observer.release());
  await events.entered; // Admission happened only after the release, 350 ms after the timeout value elapsed.
  await released;
  assert.equal(state.entries, 1, 'the provider call begins only after admission');
  await events.drained; // The timer was armed post-admission, so it expires ~250 ms after entry.
  assert.equal(state.aborts, 1, 'the post-admission timer expires and aborts');
  events.resolvePrompt(); // The provider call unwinds after the abort, as real Pi does.
  await assert.rejects(phase, /Host Pi prompt timed out/);
  assert.equal(slot.held, false);
  slot.close(); observer.close();
});

const json = (path, value) => writeFile(path, JSON.stringify(value));
const yaml = (path, value) => writeFile(path, stringify(value));

// Same frozen catalog shape as tests/agent-tree.test.mjs.
async function workflowFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-settlement-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config'), storage = join(root, 'storage');
  await mkdir(join(config, 'agents'), { recursive: true }); await mkdir(storage);
  await writeGuidance(config);
  await json(join(config, 'agents.json'), { schemaVersion: 3, rootAgent: 'coordinator', agents: ['coordinator', 'implementer', 'tester'] });
  for (const [id, allowedAgents] of [['coordinator', ['implementer', 'tester']], ['implementer', ['tester', 'implementer']], ['tester', []]]) {
    await yaml(join(config, `agents/${id}.yaml`), { schemaVersion: 3, id, name: id, extends: 'builtin:agent',
      instructions: `Specialized ${id} instructions.`, allowedAgents,
      availableTools: ['get_goal', 'update_goal', 'read', 'write', 'edit', 'bash',
        ...(allowedAgents.length ? ['spawn_agent'] : [])],
    });
  }
  const configuration = await loadAgentConfiguration(config);
  const state = join(root, 'state');
  const db = await CoordinatorState.open(state);
  t.after(() => db.close());
  const durable = new DatabaseSync(join(state, 'coordinator.sqlite'), { readOnly: true });
  t.after(() => durable.close());
  const checkpoint = requestId => JSON.parse(durable.prepare('SELECT checkpoint FROM runs WHERE request_id = ?')
    .get(requestId).checkpoint);
  const start = (prompt, rootAgent = 'coordinator') => {
    const { request } = db.submit({ prompt, rootAgent, source: 'test' });
    db.claim(request.id);
    return { request, flow: new AgentWorkflow(db, request, configuration) };
  };
  return { db, durable, checkpoint, start };
}

// @relation(RF-SWT-FLOOR-030, scope=line, role=Test)
test('update_goal rejects any outcome outside complete/failed/blocked or a blank report before recording intent', async t => {
  const { checkpoint, start } = await workflowFixture(t);
  const { request, flow } = start('Root goal');
  flow.startSession('agent-001', 'session-root');
  const invalid = [
    { status: 'complete' }, { status: 'complete', report: '' }, { status: 'complete', report: '   ' },
    { status: 'complete', report: '\n\t ' }, { status: 'complete', report: 42 },
    { report: 'A report without a status' }, { status: 'done', report: 'Verdict' },
    { status: 'completed', report: 'Verdict' }, { status: 'COMPLETE', report: 'Verdict' },
    { status: '', report: 'Verdict' }, { status: null, report: 'Verdict' },
    { status: 'complete', report: 'Verdict', extra: true },
  ];
  for (const [index, args] of invalid.entries()) {
    await assert.rejects(flow.action('agent-001', 'session-root', `bad-${index}`, 'update_goal', args),
      /Invalid goal submission|Invalid text/, JSON.stringify(args));
  }
  assert.deepEqual(flow.state.pending, {}, 'a rejected submission records no terminal intent');
  assert.deepEqual(flow.state.receipts, {}, 'a rejected submission records no receipt');
  assert.deepEqual(checkpoint(request.id).pending, {}, 'nothing rejected was persisted as intent');
});

// @relation(RF-SWT-FLOOR-030, scope=line, role=Test)
test('a valid root report is preserved verbatim and settlement maps complete, failed and blocked into coordinator state', async t => {
  const { db, checkpoint, start } = await workflowFixture(t);
  const mapping = [['complete', 'completed'], ['failed', 'failed'], ['blocked', 'blocked']];
  for (const [index, [outcome, status]] of mapping.entries()) {
    const { request, flow } = start(`Root goal ${index}`);
    flow.startSession('agent-001', `session-root-${index}`);
    const report = index === 0 ? ' Exact  雪 report \n keep ' : `Verdict ${outcome} `;
    const result = await flow.action('agent-001', `session-root-${index}`, 'fin', 'update_goal', { status: outcome, report });
    assert.equal(result.report, report, 'the accepted result keeps the report verbatim');
    const pending = checkpoint(request.id);
    assert.equal(pending.pending['agent-001'].kind, 'finish');
    assert.equal(pending.pending['agent-001'].report, report, 'the report is durably preserved verbatim before settlement');
    assert.equal(pending.receipts[`session-root-${index}:fin`].action, 'update_goal');
    assert.deepEqual(pending.receipts[`session-root-${index}:fin`].result, result);
    assert.deepEqual(flow.settle('agent-001', [{ role: 'toolResult', toolCallId: 'fin', toolName: 'update_goal', details: result }]), []);
    assert.equal(checkpoint(request.id).status, status, `outcome ${outcome} settles as ${status}`);
    assert.equal(db.get(request.id).status, status, 'the coordinator request row carries the mapped status');
  }
});

// @relation(RF-SWT-FLOOR-030, scope=line, role=Test)
test('settling a child result reactivates its parent without finalizing the request', async t => {
  const { db, start } = await workflowFixture(t);
  const { request, flow } = start('Delegating root');
  flow.startSession('agent-001', 'session-root');
  const spawned = await flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent',
    { kind: 'implementer', title: 'Child task', goal: 'Do the child work' });
  flow.settle('agent-001', [{ role: 'toolResult', toolCallId: 'spawn', toolName: 'spawn_agent', details: spawned }]);
  // No report exists yet, so delivery stays parked and the parent keeps waiting.
  assert.equal(flow.deliverReady('agent-001'), null);
  flow.startSession('agent-002', 'session-child');
  const report = ' Child verbatim 雪 ';
  const finished = await flow.action('agent-002', 'session-child', 'child-fin', 'update_goal', { status: 'complete', report });
  assert.deepEqual(flow.settle('agent-002', [{ role: 'toolResult', toolCallId: 'child-fin', toolName: 'update_goal', details: finished }]), []);
  assert.equal(flow.instance('agent-002').status, 'completed');
  assert.equal(flow.instance('agent-001').status, 'waiting');
  assert.deepEqual(flow.deliverReady('agent-001'), [flow.childResult('agent-002')]);
  assert.equal(flow.instance('agent-001').status, 'running');
  assert.equal(flow.deliverReady('agent-001'), null, 'a delivered report is never delivered twice');
  assert.equal(flow.childResult('agent-002').report, report, 'the verbatim child report is returned to the parent');
  assert.equal(flow.state.status, 'running', 'a child result never finalizes the request');
  assert.equal(db.get(request.id).status, 'running');
});

// @relation(RF-SWT-FLOOR-039, scope=line, role=Test)
test('terminal intent and its receipt are durably committed before the tool returns success to Pi', async t => {
  const { checkpoint, start } = await workflowFixture(t);
  const { request, flow } = start('Root goal');
  flow.startSession('agent-001', 'session-root');
  const args = { kind: 'implementer', title: 'Delegation', goal: 'Assignment for implementer' };
  const result = await flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent', args);
  // A second database connection only observes committed transactions.
  const committed = checkpoint(request.id);
  assert.equal(committed.receipts['session-root:spawn'].action, 'spawn_agent');
  assert.deepEqual(committed.receipts['session-root:spawn'].result, result);
  assert.deepEqual(committed.pending['agent-001'], { kind: 'assign', children: [{ childId: 'agent-002', callId: 'spawn' }] });
  assert.deepEqual(committed.agents.map(agent => agent.status), ['running', 'staged']);
});

// @relation(RF-SWT-FLOOR-039, scope=line, role=Test)
test('settlement requires a non-error tool result matching call ID, receipt tool name and details', async t => {
  const { checkpoint, start } = await workflowFixture(t);
  const { request, flow } = start('Root goal');
  flow.startSession('agent-001', 'session-root');
  const result = await flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent',
    { kind: 'implementer', title: 'Delegation', goal: 'Assignment for implementer' });
  const valid = { role: 'toolResult', toolCallId: 'spawn', toolName: 'spawn_agent', details: result };
  const rejected = [
    undefined, { role: 'assistant' }, { ...valid, toolCallId: 'other' }, { ...valid, isError: true },
    { ...valid, toolName: 'bash' }, { ...valid, details: { agentID: 'agent-999', title: 'Delegation' } },
  ];
  for (const message of rejected) {
    assert.throws(() => flow.settle('agent-001', message ? [message] : []), /durable Pi tool result/, JSON.stringify(message));
    assert.equal(flow.instance('agent-001').status, 'running', 'a mismatched result never parks the parent');
    assert.throws(() => flow.startSession('agent-002', 'session-child'), /cannot start/,
      'a mismatched result never finalizes the assignment');
  }
  const second = await flow.action('agent-001', 'session-root', 'spawn-2', 'spawn_agent',
    { kind: 'implementer', title: 'Another child', goal: 'Independent assignment' });
  const validSecond = { ...valid, toolCallId: 'spawn-2', details: second };
  assert.throws(() => flow.settle('agent-001', [valid]), /durable Pi tool result/);
  assert.throws(() => flow.settle('agent-001', [valid, valid, validSecond]), /durable Pi tool result/);
  assert.deepEqual(flow.state.agents.map(agent => agent.status), ['running', 'staged', 'staged']);
  assert.deepEqual(flow.settle('agent-001', [valid, validSecond]), ['agent-002', 'agent-003']);
  const settled = checkpoint(request.id);
  assert.deepEqual(settled.pending, {}, 'settlement durably clears the pending intent');
  assert.deepEqual(settled.agents.map(agent => agent.status), ['waiting', 'ready', 'ready']);
  assert.deepEqual(settled.agents[0].waitingFor, ['agent-002', 'agent-003']);
});

// @relation(RF-SWT-FLOOR-033, scope=line, role=Test)
test('the session list returns only native transcript rows while queued requests stay on the request interface', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-list-split-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = { root, ...await piSessionsFixture(root) };
  const db = CoordinatorState.memory();
  t.after(() => db.close());
  db.submit({ prompt: 'Queue fixture goal', rootAgent: 'assistant', source: 'test' });
  const dispatch = { enabled: () => true, busy: () => false, activeRequests: () => db.active(), requestStatus: id => db.get(id) };
  const server = createAppServer(dispatch, undefined, f.cache, f.sessions, f.state);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const sessionsResponse = await fetch(`${origin}/api/pi-sessions`);
  const sessionsText = await sessionsResponse.text();
  const { sessions } = JSON.parse(sessionsText);
  assert.equal(sessionsResponse.status, 200);
  assert.deepEqual(sessions.map(session => session.title).sort(), ['Desktop conversation', 'Managed conversation'],
    'the HTTP session list is derived from the native Pi session files');
  assert.ok(!sessionsText.includes('Queue fixture goal'), 'queued requests are not synthesized as transcript rows');
  assert.ok(!sessions.some(session => session.status === 'queued'));
  const { requests } = await fetch(`${origin}/api/requests`).then(response => response.json());
  assert.equal(requests.length, 1);
  assert.equal(requests[0].title, 'Queue fixture goal');
  assert.equal(requests[0].status, 'queued', 'the active-request interface returns queued coordinator requests separately');
});
