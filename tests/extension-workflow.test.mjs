import test from 'node:test';
import assert from 'node:assert/strict';
import { Type } from 'typebox';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { createWorkflowExtension } from '../source/extensions/workflow.ts';

import { fixtureGuidance } from './helpers/guidance.mjs';

const descriptions = fixtureGuidance.toolDescriptions;
const names = ['get_goal', 'update_goal', 'spawn_agent', 'list_agents', 'wait_agent'];
const contract = ['get_goal', 'list_agents', 'wait_agent', 'update_goal', 'spawn_agent'];
function register(allowed = names, host = async () => ({ saved: true }), ids = ['worker']) {
  const tools = [];
  createWorkflowExtension(Type, allowed, host, ids, descriptions)({ registerTool: tool => tools.push(tool) });
  return tools;
}

test('agents expose only configured workflow tools and delegation choices', () => {
  for (const available of [['get_goal'], ['list_agents'], names]) {
    const tools = register(available, undefined, ['implementer', 'tester']);
    // Registration follows the fixed contract order, never the caller's list order.
    assert.deepEqual(tools.map(t => t.name), contract.filter(name => available.includes(name)));
    const spawn = tools.find(t => t.name === 'spawn_agent');
    if (spawn) assert.deepEqual(spawn.parameters.properties.agent_type.anyOf.map(item => item.const), ['implementer', 'tester']);
    assert.ok(tools.every(t => t.executionMode === 'sequential'));
    for (const tool of tools) {
      if (tool.name !== 'list_agents') assert.equal(tool.description, descriptions[tool.name]);
      else {
        assert.ok(tool.description.startsWith(descriptions.list_agents));
        for (const status of ['queued', 'running', 'waiting', 'completed', 'interrupted', 'cancelled']) {
          assert.ok(tool.description.includes(`${status}:`), status);
        }
      }
    }
  }
});

// @relation(RF-SWT-FLOOR-029, scope=line, role=Test)
test('delegation and waiting yield; status submission permits a final answer', async () => {
  const calls = [];
  const tools = register(names, async (...args) => { calls.push(args); return { saved: true }; });
  for (const tool of tools) {
    const result = await tool.execute('call-1', {});
    assert.equal(result.terminate, ['spawn_agent', 'wait_agent'].includes(tool.name));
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
  assert(!get({ childOffset: 0, childLimit: 50 }));
  for (const args of [{ childOffset: -1 }, { childLimit: 51 }, { childLimit: 0 }, { childOffset: 0.5 }]) assert(!get(args));
  for (const status of ['complete', 'failed', 'blocked']) {
    assert(!update({ status, report: 'Exact report' }));
    assert(update({ status })); assert(!update({ status, report: '  ' }));
    assert(!update({ status, report: '' }));
  }
  for (const status of ['completed', 'success', 'failure', 'paused', 'active', 'context-limit']) assert(!update({ status, report: 'Report' }));
  assert(!update({ status: 'complete', summary: 'Not part of the API' }));
  assert.equal(register(['context_get', 'get_task', 'assignment_get', 'task_get', 'update_plan', 'finish_task', 'finish_request', 'agent_type_list', 'create_goal', 'spawn_subagent']).length, 0);
  const retired = [];
  createWorkflowExtension(Type, ['update_plan'], async () => ({}), ['tester'], descriptions)({ registerTool: tool => retired.push(tool) });
  assert.deepEqual(retired, []);
});

test('getters preserve structured results and cannot select another agent identity', async () => {
  const saved = { get_goal: { objective: 'Assigned work', originalRequest: 'User request', childResults: [] },
    list_agents: [{ instanceId: 'agent-002', agent: 'worker', title: 'Child', status: 'running',
      reported: false, budgetRemainingMs: null, objective: 'Do the work' }] };
  for (const tool of register(Object.keys(saved), async (_id, name) => saved[name])) {
    const validate = new Ajv2020({ strict: true }).compile(tool.parameters);
    assert(validate({})); assert(!validate({ threadId: 'another-thread' }));
    const result = await tool.execute('read', {});
    assert.equal(result.terminate, false); assert.deepEqual(result.details, saved[tool.name]);
    assert.equal(result.content[0].text, JSON.stringify(saved[tool.name]));
  }
});

test('catalog spawn accepts only an allowed agent_type, a 128-character task_name, a message without budgets', () => {
  const tools = [];
  createWorkflowExtension(Type, names, async () => ({}), ['tester'], descriptions)({ registerTool: tool => tools.push(tool) });
  const tool = tools.find(tool => tool.name === 'spawn_agent');
  const validate = new Ajv2020({ strict: true }).compile(tool.parameters);
  assert.deepEqual(Object.keys(tool.parameters.properties), ['agent_type', 'task_name', 'message']);
  const args = { agent_type: 'tester', task_name: 'Verify', message: 'Run tests' };
  assert(validate(args));
  for (const task_name of ['x'.repeat(128), '😀'.repeat(128)]) assert(validate({ ...args, task_name }));
  assert(!validate({ ...args, budgetMs: 60_000 }));
  for (const extra of [{ model: 'default' }, { rationale: 'Why' }, { assignment: 'Old' },
    { agent_type: 'other' }, { agent: 'tester' }, { task: 'Old input' }, { message: '' }, { task_name: '' }, { task_name: 'x'.repeat(129) }, { task_name: '😀'.repeat(129) },
    // Delivery is unconditional now: the retired per-spawn policy flag is not an argument.
    { resumeOnCompletion: true }, { resumeOnCompletion: false }, { notify: 'agent_returned' },
    { budgetMs: 0 }, { budgetMs: 999 }, { budgetMs: -1 }, { budgetMs: 86_400_001 }, { budgetMs: 1.5 }, { budget: 60_000 }]) {
    assert(!validate({ ...args, ...extra }));
  }
  assert(!validate({ agent: 'tester', task_name: 'Verify', task: 'Run tests' }));
  for (const field of ['agent_type', 'task_name', 'message']) {
    const missing = { ...args }; delete missing[field]; assert(!validate(missing));
  }
});

test('host failure is not acknowledged', async () => {
  const [tool] = register(['update_goal'], async () => { throw Error('disk failure'); });
  await assert.rejects(tool.execute('call', { status: 'complete' }), /disk failure/);
});
