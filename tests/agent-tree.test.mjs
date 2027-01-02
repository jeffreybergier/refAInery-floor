import test from 'node:test';
import { writeGuidance } from './helpers/guidance.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { tmpdir } from 'node:os';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { CoordinatorState } from '../source/backend/coordinator-state.ts';
import { ProviderScheduler } from '../source/backend/scheduler.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';

const json = (path, value) => writeFile(path, JSON.stringify(value));
const yaml = (path, value) => writeFile(path, stringify(value));
const readYAML = async path => parse(await readFile(path, 'utf8'));
const spawn = (agent, child) => ({ agent, tool: 'spawn_agent', arguments: {
  kind: child, title: 'Delegation', goal: `Assignment for ${child}`,
} });
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-tree-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config'), storage = join(root, 'storage');
  await mkdir(join(config, 'agents'), { recursive: true }); await mkdir(storage);
  await writeGuidance(config);
  await json(join(config, 'agents.json'), { schemaVersion: 3, rootAgent: 'coordinator', agents: ['coordinator', 'implementer', 'tester'] });
  for (const [id, allowedAgents] of [['coordinator', ['implementer', 'tester']], ['implementer', ['tester', 'implementer']], ['tester', []]]) {
    await yaml(join(config, `agents/${id}.yaml`), { schemaVersion: 3, id, name: id, extends: 'builtin:agent',
      instructions: `Specialized ${id} instructions.`, allowedAgents,
      availableTools: ['get_goal', 'update_goal', 'read', 'write', 'edit', 'bash', 'list_agents',
        ...(allowedAgents.length ? ['spawn_agent'] : [])],
    });
  }
  return { config, storage };
}

test('catalog defines every agent, tools and delegation without reserved roles', async t => {
  const { config } = await setup(t);
  const value = await loadAgentConfiguration(config);
  assert.equal(value.rootAgent, 'coordinator');
  assert.equal(value.agents.some(agent => 'role' in agent), false);
  assert.deepEqual(value.agents[1].allowedAgents, ['tester', 'implementer']);
  const path = join(config, 'agents/implementer.yaml');
  const original = await readYAML(path);
  for (const mutate of [a => { a.role = 'orchestrator'; }, a => { a.allowedAgents = ['missing']; },
    a => { a.availableTools = ['unknown']; }, a => { a.availableTools.push('update_plan'); }, a => { a.availableTools = ['read']; },
    a => { a.allowedSkills = ['missing.md']; }, a => { a.id = 'different'; },
    a => { a.model = ''; }, a => { a.model = 'two models'; }, a => { a.model = 42; }]) {
    const invalid = structuredClone(original); mutate(invalid); await yaml(path, invalid);
    await assert.rejects(loadAgentConfiguration(config), /Invalid|missing|allowedAgents requires spawn_agent/);
  }
  await yaml(path, original);
  // Unlisted files are not implicit definitions.
  await writeFile(join(config, 'agents/extra.yaml'), '{');
  assert.equal((await loadAgentConfiguration(config)).agents.length, 3);
});

