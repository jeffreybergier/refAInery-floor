import test from 'node:test';
import { writeGuidance } from './helpers/guidance.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { tmpdir } from 'node:os';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { Store } from '../source/backend/storage.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { validateAgentCheckpoint } from '../source/backend/agent-validation.ts';
import { fixtureRequest, currentConfiguration } from './helpers/current-run.mjs';
import { timelineFixture } from './helpers/timeline-fixture.mjs';

const json = (path, value) => writeFile(path, JSON.stringify(value));
const yaml = (path, value) => writeFile(path, stringify(value));
const readYAML = async path => parse(await readFile(path, 'utf8'));
const spawn = (agent, child) => ({ agent, tool: 'spawn_agent', arguments: {
  kind: child, title: 'Delegation', goal: `Assignment for ${child}`,
} });
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-tree-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config'), storage = join(root, 'storage');
  await mkdir(join(config, 'agents'), { recursive: true }); await mkdir(storage);
  await writeGuidance(config);
  await json(join(config, 'agents.json'), { schemaVersion: 3, rootAgent: 'coordinator', agents: ['coordinator', 'implementer', 'tester'] });
  for (const [id, allowedAgents] of [['coordinator', ['implementer', 'tester']], ['implementer', ['tester', 'implementer']], ['tester', []]]) {
    await yaml(join(config, `agents/${id}.yaml`), { schemaVersion: 3, id, name: id, extends: 'builtin:agent',
      instructions: `Specialized ${id} instructions.`, allowedAgents,
      availableTools: ['get_goal', 'update_goal', 'read', 'write', 'edit', 'bash', 'skill_list', 'skill_read',
        ...(allowedAgents.length ? ['spawn_agent'] : [])],
    });
  }
  return { config, storage };
}

test('catalog defines every agent, tools and delegation without reserved roles', async t => {
  const { config } = await setup(t);
  const value = await loadAgentConfiguration(config);
  assert.equal(value.rootAgent, 'coordinator');
  assert.equal(value.agents.some(agent => 'role' in agent), false);
  assert.deepEqual(value.agents[1].allowedAgents, ['tester', 'implementer']);
  const path = join(config, 'agents/implementer.yaml');
  const original = await readYAML(path);
  for (const mutate of [a => { a.role = 'orchestrator'; }, a => { a.allowedAgents = ['missing']; },
    a => { a.availableTools = ['unknown']; }, a => { a.availableTools.push('update_plan'); }, a => { a.availableTools = ['read']; },
    a => { a.allowedSkills = ['missing.md']; }, a => { a.id = 'different'; },
    a => { a.model = ''; }, a => { a.model = 'two models'; }, a => { a.model = 42; }]) {
    const invalid = structuredClone(original); mutate(invalid); await yaml(path, invalid);
    await assert.rejects(loadAgentConfiguration(config), /Invalid|missing|allowedAgents requires spawn_agent/);
  }
  await yaml(path, original);
  // Unlisted files are not implicit definitions.
  await writeFile(join(config, 'agents/extra.yaml'), '{');
  assert.equal((await loadAgentConfiguration(config)).agents.length, 3);
});

test('backend enforces frozen permissions, active identity, root authority and idempotent spawn', async t => {
  const { config, storage } = await setup(t);
  const value = await loadAgentConfiguration(config), store = new Store(storage);
  const flow = new AgentWorkflow(store, await fixtureRequest(store, 'Test', 'coordinator'), {
    ...currentConfiguration(), ...value, id: 'config-test',
  });
  await flow.save(); await flow.startSession('agent-001', 'session-root', 'sessions/root.jsonl');
  const action = spawn('coordinator', 'implementer').arguments;
  await assert.rejects(flow.action('agent-001', 'session-root', 'retired', 'update_plan', { plan: [] }), /authorized/);
  await assert.rejects(flow.action('agent-001', 'wrong-session', 'bad', 'spawn_agent', action), /authorized/);
  await assert.rejects(flow.action('agent-001', 'session-root', 'bad', 'spawn_agent', { ...action, kind: 'missing' }), /allowlist/);
  for (const extra of [{ model: 'default' }, { assignment: 'Old input' }, { rationale: 'Old input' },
    { title: 'x'.repeat(129) }, { title: '😀'.repeat(129) }, { title: '' }, { title: ' ' }, { goal: '' },
    { goal: ' ' }, { agent: 'implementer' }, { task: 'Old input' }]) {
    await assert.rejects(flow.action('agent-001', 'session-root', 'bad', 'spawn_agent', { ...action, ...extra }));
    assert.equal(flow.state.agents.length, 1);
  }
  action.title = ' ' + '😀'.repeat(126) + ' ';
  const result = await flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent', action);
  assert.deepEqual(result, { agentID: 'agent-002', title: action.title });
  assert.deepEqual(flow.state.receipts['session-root:spawn'].result, result);
  assert.deepEqual(await flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent', action), result);
  assert.equal(flow.state.agents.length, 2);
  await assert.rejects(flow.action('agent-001', 'session-root', 'spawn', 'spawn_agent', { ...action, title: 'Other' }), /identity reused/);
  await assert.rejects(flow.action('agent-001', 'session-root', 'later', 'get_goal', {}), /authorized/);
  await assert.rejects(flow.dispatch(), /not durable/);
  // Directly exercise authorization with an active child; no fake session publication is saved.
  flow.state.activeAgentId = 'agent-002'; flow.state.pendingAction = null;
  await flow.startSession('agent-002', 'session-child', 'sessions/child.jsonl');
  await assert.rejects(flow.action('agent-002', 'session-child', 'finish', 'update_goal', { status: 'complete' }), /Invalid goal submission/);
  await assert.rejects(flow.action('agent-002', 'session-child', 'spawn', 'spawn_agent', { ...action, kind: 'coordinator' }), /allowlist/);
  await assert.rejects(flow.action('agent-001', 'session-root', 'read', 'get_goal', {}), /authorized/);
});

test('reader validation rejects changed parents, catalog, retired plans and conversation history', async t => {
  const { storage } = await setup(t);
  const { flow } = await timelineFixture(storage), state = flow.state;
  for (const mutate of [s => { s.agents[1].parentId = 'agent-003'; },
    s => { s.agents[2].parentId = null; }, s => { s.agents[1].agent = 'missing'; },
    s => { s.agents[1].sessions[0].sessionId = s.agents[0].sessions[0].sessionId; },
    s => { s.agents[2].sessions[0].transcript.state = 'pending'; }]) {
    const invalid = structuredClone(state); mutate(invalid);
    assert.throws(() => validateAgentCheckpoint(invalid));
  }
  const changed = structuredClone(state); changed.number++; changed.agents[1].assignment = 'Changed';
  assert.throws(() => validateAgentCheckpoint(changed, state), /chain|history/);
});
