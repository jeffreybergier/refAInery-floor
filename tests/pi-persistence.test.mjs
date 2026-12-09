import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { stringify } from 'yaml';
import { readPersistedMessage, readPersistedTurn } from '../source/backend/pi-persistence.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { CoordinatorState } from '../source/backend/coordinator-state.ts';
import { writeGuidance } from './helpers/guidance.mjs';

const jsonl = (...records) => records.map(record => JSON.stringify(record) + '\n').join('');

// @relation(RF-SWT-FLOOR-038, scope=line, role=Test)
test('workflow settlement reads the last matching native message only from a complete, bound session file', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-native-result-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'sessions', 'workspace');
  await mkdir(folder, { recursive: true });
  const session = join(folder, 'session.jsonl');
  const header = { type: 'session', id: 'session-fixture', cwd: root };
  const result = { role: 'toolResult', toolCallId: 'delegation', toolName: 'spawn_agent', details: { agentID: 'agent-002' } };
  const saved = jsonl(header, { type: 'message', message: result }, { type: 'custom', data: { opaque: true } });
  await writeFile(session, saved);
  assert.deepEqual(await readPersistedMessage(session, header.id, root, true), result);
  await assert.rejects(readPersistedMessage(session, 'other', root, true), /session identity/);
  await assert.rejects(readPersistedMessage(session, header.id, folder, true), /session identity/);
  const link = join(folder, 'linked.jsonl');
  await symlink(session, link);
  await assert.rejects(readPersistedMessage(link, header.id, root, true), { code: 'ELOOP' });
  await writeFile(session, saved + '{"type":');
  await assert.rejects(readPersistedMessage(session, header.id, root, true), /Incomplete Pi session/);
});

// @relation(RF-SWT-FLOOR-038, scope=line, role=Test)
test('a verified handoff includes all results in its round, not results from earlier rounds', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-native-turn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = join(root, 'session.jsonl');
  const header = { type: 'session', id: 'session-fixture', cwd: root };
  const entry = (id, message) => ({ type: 'message', id, message });
  const assistant = { role: 'assistant', stopReason: 'toolUse' };
  const first = { role: 'toolResult', toolCallId: 'first', toolName: 'spawn_agent' };
  const second = { role: 'toolResult', toolCallId: 'second', toolName: 'spawn_agent' };
  const third = { role: 'toolResult', toolCallId: 'third', toolName: 'bash' };
  const aborted = { role: 'assistant', stopReason: 'aborted' };
  const saved = jsonl(header, entry('old-round', assistant), entry('old-result', first), entry('handoff', assistant),
    entry('spawn-result', second), entry('bash-result', third), entry('aborted-continuation', aborted));
  await writeFile(session, saved);
  assert.deepEqual(await readPersistedTurn(session, header.id, root, true, 'handoff'),
    { last: aborted, results: [second, third] });
  await assert.rejects(readPersistedTurn(session, header.id, root, true, 'old-round'), /persisted Pi handoff turn/);
  await writeFile(session, saved + jsonl(entry('new-round', assistant)));
  await assert.rejects(readPersistedTurn(session, header.id, root, true, 'handoff'), /persisted Pi handoff turn/);
});

test('finish recovery only considers a tool result immediately before a trailing abort', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-native-finish-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = join(root, 'session.jsonl');
  const header = { type: 'session', id: 'finish-fixture', cwd: root };
  const entry = message => ({ type: 'message', message });
  const result = { role: 'toolResult', toolCallId: 'done', toolName: 'update_goal' };
  const aborted = { role: 'assistant', stopReason: 'aborted' };
  const recoverFinish = () => readPersistedTurn(session, header.id, root, true, undefined, undefined, true);
  await writeFile(session, jsonl(header, entry(result), entry(aborted)));
  assert.deepEqual(await recoverFinish(), { last: aborted, results: [result] });
  await writeFile(session, jsonl(header, entry(result), entry({ role: 'user', content: 'Another turn' }), entry(aborted)));
  assert.deepEqual(await recoverFinish(), { last: aborted, results: [] });
});

// @relation(RF-SWT-FLOOR-167, scope=line, role=Test)
test('recovery only recognizes selected child results persisted on the active Pi branch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-native-delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = join(root, 'session.jsonl');
  const header = { type: 'session', id: 'session-fixture', cwd: root };
  const binding = { v: 1, sessionId: header.id, runId: 'run-1', requestId: 'request-1', agentId: 'agent-001' };
  const marker = { type: 'custom', id: 'bound', parentId: null, customType: 'refainery.session', data: binding };
  const delivery = { type: 'custom_message', id: 'delivery', parentId: 'bound', customType: 'refainery-child-result',
    details: { source: 'harness-event', event: 'agent_returned', result: { agentInstanceId: 'agent-002' } } };
  const read = async (ids) => (await readPersistedTurn(session, header.id, root, true, undefined, binding, false, ids)).deliveryRecorded;
  await writeFile(session, jsonl(header, marker));
  assert.equal(await read(['agent-002']), false);
  await writeFile(session, jsonl(header, marker, delivery));
  assert.equal(await read(['agent-002']), true);
  assert.equal(await read(['agent-003']), false);
  await writeFile(session, jsonl(header, marker, delivery, { type: 'custom', id: 'other', parentId: 'bound' }));
  assert.equal(await read(['agent-002']), false);
});