// @relation(RF-SWT-FLOOR-027, RF-SWT-FLOOR-029, RF-SYST-008, scope=line, role=Test)
test('backend enforces frozen permissions, active identity, root authority and idempotent spawn', async t => {
  const { config } = await setup(t);
  const value = await loadAgentConfiguration(config), db = CoordinatorState.memory();
  t.after(() => db.close());
  const { request } = db.submit({ prompt: 'Test', rootAgent: 'coordinator', source: 'test' });
  db.claim(request.id);
  const flow = new AgentWorkflow(db, request, value);
  flow.startSession('agent-001', 'session-root');
  const action = spawn('coordinator', 'implementer').arguments;
  await assert.rejects(flow.action('agent-001', 'session-root', 'retired', 'update_plan', { plan: [] }), /authorized/);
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
  // @relation(RF-SWT-FLOOR-160, RF-SWT-FLOOR-161, scope=line, role=Test)
  assert.deepEqual(result, { agentID: 'agent-002', agent: 'implementer', title: action.title, status: 'staged', notify: 'agent_returned' });
  assert.deepEqual(flow.state.receipts['session-root:spawn'].result, result);
  assert.deepEqual(await flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent', action), result);
  assert.equal(flow.state.agents.length, 2);
  await assert.rejects(flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent', { ...action, title: 'Other' }), /identity reused/i);
  const goal = await flow.action('agent-001', 'session-root', 'later', 'get_goal', {});
  assert.deepEqual(goal, { objective: flow.instance('agent-001').assignment, status: 'active' });
  await assert.rejects(flow.action('agent-001', 'session-root', 'page', 'get_goal', { childOffset: 0 }), /no arguments/);
  await assert.rejects(flow.action('agent-001', 'session-root', 'mixed-finish', 'update_goal', { status: 'complete', report: 'Not yet' }), /authorized/);
  assert.throws(() => flow.startSession('agent-002', 'session-child'), /cannot start/);
  const message = { role: 'toolResult', toolCallId: 'spawn', toolName: 'spawn_agent', details: result };
  assert.throws(() => flow.settle('agent-001', [{ ...message, toolCallId: 'wrong' }]), /durable Pi tool result/);
  assert.throws(() => flow.startSession('agent-002', 'session-child'), /cannot start/);
  flow.settle('agent-001', [message]);
  flow.startSession('agent-002', 'session-child');
  await assert.rejects(flow.action('agent-002', 'session-child', 'finish', 'update_goal', { status: 'complete' }), /Invalid goal submission/);
  await assert.rejects(flow.action('agent-002', 'session-child', 'spawn', 'spawn_agent', { ...action, kind: 'coordinator' }), /allowlist/);
  await assert.rejects(flow.action('agent-001', 'session-root', 'read', 'get_goal', {}), /authorized/);
});

test('budgeted siblings cannot time out before their Pi sessions start', async t => {
  const { config } = await setup(t);
  const value = await loadAgentConfiguration(config), db = CoordinatorState.memory();
  t.after(() => db.close());
  const { request } = db.submit({ prompt: 'Test', rootAgent: 'coordinator', source: 'test' });
  db.claim(request.id);
  const flow = new AgentWorkflow(db, request, value);
  flow.startSession('agent-001', 'session-root');
  const limitMs = 60_000;
  const messages = [];
  for (const [index, kind] of ['implementer', 'tester', 'tester'].entries()) {
    const toolCallId = `spawn-${index}`;
    const details = await flow.action('agent-001', 'session-root', toolCallId, 'spawn_agent',
      { ...spawn('coordinator', kind).arguments, budgetMs: limitMs });
    messages.push({ role: 'toolResult', toolCallId, toolName: 'spawn_agent', details });
  }
  const [first, ...queued] = flow.settle('agent-001', messages);
  const at = Date.now();
  flow.startSession(first, 'session-first', undefined, at);
  // Poll while the other workers are still starting, then again after a long queue wait.
  for (const pollAt of [at, at + 2 * limitMs]) {
    flow.advanceBranchBudgets(pollAt);
    for (const id of queued) {
      assert.equal(flow.settleExpiredBranch(id), false);
      assert.equal(flow.instance(id).status, 'ready');
      assert.deepEqual(flow.instance(id).budget, { limitMs });
      assert.equal(flow.branchRemaining(id, pollAt), null);
      assert.equal(flow.branchNotice(id, pollAt), null);
    }
  }
  // An older checkpoint can contain a bogus deadline and expiry on ready workers.
  const checkpoint = structuredClone(flow.state);
  for (const agent of checkpoint.agents.filter(agent => queued.includes(agent.id))) {
    Object.assign(agent.budget, { limitAt: new Date(at).toISOString(), expired: true });
  }
  const recovered = new AgentWorkflow(db, request, value, undefined, checkpoint);
  const admitAt = at + 2 * limitMs;
  recovered.advanceBranchBudgets(admitAt);
  assert.equal(recovered.settleExpiredBranch(first), true, 'an already-started branch still expires');
  for (const id of queued) {
    assert.equal(recovered.settleExpiredBranch(id), false);
    recovered.startSession(id, `session-${id}`, undefined, admitAt);
    assert.equal(recovered.branchRemaining(id, admitAt), limitMs);
    assert.equal(recovered.branchNotice(id, admitAt), null);
  }
});

test('the dispatcher poll persists branch budget state only when a flag actually changes', async t => {
  const { config } = await setup(t);
  const value = await loadAgentConfiguration(config), db = CoordinatorState.memory();
  t.after(() => db.close());
  const { request } = db.submit({ prompt: 'Test', rootAgent: 'coordinator', source: 'test' });
  db.claim(request.id);
  const flow = new AgentWorkflow(db, request, value);
  flow.startSession('agent-001', 'session-root');
  // Count checkpoint writes made through the store, the way the dispatcher poll does.
  const writes = [];
  const checkpoint = db.checkpoint.bind(db);
  db.checkpoint = (state, first, steering) => { writes.push(state); return checkpoint(state, first, steering); };
  const at = Date.parse('2026-01-01T00:00:00Z');
  // A run with no branch budgets at all is never written by the poll.
  flow.advanceBranchBudgets(at);
  flow.advanceBranchBudgets(at + 5_000);
  assert.equal(writes.length, 0, 'polling a budgetless run must not write its checkpoint');
  const result = await flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent',
    { ...spawn('coordinator', 'implementer').arguments, budgetMs: 600_000 });
  flow.settle('agent-001', [{ role: 'toolResult', toolCallId: 'spawn', toolName: 'spawn_agent', details: result }]);
  const admitted = at + 10_000;
  flow.startSession(result.agentID, 'session-child', undefined, admitted);
  writes.length = 0;
  // Polls that cross no warning or expiry threshold change nothing durable.
  flow.advanceBranchBudgets(admitted);
  flow.advanceBranchBudgets(admitted + 5_000);
  assert.equal(writes.length, 0, 'unchanged polls must not write the checkpoint');
  // Crossing the warning threshold persists exactly once, and further polls are silent.
  const warnAt = admitted + 600_000 - 60_000;
  flow.advanceBranchBudgets(warnAt);
  flow.advanceBranchBudgets(warnAt + 1_000);
  assert.equal(writes.length, 1, 'the warning transition is stored once');
  const warned = db.workflow(flow.state.runId);
  assert.equal(warned.agents.find(agent => agent.id === result.agentID).budget.warned, true,
    'the warning is durable in the stored checkpoint, not only in memory');
  // Expiry likewise persists once; repeating polls after it add no writes.
  const expiryAt = admitted + 600_000;
  flow.advanceBranchBudgets(expiryAt);
  flow.advanceBranchBudgets(expiryAt + 5_000);
  assert.equal(writes.length, 2, 'the expiry transition is stored once');
  const expired = db.workflow(flow.state.runId);
  assert.equal(expired.agents.find(agent => agent.id === result.agentID).budget.expired, true);
});

test('a branch budget clock starts at admission, warns near expiry and ends only that branch as timed_out', async t => {
  const { config } = await setup(t);
  const value = await loadAgentConfiguration(config), db = CoordinatorState.memory();
  t.after(() => db.close());
  const { request } = db.submit({ prompt: 'Test', rootAgent: 'coordinator', source: 'test' });
  db.claim(request.id);
  const flow = new AgentWorkflow(db, request, value);
  flow.startSession('agent-001', 'session-root');
  const at = Date.parse('2026-01-01T00:00:00Z');
  const args = { ...spawn('coordinator', 'implementer').arguments, budgetMs: 600_000 };
  for (const budgetMs of [0, 999, -1, 86_400_001, 1.5, '600000']) {
    await assert.rejects(flow.action('agent-001', 'session-root', `bad-${budgetMs}`, 'spawn_agent', { ...args, budgetMs }));
  }
  const result = await flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent', args);
  const sibling = await flow.action('agent-001', 'session-root', 'spawn-sibling', 'spawn_agent',
    { ...spawn('coordinator', 'tester').arguments, title: 'Sibling' });
  const child = flow.instance(result.agentID);
  assert.equal(child.budget.limitMs, 600_000);
  // The spawn round must settle before children reach "ready".
  flow.settle('agent-001', [
    { role: 'toolResult', toolCallId: 'spawn', toolName: 'spawn_agent', details: result },
    { role: 'toolResult', toolCallId: 'spawn-sibling', toolName: 'spawn_agent', details: sibling },
  ]);
  // Queue waits never extend the clock: admission sets the persisted deadline.
  flow.startSession(result.agentID, 'session-child', undefined, at + 1_000);
  assert.equal(Date.parse(child.budget.limitAt), at + 1_000 + 600_000);
  // The budget and its deadline survive a checkpoint round trip.
  const reloaded = new AgentWorkflow(db, request, value, undefined, JSON.parse(JSON.stringify(flow.state)));
  assert.equal(reloaded.instance(result.agentID).budget.limitAt, child.budget.limitAt);
  // One minute before expiry: wrap-up warning, no expiry yet.
  const wrapAt = at + 1_000 + 600_000 - 60_000;
  flow.advanceBranchBudgets(wrapAt);
  assert.equal(child.budget.warned, true);
  assert.equal(child.budget.expired, undefined);
  assert.match(flow.branchNotice(result.agentID, wrapAt).text, /wrap-up/i);
  // A warned branch cannot delegate further.
  await assert.rejects(flow.action(result.agentID, 'session-child', 'grandchild', 'spawn_agent',
    { ...spawn('implementer', 'tester').arguments, title: 'Grandchild' }), /wrap-up/i);
  // Expiry ends only the budgeted branch with an honest timed_out result.
  flow.advanceBranchBudgets(at + 1_000 + 600_000);
  assert.equal(child.budget.expired, true);
  assert.match(flow.branchNotice(result.agentID, at + 1_000 + 600_000).text, /exhausted/i);
  const delivered = new Promise(resolve => flow.waitDelivery('agent-001', new AbortController().signal).then(resolve));
  assert.equal(flow.settleExpiredBranch(result.agentID), true);
  assert.equal(flow.settleExpiredBranch(result.agentID), false);
  assert.equal(child.status, 'completed');
  assert.equal(child.result.status, 'timed_out');
  assert.match(child.result.report, /unfinished/i);
  await delivered; // The early-delivery parent is woken by the expiry.
  const untouched = flow.instance(sibling.agentID);
  assert.equal(untouched.status, 'ready');
  assert.equal(untouched.result, null);
  assert.equal(flow.state.status, 'running');
});

// @relation(RF-SWT-FLOOR-162, RF-SWT-FLOOR-164, RF-SWT-FLOOR-165, scope=line, role=Test)
test('every child report is delivered as it arrives, coalesced in spawn order, with no batch barrier', async t => {
  const { config } = await setup(t);
  const value = await loadAgentConfiguration(config), db = CoordinatorState.memory();
  t.after(() => db.close());
  const { request } = db.submit({ prompt: 'Test', rootAgent: 'coordinator', source: 'test' });
  db.claim(request.id);
  const flow = new AgentWorkflow(db, request, value);
  flow.startSession('agent-001', 'session-root');
  const first = await flow.action('agent-001', 'session-root', 'sa', 'spawn_agent',
    { ...spawn('coordinator', 'implementer').arguments, title: 'First' });
  const second = await flow.action('agent-001', 'session-root', 'sb', 'spawn_agent',
    { ...spawn('coordinator', 'tester').arguments, title: 'Second', budgetMs: 600_000 });
  // The retired per-spawn delivery policy is no longer an argument at all.
  await assert.rejects(flow.action('agent-001', 'session-root', 'sx', 'spawn_agent',
    { ...spawn('coordinator', 'tester').arguments, title: 'Policy', resumeOnCompletion: true }), /allowlist/);
  // The roster is the caller's own children in spawn order, none reported yet.
  const roster = await flow.action('agent-001', 'session-root', 'roster', 'list_agents', {});
  assert.deepEqual(roster.map(child => [child.instanceId, child.agent, child.title, child.status, child.reported]),
    [[first.agentID, 'implementer', 'First', 'queued', false], [second.agentID, 'tester', 'Second', 'queued', false]]);
  assert.equal(roster[1].budgetRemainingMs, null, 'a branch clock starts only at admission');
  assert.match(roster[0].objective, /Assignment for implementer/);
  const settleMessage = (callId, details) => [{ role: 'toolResult', toolCallId: callId, toolName: 'spawn_agent', details }];
  flow.settle('agent-001', [...settleMessage('sa', first), ...settleMessage('sb', second)]);
  assert.deepEqual(flow.instance('agent-001').waitingFor, [first.agentID, second.agentID]);
  assert.equal(flow.deliverReady('agent-001'), null, 'nothing has reported yet');
  // A parked parent holds no seat and answers no tool, roster included.
  await assert.rejects(flow.action('agent-001', 'session-root', 'parked', 'list_agents', {}), /authorized/);
  // The first child reports; only its result is delivered and the parent keeps waiting.
  flow.startSession(first.agentID, 'session-first');
  const finished = await flow.action(first.agentID, 'session-first', 'fin', 'update_goal',
    { status: 'complete', report: 'First done' });
  flow.settle(first.agentID, [{ role: 'toolResult', toolCallId: 'fin', toolName: 'update_goal', details: finished }]);
  const delivered = flow.deliverReady('agent-001');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].agentInstanceId, first.agentID);
  assert.deepEqual(flow.instance('agent-001').waitingFor, [second.agentID]);
  // The woken parent sees its delivered report marked and the sibling still owed.
  const woke = await flow.action('agent-001', 'session-root', 'roster2', 'list_agents', {});
  assert.deepEqual(woke.map(child => [child.instanceId, child.status, child.reported]),
    [[first.agentID, 'completed', true], [second.agentID, 'queued', false]]);
  // A second spawn round keeps the outstanding report queued and appends the new child.
  const third = await flow.action('agent-001', 'session-root', 'sc', 'spawn_agent',
    { ...spawn('coordinator', 'tester').arguments, title: 'Third' });
  flow.settle('agent-001', settleMessage('sc', third));
  assert.deepEqual(flow.instance('agent-001').waitingFor, [second.agentID, third.agentID]);
  assert.equal(flow.deliverReady('agent-001'), null, 'nothing new has reported');
  // Both remaining children report while the parent is away: one coalesced wake-up.
  flow.startSession(second.agentID, 'session-second');
  const secondFinished = await flow.action(second.agentID, 'session-second', 'fin', 'update_goal',
    { status: 'failed', report: 'Second failed' });
  flow.settle(second.agentID, [{ role: 'toolResult', toolCallId: 'fin', toolName: 'update_goal', details: secondFinished }]);
  flow.startSession(third.agentID, 'session-third');
  const thirdFinished = await flow.action(third.agentID, 'session-third', 'fin', 'update_goal',
    { status: 'blocked', report: 'Third blocked' });
  flow.settle(third.agentID, [{ role: 'toolResult', toolCallId: 'fin', toolName: 'update_goal', details: thirdFinished }]);
  const rest = flow.deliverReady('agent-001');
  assert.deepEqual(rest.map(item => item.agentInstanceId), [second.agentID, third.agentID], 'coalesced in spawn order');
  assert.deepEqual(rest.map(item => item.status), ['failed', 'blocked']);
  assert.equal(flow.instance('agent-001').status, 'running');
  assert.equal(flow.instance('agent-001').waitingFor, undefined);
  // A woken parent may read its roster or spawn more, then still submit alone.
  const after = await flow.action('agent-001', 'session-root', 'roster3', 'list_agents', {});
  assert.deepEqual(after.map(child => [child.instanceId, child.status, child.reported]),
    [[first.agentID, 'completed', true], [second.agentID, 'completed', true], [third.agentID, 'completed', true]]);
  const fourth = await flow.action('agent-001', 'session-root', 'sd', 'spawn_agent',
    { ...spawn('coordinator', 'tester').arguments, title: 'Fourth' });
  flow.settle('agent-001', settleMessage('sd', fourth));
  assert.deepEqual((await flow.deliverReady('agent-001')), null);
  assert.equal(flow.instance(fourth.agentID).status, 'ready');
  // The last child reports so the parent can be woken once more and submit alone.
  flow.startSession(fourth.agentID, 'session-fourth');
  const fourthFinished = await flow.action(fourth.agentID, 'session-fourth', 'fin', 'update_goal',
    { status: 'complete', report: 'Fourth done' });
  flow.settle(fourth.agentID, [{ role: 'toolResult', toolCallId: 'fin', toolName: 'update_goal', details: fourthFinished }]);
  assert.deepEqual(flow.deliverReady('agent-001').map(item => item.agentInstanceId), [fourth.agentID]);
  const closed = await flow.action('agent-001', 'session-root', 'fin', 'update_goal',
    { status: 'complete', report: 'All reports delivered' });
  flow.settle('agent-001', [{ role: 'toolResult', toolCallId: 'fin', toolName: 'update_goal', details: closed }]);
  assert.equal(flow.state.status, 'completed');
});

