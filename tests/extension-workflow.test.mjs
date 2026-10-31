import test from 'node:test';
import assert from 'node:assert/strict';
import { Type } from '@earendil-works/pi-ai';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { loadConfiguration } from '../source/backend/config.ts';
import disabled, { createWorkflowExtension } from '../source/extensions/workflow.ts';

const names = ['get_goal', 'update_goal', 'update_plan', 'spawn_agent'];
function register(allowed = names, host = async () => ({ saved: true }), ids = ['worker']) {
  const tools = [];
  createWorkflowExtension(Type, allowed, host, ids)({ registerTool: tool => tools.push(tool) });
  return tools;
}

test('personalities expose only their goal and delegation tools', async () => {
  const config = await loadConfiguration(new URL('./fixtures/legacy-config/', import.meta.url).pathname);
  for (const agent of config.personalities) {
    const tools = register(agent.availableTools, undefined, config.subagentIds);
    assert.deepEqual(tools.map(t => t.name), agent.role === 'subagent' ? ['get_goal'] : names);
    if (agent.role === 'orchestrator') {
      const selection = tools.find(t => t.name === 'spawn_agent').parameters.properties.personality;
      assert.deepEqual(selection.anyOf.map(item => item.const), ['implementer', 'tester']);
    }
    assert.ok(tools.every(t => t.executionMode === 'sequential'));
  }
});

test('only delegation terminates; goal updates allow the final customer response', async () => {
  const calls = [];
  const tools = register(names, async (...args) => { calls.push(args); return { saved: true }; });
  for (const tool of tools) {
    const result = await tool.execute('call-1', {});
    assert.equal(result.terminate, tool.name === 'spawn_agent');
    assert.deepEqual(result.details, { saved: true });
    assert.equal(calls.at(-1)[1], tool.name);
  }
});

test('goal and plan schemas reject old completion arguments and unknown fields', () => {
  const tools = register();
  const validate = name => new Ajv2020({ strict: true }).compile(tools.find(t => t.name === name).parameters);
  const get = validate('get_goal'), update = validate('update_goal'), plan = validate('update_plan');
  assert(get({}));
  assert(!get({ objective: 'Replacement' }));
  for (const status of ['complete', 'blocked', 'paused']) assert(update({ status }));
  for (const status of ['completed', 'success', 'failure', 'active', 'context-limit']) assert(!update({ status }));
  assert(!update({ status: 'complete', summary: 'Not part of the API' }));
  assert(plan({ plan: [{ step: 'Verify', status: 'pending' }], explanation: 'Next step' }));
  assert(!plan({ markdown: '# Old format' }));
  assert(!plan({ plan: [{ step: 'Verify', status: 'complete' }] }));
  assert.equal(register(['finish_task', 'finish_request', 'create_goal', 'spawn_subagent']).length, 0);
});

test('catalog spawn accepts only an allowed agent, a 128-character title and a task', () => {
  const tools = [];
  createWorkflowExtension(Type, names, async () => ({}), ['tester'], true)({ registerTool: tool => tools.push(tool) });
  const tool = tools.find(tool => tool.name === 'spawn_agent');
  const validate = new Ajv2020({ strict: true }).compile(tool.parameters);
  assert.deepEqual(Object.keys(tool.parameters.properties), ['agent', 'title', 'task']);
  const args = { agent: 'tester', title: 'Verify', task: 'Run tests' };
  assert(validate(args));
  for (const title of ['x'.repeat(128), '😀'.repeat(128)]) assert(validate({ ...args, title }));
  for (const extra of [{ model: 'default' }, { rationale: 'Why' }, { assignment: 'Old' },
    { agent: 'other' }, { title: '' }, { title: 'x'.repeat(129) }, { title: '😀'.repeat(129) }]) {
    assert(!validate({ ...args, ...extra }));
  }
  for (const field of ['agent', 'title', 'task']) {
    const missing = { ...args }; delete missing[field]; assert(!validate(missing));
  }
});

test('host failure is not acknowledged; default load registers nothing', async () => {
  const tools = []; disabled({ registerTool: tool => tools.push(tool) });
  assert.equal(tools.length, 0);
  const [tool] = register(['update_goal'], async () => { throw Error('disk failure'); });
  await assert.rejects(tool.execute('call', { status: 'complete' }), /disk failure/);
});