// Fault injection at the durable-evidence sync boundary of RF-SYS-024. The
// workflow runner advances only what the bound, synced Pi transcript proves:
// agent-runner.ts verifies the saved session through readPersistedTurn and
// hands the results to AgentWorkflow.settle, which promotes staged children
// only on a matching receipt. Each case below drives a real coordinator
// database in temporary state and a synthetic native transcript file, injects
// one fault the RF-SYS-024 VERIFICATION field names at that boundary, and
// asserts the coordinator neither dispatches the staged child nor settles the
// assignment. No provider, Pi process, credential or running service is used.
const json = (path, value) => writeFile(path, JSON.stringify(value));

// A real coordinator database in temporary state, the frozen catalog shape of
// tests/admission-and-settlement.test.mjs, one recorded spawn round whose
// handoff checkpoint is already saved, and a synthetic native transcript file
// standing in for the bound Pi session. `sync` performs the durable read the
// runner performs; `write` rewrites the transcript underneath it.
async function syncBoundaryFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-sync-boundary-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  await mkdir(join(config, 'agents'), { recursive: true });
  await writeGuidance(config);
  await json(join(config, 'agents.json'), { schemaVersion: 3, rootAgent: 'coordinator', agents: ['coordinator', 'implementer'] });
  for (const [id, allowedAgents] of [['coordinator', ['implementer']], ['implementer', []]]) {
    await writeFile(join(config, `agents/${id}.yaml`), stringify({ schemaVersion: 3, id, name: id, extends: 'builtin:agent',
      instructions: `Specialized ${id} instructions.`, allowedAgents,
      availableTools: ['get_goal', 'update_goal', 'read', 'write', 'edit', 'bash',
        ...(allowedAgents.length ? ['spawn_agent'] : [])] }));
  }
  const configuration = await loadAgentConfiguration(config);
  const state = join(root, 'state');
  const db = await CoordinatorState.open(state);
  t.after(() => db.close());
  const durable = new DatabaseSync(join(state, 'coordinator.sqlite'), { readOnly: true });
  t.after(() => durable.close());
  const checkpoint = requestId => JSON.parse(durable.prepare('SELECT checkpoint FROM runs WHERE request_id = ?')
    .get(requestId).checkpoint);
  const { request } = db.submit({ prompt: 'Delegating root', rootAgent: 'coordinator', source: 'test' });
  db.claim(request.id);
  const flow = new AgentWorkflow(db, request, configuration);
  const sessionId = 'session-root';
  const sessionFile = join(root, 'sessions', 'session.jsonl');
  await mkdir(join(root, 'sessions'));
  flow.startSession('agent-001', sessionId, sessionFile);
  const receipt = await flow.action('agent-001', sessionId, 'spawn', 'spawn_agent',
    { kind: 'implementer', title: 'Delegation', goal: 'Assignment for implementer' });
  // The handoff checkpoint is recorded exactly where HostConversation records
  // it: once the tool round that owes the durable result has ended.
  flow.recordHandoff('agent-001', 'handoff');
  const header = { type: 'session', version: 3, id: sessionId, cwd: root };
  const handoff = { type: 'message', id: 'handoff', parentId: null,
    message: { role: 'assistant', content: [], stopReason: 'toolUse' } };
  const entry = message => ({ type: 'message', id: 'result', parentId: 'handoff', message });
  const write = (...records) => writeFile(sessionFile, jsonl(...records));
  const sync = () => readPersistedTurn(sessionFile, sessionId, root, true, 'handoff');
  return { db, checkpoint, request, flow, receipt, header, handoff, entry, sessionFile, write, sync };
}

// The thing the obligation actually cares about: after the fault, no child is
// dispatched or promoted, no assignment settles, and a second database
// connection still observes the pending intent and its receipt.
const assertHeldBack = (f, fault) => {
  assert.equal(f.flow.instance('agent-001').status, 'running', `${fault}: the parent is not settled`);
  assert.equal(f.flow.instance('agent-002').status, 'staged', `${fault}: the staged child is not promoted`);
  assert.throws(() => f.flow.startSession('agent-002', 'session-child'), /cannot start/,
    `${fault}: the child cannot be dispatched while the evidence is missing`);
  const committed = f.checkpoint(f.request.id);
  assert.deepEqual(committed.pending['agent-001'], { kind: 'assign', children: [{ childId: 'agent-002', callId: 'spawn' }] },
    `${fault}: the assignment stays pending in the committed checkpoint`);
  assert.ok(committed.receipts['session-root:spawn'], `${fault}: the receipt stays durable`);
  assert.equal(f.db.get(f.request.id).status, 'running', `${fault}: the request is not settled`);
};

