import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const jsonl = (...entries) => entries.map(entry => JSON.stringify(entry) + '\n').join('');
export const header = id => ({ type: 'session', version: 3, id, cwd: '/test/project', timestamp: '2026-11-29T16:03:00Z' });
export const entry = (type, id, parentId, fields) => ({ type, id, parentId, timestamp: header('').timestamp, ...fields });
export const message = (role, id, parentId, text) => entry('message', id, parentId, { message: { role, content: [{ type: 'text', text }] } });
export const marker = entry('custom', 'mark', null, { customType: 'refainery.session',
  data: { v: 1, sessionId: 'managed', runId: 'run-test', agentId: 'agent-001' } });

export async function piSessionsFixture(root) {
  const sessions = join(root, 'sessions'), directory = join(sessions, '--test-project--');
  await mkdir(directory, { recursive: true });
  const managed = join(directory, 'managed.jsonl'), desktop = join(directory, 'desktop.jsonl');
  await writeFile(managed, jsonl(header('managed'), marker,
    entry('session_info', 'name', 'mark', { name: 'Managed conversation' }),
    message('user', 'ask', 'name', '<script>window.pwned = true</script>\nQuestion'),
    message('assistant', 'old', 'ask', 'Alternative reply'),
    entry('unexpected_new_type', 'next', 'ask', { futureField: 'Keep me verbatim' }),
    message('assistant', 'new', 'next', 'Latest reply')));
  // A native fork copies entries but gets its own session ID.
  await writeFile(desktop, jsonl({ ...header('desktop'), parentSession: managed }, marker,
    message('user', 'ask', 'mark', 'Desktop conversation')));
  return { sessions, directory, managed, desktop, cache: join(root, 'cache'), state: join(root, 'state') };
}
