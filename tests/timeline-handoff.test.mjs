import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeItem } from '../source/backend/timeline-record.ts';
import { summarize } from '../source/backend/timeline-summary.ts';

const entry = message => ({ type: 'message', timestamp: '2026-11-03T01:00:00Z', message });
const project = message => {
  const source = entry(message), original = structuredClone(source);
  const item = nativeItem(source), summary = summarize(item);
  assert.deepEqual(source, original);
  assert.deepEqual(item.payload, original);
  return { item, summary };
};
const call = (name, args, id = name) => ({ type: 'toolCall', id, name, arguments: args });

test('mixed handoff calls retain source indexes, tool links and exact assignment text', () => {
  const task = 'Build Quad-Fat macOS and iOS binaries.\n' + 'Evidence '.repeat(400) + '<script>unsafe()</script>';
  const { item, summary } = project({ role: 'assistant', content: [
    { type: 'text', text: 'Before' }, call('spawn_agent', { kind: 'implementer', title: 'Build', goal: task }),
    call('bash', { command: 'echo unrelated' }), { type: 'text', text: 'After' },
  ] });
  assert.equal(summary.level, 2);
  assert.equal(summary.handoff, 'assignment');
  assert.equal(item.blocks.find(b => b.field === 'arguments.kind').text, 'implementer');
  const assignment = item.blocks.find(b => b.field === 'arguments.goal');
  assert.equal(assignment.text, task);
  assert.equal(assignment.contentIndex, 1);
  assert.equal(item.blocks.find(b => b.callId === 'spawn_agent').contentIndex, 1);
  assert(summary.blocks.find(b => b.field === 'arguments.goal').truncated);
  assert.equal(summary.blocks.find(b => b.title === 'Tool Call · bash').level, 3);
  assert.equal(summary.blocks.find(b => b.contentIndex === 3 && b.kind === 'text').level, 2);
  assert(summary.blocks.reduce((n, b) => n + [...b.text].length, 0) <= 1600);
});

test('injected and model-requested goal results expose exact context and child pages', () => {
  const goal = { instanceId: 'agent-002', parentId: 'agent-001', objective: 'Build both targets',
    originalRequest: 'Original exact request\nwith details', status: 'active', completionDestination: 'parent',
    childResults: [{ agentInstanceId: 'agent-003', agent: 'tester', title: 'Verify', objective: 'Test', status: 'blocked', report: 'Exact child evidence' }],
    totalChildResults: 11, nextChildOffset: 10 };
  for (const details of [goal, { source: 'harness-injection', result: goal }, undefined]) {
    const { item, summary } = project({ role: 'toolResult', toolName: 'get_goal', toolCallId: 'goal',
      details, content: [{ type: 'text', text: JSON.stringify(goal) }] });
    assert.equal(summary.level, 2);
    assert.equal(item.title, 'Goal context received');
    assert.equal(item.callId, 'goal');
    assert(item.blocks.some(b => b.text === goal.originalRequest && b.handoff === 'context'));
    assert(item.blocks.some(b => b.text === 'Exact child evidence' && b.handoff === 'result'));
    assert(summary.blocks.filter(b => b.level <= 2).every(b => b.kind !== 'raw'));
    assert.equal(item.blocks.at(-1).text, JSON.stringify(goal));
  }
});

test('submission attempts, failures and accepted reports stay distinct', () => {
  const attempted = project({ role: 'assistant', content: [call('update_goal', { status: 'complete', report: 'Exact report' })] });
  assert.equal(attempted.summary.level, 2);
  assert(attempted.item.blocks.some(b => b.title.includes('acceptance pending') && b.text === 'Exact report'));
  const failed = project({ role: 'toolResult', toolName: 'update_goal', isError: true,
    content: [{ type: 'text', text: 'Publication failed' }] });
  assert.equal(failed.summary.level, 2);
  assert.equal(failed.item.title, 'Goal submission failed');
  assert.equal(failed.summary.toolError, true);
  const accepted = project({ role: 'toolResult', toolName: 'update_goal',
    details: { saved: true, status: 'complete', report: 'Exact report', completionDestination: 'parent' }, content: [] });
  assert.equal(accepted.summary.level, 1);
  assert.equal(accepted.item.blocks[0].text, 'Exact report');
  const uncertain = project({ role: 'toolResult', toolName: 'update_goal', details: {}, content: [] });
  assert.match(uncertain.item.title, /inspect acknowledgment/);
});

test('child delivery is readable evidence, not operator speech; ordinary tools retain tiers', () => {
  const { item, summary } = project({ role: 'custom', customType: 'refainery-child-result',
    details: { result: { agentInstanceId: 'agent-002', agent: 'tester', objective: 'Verify', status: 'blocked', report: 'Exact report\n<script>x</script>' } },
    content: 'Original harness event JSON' });
  assert.equal(summary.level, 2);
  assert.equal(item.title, 'Child report received · Harness event');
  assert(item.blocks.some(b => b.title.includes('agent-supplied evidence')));
  assert.equal(item.blocks.at(-1).kind, 'raw');
  for (const name of ['bash', 'read', 'write', 'edit', 'skill_read', 'agent_type_list']) {
    assert.equal(project({ role: 'assistant', content: [call(name, {})] }).summary.level, 3);
  }
  assert.equal(project({ role: 'user', content: 'Review child evidence before continuing.' }).summary.level, 2);
});
