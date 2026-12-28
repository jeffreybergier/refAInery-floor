import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { defaultTimeBound } from '../source/backend/time-bound.ts';
import { Type } from 'typebox';
import { createWorkflowExtension } from '../source/extensions/workflow.ts';

const answer = text => ({ role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text }] });
function setup() {
  const agents = [{ id: 'parent', availableTools: ['get_goal','update_goal','spawn_agent','wait_agent'], allowedAgents: ['child'] },
    { id: 'child', availableTools: ['get_goal','update_goal'] }];
  const flow = new AgentWorkflow({ checkpoint() {} }, { id: 'req', rootAgent: 'parent', prompt: 'Do it' }, { agents });
  flow.startSession(flow.rootId, 'parent-session', '/session');
  return flow;
}
test('no automatic time limit; tool schema describes only allowed roles', () => {
  const tools = {};
  createWorkflowExtension(Type, ['spawn_agent','agent_type_list'], async () => {}, ['child'], {}, { child: 'Builds apps', hidden: 'Private' })({ registerTool: t => tools[t.name] = t });
  assert.deepEqual(Object.keys(tools), ['spawn_agent']);
  const schema = tools.spawn_agent.parameters.properties.agent_type;
  assert.match(schema.description, /child: Builds apps/);
  assert.doesNotMatch(schema.description, /Private/);
  assert.equal(defaultTimeBound, 'unbound');
});
test('root needs a synced status receipt and a separate answer', async () => {
  const flow = setup(), id = flow.rootId;
  assert.throws(() => flow.settle(id, [answer('not done')]));
  const details = await flow.modelAction(id, 'parent-session', 'fin', 'update_goal', { status: 'complete' });
  const receipt = { role: 'toolResult', toolName: 'update_goal', toolCallId: 'fin', details };
  assert.throws(() => flow.settle(id, [answer('unverified')]));
  assert.throws(() => flow.settle(id, [receipt]));
  assert.throws(() => flow.settle(id, [receipt, answer('  ')]));
  flow.settle(id, [receipt, answer(' Final answer ')]);
  assert.deepEqual(flow.instance(id).result, { status: 'complete', report: ' Final answer ' });
});
test('wait_agent is standalone, scoped, and parks only with a durable receipt', async () => {
  const flow = setup(), id = flow.rootId;
  const wait = (args = {}) => flow.modelAction(id, 'parent-session', 'wait', 'wait_agent', args);
  await assert.rejects(wait(), /No outstanding/);
  const details = await flow.modelAction(id, 'parent-session', 'spawn', 'spawn_agent', { agent_type: 'child', task_name: 'build', message: 'Build it' });
  await assert.rejects(wait(), /not authorized/);
  flow.settle(id, [{ role: 'toolResult', toolName: 'spawn_agent', toolCallId: 'spawn', details }]);
  assert.equal(flow.instance(id).status, 'running');
  await assert.rejects(wait({ target: 'other' }), /no arguments/);
  const receipt = await wait();
  assert.throws(() => flow.settle(id, []), /not acknowledged/);
  assert.equal(flow.instance(id).status, 'running');
  flow.settle(id, [{ role: 'toolResult', toolCallId: 'wait', toolName: 'wait_agent', details: receipt }]);
  assert.equal(flow.instance(id).status, 'waiting');
});

test('child has no goal authority and only stopped assistant text settles', async () => {
  const flow = setup(), id = flow.rootId;
  const details = await flow.modelAction(id, 'parent-session', 'spawn', 'spawn_agent', { agent_type: 'child', task_name: 'build', message: 'Build it' });
  const [child] = flow.settle(id, [{ role: 'toolResult', toolName: 'spawn_agent', toolCallId: 'spawn', details }]);
  flow.startSession(child, 'child-session', '/other');
  for (const name of ['get_goal','update_goal']) await assert.rejects(flow.modelAction(child, 'child-session', 'bad', name, { status: 'complete' }));
  for (const stopReason of ['length','aborted','error','toolUse']) assert.throws(() => flow.settle(child, [{...answer('partial'), stopReason}]));
  flow.settle(child, [answer('Built it')]);
  assert.equal(flow.childResult(child).report, 'Built it');
});
