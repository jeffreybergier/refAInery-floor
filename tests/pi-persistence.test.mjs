import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readPersistedMessage, readPersistedTurn } from '../source/backend/pi-persistence.ts';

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