// @relation(RF-SWT-FLOOR-179, scope=line, role=Test)
test('the sync boundary advances nothing on missing, partial, errored, mismatched or foreign durable evidence', async t => {
  const f = await syncBoundaryFixture(t);
  const valid = { role: 'toolResult', toolCallId: 'spawn', toolName: 'spawn_agent', details: f.receipt };

  // No persisted result at all: the bound round holds only the handoff entry.
  await f.write(f.header, f.handoff);
  assert.deepEqual((await f.sync()).results, [], 'the bound file holds no tool result for the round');
  assert.throws(() => f.flow.settle('agent-001', []), /durable Pi tool result/);
  assertHeldBack(f, 'no result');

  // A partial record: the file never reached its trailing newline.
  await writeFile(f.sessionFile, jsonl(f.header, f.handoff) + JSON.stringify(f.entry(valid)));
  await assert.rejects(f.sync(), /Incomplete Pi session/);
  assertHeldBack(f, 'partial record');

  // An errored result: durably present and readable, yet never an acknowledgment.
  await f.write(f.header, f.handoff, f.entry({ ...valid, isError: true }));
  const errored = (await f.sync()).results;
  assert.equal(errored.length, 1, 'the errored result is durable and readable at the boundary');
  assert.throws(() => f.flow.settle('agent-001', errored), /durable Pi tool result/);
  assertHeldBack(f, 'errored result');

  // A mismatched call ID: the round's result answers a call no receipt names.
  await f.write(f.header, f.handoff, f.entry({ ...valid, toolCallId: 'other-call' }));
  const wrongCall = (await f.sync()).results;
  assert.throws(() => f.flow.settle('agent-001', wrongCall), /durable Pi tool result/);
  assertHeldBack(f, 'mismatched call ID');

  // A mismatched payload: the details do not match the coordinator receipt.
  await f.write(f.header, f.handoff, f.entry({ ...valid, details: { ...f.receipt, agentID: 'agent-999' } }));
  const wrongPayload = (await f.sync()).results;
  assert.throws(() => f.flow.settle('agent-001', wrongPayload), /durable Pi tool result/);
  assertHeldBack(f, 'mismatched payload');

  // A result from another session: the foreign header is refused before any
  // message is used, whether the session identifier or the working directory
  // does not match the bound pair.
  await f.write({ ...f.header, id: 'session-elsewhere' }, f.handoff, f.entry(valid));
  await assert.rejects(f.sync(), /session identity/);
  assertHeldBack(f, 'foreign session identifier');
  await f.write({ ...f.header, cwd: join(f.header.cwd, 'elsewhere') }, f.handoff, f.entry(valid));
  await assert.rejects(f.sync(), /session identity/);
  assertHeldBack(f, 'foreign working directory');
});

// @relation(RF-SWT-FLOOR-179, scope=line, role=Test)
test('the complete matching result at the sync boundary settles the assignment exactly once', async t => {
  const f = await syncBoundaryFixture(t);
  const valid = { role: 'toolResult', toolCallId: 'spawn', toolName: 'spawn_agent', details: f.receipt };
  await f.write(f.header, f.handoff, f.entry(valid));
  const { results } = await f.sync();
  assert.deepEqual(results, [valid], 'the bound, synced file yields exactly the round result');
  // Exactly one transition: the assignment settles, the parent waits and the
  // staged child becomes ready to dispatch — never twice.
  assert.deepEqual(f.flow.settle('agent-001', results), ['agent-002']);
  assert.equal(f.flow.instance('agent-001').status, 'waiting');
  assert.equal(f.flow.instance('agent-002').status, 'ready');
  assert.throws(() => f.flow.settle('agent-001', results), /No pending action/,
    'the same durable result never transitions the workflow twice');
  const committed = f.checkpoint(f.request.id);
  assert.deepEqual(committed.pending, {}, 'the settled intent is durably cleared');
  assert.deepEqual(committed.agents.map(agent => agent.status), ['waiting', 'ready']);
  assert.deepEqual(committed.agents[0].waitingFor, ['agent-002']);
  // Only now may the promoted child be dispatched, and exactly once.
  f.flow.startSession('agent-002', 'session-child');
  assert.equal(f.flow.instance('agent-002').status, 'running');
  assert.throws(() => f.flow.startSession('agent-002', 'session-child-again'), /cannot start/);
});