// @relation(RF-SWT-FLOOR-163, scope=line, role=Test)
test('list_agents distinguishes recovery queues from held seats without changing checkpoints', async t => {
  const { config } = await setup(t);
  const value = await loadAgentConfiguration(config), db = CoordinatorState.memory();
  t.after(() => db.close());
  const { request } = db.submit({ prompt: 'Test', rootAgent: 'coordinator', source: 'test' });
  db.claim(request.id);
  const original = new AgentWorkflow(db, request, value);
  original.startSession('agent-001', 'session-root');
  const saved = structuredClone(original.state);
  for (const status of ['running', 'waiting', 'skipped', 'interrupted']) {
    saved.agents.push({ ...saved.agents[0], id: `agent-00${saved.agents.length + 1}`, parentId: 'agent-001', status });
  }
  const scheduler = new ProviderScheduler({ local: 1 });
  const flow = new AgentWorkflow(db, request, value, undefined, saved, scheduler);
  const identity = { provider: 'local', model: 'test', priority: 'agent', agentId: 'agent-002' };
  const other = scheduler.session({ ...identity, requestId: 'different-job' });
  await other.acquire();
  const slot = scheduler.session({ ...identity, requestId: request.id });
  const admission = slot.acquire();
  const statuses = async () => (await flow.action('agent-001', 'session-root', 'read', 'list_agents', {})).map(a => a.status);
  assert.deepEqual(await statuses(), ['queued', 'waiting', 'cancelled', 'interrupted']);
  other.close();
  await admission;
  assert.equal((await statuses())[0], 'running');
  slot.close();
  assert.equal((await statuses())[0], 'queued');
  assert.deepEqual(saved.agents.slice(1).map(a => a.status), ['running', 'waiting', 'skipped', 'interrupted']);
});

