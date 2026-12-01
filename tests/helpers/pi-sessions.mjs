import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const jsonl = (...entries) => entries.map(entry => JSON.stringify(entry) + '\n').join('');
export const header = id => ({ type: 'session', version: 3, id, cwd: '/test/project', timestamp: '2026-11-29T16:03:00Z' });
export const entry = (type, id, parentId, fields) => ({ type, id, parentId, timestamp: header('').timestamp, ...fields });
export const message = (role, id, parentId, text) => entry('message', id, parentId, { message: { role, content: [{ type: 'text', text }] } });
export const marker = entry('custom', 'mark', null, { customType: 'refainery.session',
  data: { v: 1, sessionId: 'managed', runId: 'run-test', agentId: 'agent-001' } });

export const boxTableFixture = [
  ' ┌────────┬─────────────────┐',
  ' │ Record │ Status          │',
  ' ├────────┼─────────────────┤',
  ' │ Alpha  │ Ready           │',
  ' │        │ <b>literal</b>  │',
  ' ├────────┼─────────────────┤',
  ' │ Beta   │ Pending         │',
  ' └────────┴─────────────────┘',
].join('\n');

export const sampleUsage = {
  input: 4220, cacheRead: 18000, cacheWrite: 20, output: 900, totalTokens: 23140, reasoning: 370, imageOutput: 60, cacheWrite1h: 10,
  cost: { input: 0.0042, cacheRead: 0.0018, cacheWrite: 0.0002, output: 0.0025, total: 0.0087, totalFromProvider: true },
};

export function transcriptEntries() {
  const mixed = entry('message', 'mixed', 'new', { message: { role: 'assistant', provider: 'fixture', model: 'test-model', content: [
    { type: 'thinking', thinking: 'Thinking with *emphasis*.', thinkingSignature: 'opaque-signature' },
    { type: 'text', text: '### Answer notes\n\n**Formatted reply**\n\n[Safe link](https://example.org) [App link](/api/pi-sessions)\n\n![Remote chart](https://example.org/tracker.gif)\n\n| Result | Value |\n| --- | ---: |\n| Jobs | 1 |' },
    { type: 'toolCall', name: 'fixture_tool', id: 'call-ordinary', arguments: { input: 'Activity arguments' } },
    { type: 'thinking', thinking: 'do-not-display-redacted-text', redacted: true },
  ] } });
  const toolResult = (id, parentId, toolName, toolCallId, text, fields = {}) => entry('message', id, parentId,
    { message: { role: 'toolResult', toolName, toolCallId, content: [{ type: 'text', text }], isError: false, ...fields } });
  const reportCall = (id, parentId, report, status) => entry('message', id, parentId, { message: { role: 'assistant',
    content: [{ type: 'toolCall', name: 'update_goal', id, arguments: { status, report } }] } });
  return [mixed,
    toolResult('ordinary', 'mixed', 'fixture_tool', 'call-ordinary', 'Successful tool output', { nestedCalls: { calls: [
      { name: 'subtask', status: 'error', error: 'Nested failure output', arguments: { private: 'Nested arguments' } },
    ] } }),
    message('user', 'follow-up', 'ordinary', `Follow-up with \`inline code\`.\n\n${boxTableFixture}`),
    message('developer', 'developer', 'follow-up', 'System scaffolding'),
    entry('custom_message', 'notice', 'developer', { customType: 'lifecycle-example', content: 'Harness guidance',
      details: { injected: [{ name: 'lifecycle_tool', isError: true }] } }),
    entry('message', 'interrupted', 'notice', { message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'Thinking before failure' }, { type: 'text', text: 'Partial answer' },
    ], stopReason: 'error', errorMessage: 'Provider failure output' } }),
    reportCall('rejected-call', 'interrupted', 'Unsubmitted draft', 'complete'),
    toolResult('rejected', 'rejected-call', 'update_goal', 'rejected-call', 'Report was rejected', { isError: true }),
    reportCall('saved-call', 'rejected', 'The **saved report**.', 'blocked'),
    toolResult('saved', 'saved-call', 'update_goal', 'saved-call', 'Accepted report tool output',
      { details: { saved: true, instanceId: 'agent-001', status: 'blocked', report: 'The **saved report**.' } }),
  ];
}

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
