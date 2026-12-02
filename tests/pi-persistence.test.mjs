import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readPersistedMessage } from '../source/backend/pi-persistence.ts';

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