// @relation(RF-SWT-FLOOR-163, scope=line, role=Test)
test('list_agents is caller-scoped, argument-free, and holds no seat or report of its own', async t => {
  const { config } = await setup(t);
  const value = await loadAgentConfiguration(config), db = CoordinatorState.memory();
  t.after(() => db.close());
  const { request } = db.submit({ prompt: 'Test', rootAgent: 'coordinator', source: 'test' });
  db.claim(request.id);
  const flow = new AgentWorkflow(db, request, value);
  flow.startSession('agent-001', 'session-root');
  // An agent with no children gets an empty roster, not an error.
  assert.deepEqual(await flow.action('agent-001', 'session-root', 'r0', 'list_agents', {}), []);
  for (const args of [{ agentId: 'agent-002' }, { parentId: 'agent-001' }, { instanceId: 'agent-002' }, { limit: 1 }]) {
    await assert.rejects(flow.action('agent-001', 'session-root', 'r1', 'list_agents', args), /takes no arguments/);
  }
  await assert.rejects(flow.action('agent-001', 'wrong-session', 'r2', 'list_agents', {}), /authorized/);
  const child = await flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent',
    { ...spawn('coordinator', 'implementer').arguments, title: 'Child' });
  // A roster read changes no state: it is repeatable under one call ID and writes no receipt.
  const read = await flow.action('agent-001', 'session-root', 'rr', 'list_agents', {});
  assert.deepEqual(read, await flow.action('agent-001', 'session-root', 'rr', 'list_agents', {}));
  assert.equal(flow.state.receipts['session-root:rr'], undefined);
  assert.deepEqual(read.map(entry => [entry.instanceId, entry.status]), [[child.agentID, 'queued']]);
  flow.settle('agent-001', [{ role: 'toolResult', toolCallId: 'spawn', toolName: 'spawn_agent', details: child }]);
  // A grandchild belongs to its own parent and never appears in the root roster.
  flow.startSession(child.agentID, 'session-child');
  const grandchild = await flow.action(child.agentID, 'session-child', 'gspawn', 'spawn_agent',
    { ...spawn('implementer', 'tester').arguments, title: 'Grandchild' });
  assert.deepEqual((await flow.action(child.agentID, 'session-child', 'rg', 'list_agents', {}))
    .map(entry => [entry.instanceId, entry.agent]), [[grandchild.agentID, 'tester']],
  'the child sees only its own direct child, never the root or a sibling branch');
  flow.settle(child.agentID, [{ role: 'toolResult', toolCallId: 'gspawn', toolName: 'spawn_agent', details: grandchild }]);
  // A parked parent answers no tool, and still cannot submit a report it owes.
  await assert.rejects(flow.action(child.agentID, 'session-child', 'parked', 'list_agents', {}), /authorized/);
  await assert.rejects(flow.action('agent-001', 'session-root', 'mixed', 'update_goal',
    { status: 'complete', report: 'Not yet' }), /authorized/);
});

