import test from 'node:test';
import assert from 'node:assert/strict';
import { Type } from '@earendil-works/pi-ai';
import { Ajv2020 } from 'ajv/dist/2020.js';
import disabled, { createWorkflowExtension } from '../source/extensions/workflow.ts';

const names = ['get_goal', 'update_goal', 'spawn_agent'];
function register(allowed = names, host = async () => ({ saved: true }), ids = ['worker']) {
  const tools = [];
  createWorkflowExtension(Type, allowed, host, ids)({ registerTool: tool => tools.push(tool) });
  return tools;
}

test('agents expose only configured workflow tools and delegation choices', () => {
  for (const available of [['get_goal'], names]) {
    const tools = register(available, undefined, ['implementer', 'tester']);
    assert.deepEqual(tools.map(t => t.name), available);
    const spawn = tools.find(t => t.name === 'spawn_agent');
    if (spawn) assert.deepEqual(spawn.parameters.properties.agent.anyOf.map(item => item.const), ['implementer', 'tester']);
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

test('goal schemas reject old completion arguments and retired tools stay absent', () => {
  const tools = register();
  const validate = name => new Ajv2020({ strict: true }).compile(tools.find(t => t.name === name).parameters);
  const get = validate('get_goal'), update = validate('update_goal');
  assert(get({}));
  assert(!get({ objective: 'Replacement' }));
  for (const status of ['complete', 'blocked', 'paused']) assert(update({ status }));
  for (const status of ['completed', 'success', 'failure', 'active', 'context-limit']) assert(!update({ status }));
  assert(!update({ status: 'complete', summary: 'Not part of the API' }));
  assert.equal(register(['assignment_get', 'task_get', 'update_plan', 'finish_task', 'finish_request', 'create_goal', 'spawn_subagent']).length, 0);
  const retired = [];
  createWorkflowExtension(Type, ['update_plan'], async () => ({}), ['tester'])({ registerTool: tool => retired.push(tool) });
  assert.deepEqual(retired, []);
});

test('meta getters reject arguments and preserve raw context text, null and structured results', async () => {
  const saved = { context_get: 'Final text with {{ SUPER }}.', get_task: { task: 'Assigned work' },
    agent_type_list: [{ id: 'worker', name: 'Worker' }] };
  for (const tool of register(Object.keys(saved), async (_id, name) => saved[name])) {
    const validate = new Ajv2020({ strict: true }).compile(tool.parameters);
    assert(validate({})); assert(!validate({ threadId: 'another-thread' }));
    const result = await tool.execute('read', {});
    assert.equal(result.terminate, false); assert.deepEqual(result.details, saved[tool.name]);
    assert.equal(result.content[0].text, tool.name === 'context_get' ? saved.context_get : JSON.stringify(saved[tool.name]));
  }
  const [empty] = register(['context_get'], async () => null);
  assert.equal((await empty.execute('read', {})).content[0].text, 'null');
});

test('catalog spawn accepts only an allowed agent, a 128-character title and a task', () => {
  const tools = [];
  createWorkflowExtension(Type, names, async () => ({}), ['tester'])({ registerTool: tool => tools.push(tool) });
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
