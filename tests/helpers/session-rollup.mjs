import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { header, entry, jsonl, marker, message } from './pi-sessions.mjs';

export function fixtureResponse(id, parentId, text, tokens, seconds = 1) {
  return entry('message', id, parentId, { timestamp: `2026-11-29T16:03:${String(seconds).padStart(2, '0')}Z`,
    message: { role: 'assistant', provider: 'fixture', model: 'model', content: [{ type: 'text', text }],
      ...(tokens === undefined ? {} : { usage: { totalTokens: tokens, cost: { total: tokens / 1000 } } }) } });
}

export async function delegationFixture(directory) {
  const runId = 'run-rollup-fixture', requestId = 'request-rollup-fixture';
  const root = { id: 'agent-001', sessionId: 'rollup-root', parentId: null, agent: 'root', title: 'Request', status: 'waiting' };
  const child = { id: 'agent-002', sessionId: 'rollup-child', parentId: root.id, agent: 'worker', title: 'Inspect the index', status: 'running' };
  const grandchild = { id: 'agent-003', sessionId: 'rollup-grandchild', parentId: child.id, agent: 'helper', title: 'Check a fixture', status: 'running' };
  const sibling = { id: 'agent-004', sessionId: null, parentId: root.id, agent: 'worker', title: 'Only on the other branch', status: 'ready' };
  const workflow = { runId, requestId, objective: 'Investigate the session index and report findings',
    status: 'running', agents: [root, child, grandchild, sibling], receipts: {} };
  const spawn = (from, to, parent) => {
    const id = `spawn-${to.id}`, details = { agentID: to.id, status: 'staged', title: to.title };
    workflow.receipts[`${from.sessionId}:${id}`] = { action: 'spawn_agent', result: details };
    return [entry('message', id, parent, { message: { role: 'assistant', content: [
      { type: 'toolCall', name: 'spawn_agent', id, arguments: { title: to.title, kind: to.agent, goal: `Goal: ${to.title}` } },
    ] } }), entry('message', `ack-${to.id}`, id, { message: { role: 'toolResult', toolCallId: id, toolName: 'spawn_agent', details } })];
  };
  const write = async (agent, title, ...entries) => {
    const path = join(directory, `${agent.sessionId}.jsonl`);
    await writeFile(path, jsonl(header(agent.sessionId), { ...marker, data: { ...marker.data,
      sessionId: agent.sessionId, agentId: agent.id, runId, requestId } }, message('user', 'goal', 'mark', title), ...entries));
    return path;
  };
  await write(root, 'Rollup root', fixtureResponse('before', 'goal', 'Reply before delegation', 10),
    ...spawn(root, sibling, 'before'), ...spawn(root, child, 'before'),
    entry('custom_message', 'returned', `ack-${child.id}`, { timestamp: '2026-11-29T16:03:09Z', customType: 'refainery-child-result',
      details: { source: 'harness-event', event: 'spawnFinished', result: { event: 'spawnFinished',
        agentInstanceId: child.id, title: child.title, agent: child.agent, status: 'complete', report: 'Work finished' } } }),
    fixtureResponse('after', 'returned', 'Root reply', 20, 10));
  const childPath = await write(child, 'Rollup child', ...spawn(child, grandchild, 'goal'),
    ...Array.from({ length: 52 }, (_, i) => fixtureResponse(`reply-${i}`, i ? `reply-${i - 1}` : `ack-${grandchild.id}`,
      `Child reply ${i}`, 1, 5)));
  const grandchildPath = await write(grandchild, 'Rollup grandchild', fixtureResponse('end', 'goal', 'Grandchild reply', 5, 12));
  return { workflow, childPath, grandchildPath };
}