// @relation(RF-SWT-FLOOR-167, RF-SWT-FLOOR-170, scope=line, role=Test)
test('undelivered child reports survive a checkpoint round trip and recover into delivery', async t => {
  const { config } = await setup(t);
  const value = await loadAgentConfiguration(config), db = CoordinatorState.memory();
  t.after(() => db.close());
  const { request } = db.submit({ prompt: 'Test', rootAgent: 'coordinator', source: 'test' });
  db.claim(request.id);
  const flow = new AgentWorkflow(db, request, value);
  flow.startSession('agent-001', 'session-root');
  const first = await flow.action('agent-001', 'session-root', 'sa', 'spawn_agent',
    { ...spawn('coordinator', 'implementer').arguments, title: 'First' });
  const second = await flow.action('agent-001', 'session-root', 'sb', 'spawn_agent',
    { ...spawn('coordinator', 'tester').arguments, title: 'Second' });
  flow.settle('agent-001', [
    { role: 'toolResult', toolCallId: 'sa', toolName: 'spawn_agent', details: first },
    { role: 'toolResult', toolCallId: 'sb', toolName: 'spawn_agent', details: second },
  ]);
  flow.startSession(first.agentID, 'session-first');
  const finished = await flow.action(first.agentID, 'session-first', 'fin', 'update_goal',
    { status: 'complete', report: 'First done' });
  flow.settle(first.agentID, [{ role: 'toolResult', toolCallId: 'fin', toolName: 'update_goal', details: finished }]);
  // The undelivered queue is durable before anything is handed to the model.
  const stored = db.workflow(flow.state.runId);
  assert.deepEqual(stored.agents.find(agent => agent.id === 'agent-001').waitingFor, [first.agentID, second.agentID]);
  // A crash between the report and its delivery leaves the parent "running" with a queue.
  const crashed = structuredClone(stored);
  crashed.agents.find(agent => agent.id === 'agent-001').status = 'running';
  const recovered = new AgentWorkflow(db, request, value, undefined, crashed);
  recovered.resumeDelivery('agent-001');
  assert.deepEqual(recovered.deliverReady('agent-001').map(item => item.agentInstanceId), [first.agentID]);
  assert.deepEqual(recovered.instance('agent-001').waitingFor, [second.agentID], 'the undelivered report is still owed');
  // A checkpoint written before per-child delivery carried the retired flag on both the
  // instance and the pending spawn batch; it loads unchanged and is simply ignored.
  const delivered = structuredClone(recovered.state);
  recovered.recoverDelivery('agent-001', false);
  recovered.resumeDelivery('agent-001');
  assert.deepEqual(recovered.deliverReady('agent-001').map(item => item.agentInstanceId), [first.agentID]);
  recovered.recoverDelivery('agent-001', true);
  recovered.resumeDelivery('agent-001');
  assert.equal(recovered.deliverReady('agent-001'), null, 'a recorded report must not be sent again');
  const legacy = delivered;
  const root = legacy.agents.find(agent => agent.id === 'agent-001');
  root.earlyDelivery = true;
  delete root.delivering;
  legacy.pending['agent-001'] = { kind: 'assign', resumeOnCompletion: true,
    children: [{ childId: second.agentID, callId: 'sb' }] };
  const loaded = new AgentWorkflow(db, request, value, undefined, legacy);
  loaded.settle('agent-001', [{ role: 'toolResult', toolCallId: 'sb', toolName: 'spawn_agent', details: second }]);
  loaded.startSession(second.agentID, 'session-second');
  const secondFinished = await loaded.action(second.agentID, 'session-second', 'fin', 'update_goal',
    { status: 'complete', report: 'Second done' });
  loaded.settle(second.agentID, [{ role: 'toolResult', toolCallId: 'fin', toolName: 'update_goal', details: secondFinished }]);
  assert.deepEqual(loaded.deliverReady('agent-001').map(item => item.agentInstanceId), [second.agentID]);
  assert.equal(loaded.instance('agent-001').waitingFor, undefined);
});

// @relation(RF-SWT-FLOOR-171, RF-SYST-044, scope=line, role=Test)
test('every root outcome retires the full tree without replacing existing reports', async t => {
  const { config } = await setup(t);
  const configuration = await loadAgentConfiguration(config), db = CoordinatorState.memory();
  t.after(() => db.close());
  for (const status of ['complete', 'failed', 'blocked']) {
    const { request } = db.submit({ prompt: status, rootAgent: 'coordinator', source: 'test' });
    db.claim(request.id);
    const flow = new AgentWorkflow(db, request, configuration);
    const call = async (id, toolCallId, toolName, args) => ({ role: 'toolResult', toolCallId, toolName,
      details: await flow.action(id, `session-${id}`, toolCallId, toolName, args) });
    const start = id => { flow.startSession(id, `session-${id}`); flow.recordInference(id); };
    const root = 'agent-001';
    start(root);
    const [done, parent, queued] = flow.settle(root, await Promise.all(['tester', 'implementer', 'tester'].map((kind, n) =>
      call(root, `spawn-${n}`, 'spawn_agent', spawn('coordinator', kind).arguments))));
    start(parent);
    const [grandchild] = flow.settle(parent, [await call(parent, 'spawn', 'spawn_agent', spawn('implementer', 'tester').arguments)]);
    start(grandchild);
    // A durable intent does not become a successful report without settlement.
    await call(grandchild, 'pending', 'update_goal', { status: 'complete', report: 'Not settled' });
    start(done);
    flow.settle(done, [await call(done, 'finish', 'update_goal', { status: 'complete', report: 'Saved report' })]);
    assert.deepEqual(flow.deliverReady(root).map(child => child.agentInstanceId), [done]);
    flow.settle(root, [await call(root, 'finish', 'update_goal', { status, report: 'Root report' })]);
    const saved = db.workflow(flow.state.runId);
    assert.equal(saved.status, status === 'complete' ? 'completed' : status);
    assert.deepEqual(saved.pending, {});
    assert.deepEqual(saved.agents.map(agent => [agent.status, agent.result?.report]), [
      ['completed', 'Root report'], ['completed', 'Saved report'], ['interrupted', undefined],
      ['skipped', undefined], ['interrupted', undefined],
    ]);
    assert.equal(saved.agents.find(agent => agent.id === queued).sessionId, null);
    assert.equal(saved.agents.some(agent => agent.waitingFor || agent.delivering || agent.handoff), false);
    assert.equal(flow.deliverReady(root), null);
    assert.equal(db.active().some(item => item.request.id === request.id), false);
  }
});
