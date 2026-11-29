import test from 'node:test';
import { writeGuidance } from './helpers/guidance.mjs';
import { stringify } from 'yaml';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Type } from 'typebox';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { createSkillsExtension } from '../source/extensions/skills.ts';
import { PiAdapter } from '../source/backend/pi.ts';
import { ScriptedResponses } from '../source/backend/scenario.ts';
import { Store } from '../source/backend/storage.ts';
import { validateAgentCheckpoint } from '../source/backend/agent-validation.ts';
import { testWorkflow } from './helpers/catalog.mjs';

const content = '---\nname: "Careful review"\ndescription: Review changes and report findings.\n---\n\n# Review\nCheck edge cases.\n';
const definition = (id, allowedSkills = []) => ({ schemaVersion: 3, id, name: id,
  extends: 'builtin:agent', allowedSkills,
  availableTools: ['get_goal', 'skill_list', 'skill_read', ...(id === 'orchestrator' ? ['update_goal', 'spawn_agent'] : [])],
  allowedAgents: id === 'orchestrator' ? ['worker'] : [] });
const save = (root, id, value) => writeFile(join(root, 'agents', `${id}.yaml`), stringify(value));
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'agents'));
  await writeGuidance(root);
  await writeFile(join(root, 'agents.json'), JSON.stringify({ schemaVersion: 3,
    rootAgent: 'orchestrator', agents: ['orchestrator', 'worker'] }));
  for (const id of ['orchestrator', 'worker']) await save(root, id, definition(id));
  await mkdir(join(root, 'skills'));
  await writeFile(join(root, 'skills/review.md'), content);
  return root;
}
function tools(config, agent) {
  const registered = {};
  createSkillsExtension(Type, config.skills, agent.allowedSkills, config.guidance.toolDescriptions)({ registerTool: tool => { registered[tool.name] = tool; } });
  return registered;
}
const call = (tool, args = {}) => tool.execute('test', args);

test('skills are scoped per agent, return exact contents, and survive source removal', async t => {
  const root = await setup(t);
  await save(root, 'orchestrator', definition('orchestrator', ['review.md']));
  const config = await loadAgentConfiguration(root);
  const allowed = tools(config, config.agents[0]), denied = tools(config, config.agents[1]);
  assert.deepEqual(Object.keys(allowed), ['skill_list', 'skill_read']);
  assert.deepEqual(JSON.parse((await call(allowed.skill_list)).content[0].text), [
    { filename: 'review.md', title: 'Careful review', description: 'Review changes and report findings.' },
  ]);
  assert.equal((await call(allowed.skill_read, { filename: 'review.md' })).content[0].text, content);
  assert.equal((await call(denied.skill_list)).content[0].text, '[]');
  for (const filename of ['review.md', '../review.md', '/review.md', 'REVIEW.md', 'missing.md', 'toString']) {
    await assert.rejects(call(denied.skill_read, { filename }), {
      message: 'No skills are enabled for this agent. skill_list({}) will return an empty list.',
    });
  }
  for (const filename of ['implementer.md', '../review.md', '/review.md', 'REVIEW.md', 'missing.md', 'toString']) {
    await assert.rejects(call(allowed.skill_read, { filename }), {
      message: `Skill ${JSON.stringify(filename)} is unavailable to this agent. Call skill_list({}) to see available skills, then call skill_read with an exact filename from that list.`,
    });
  }
  await rm(join(root, 'skills'), { recursive: true });
  assert.equal((await call(allowed.skill_read, { filename: 'review.md' })).content[0].text, content);
  await assert.rejects(loadAgentConfiguration(root), /orchestrator allows missing skill/);
});

test('skill tools are explicit grants independent of workspace tools', async t => {
  const root = await setup(t);
  await save(root, 'worker', { ...definition('worker', ['review.md']), availableTools: ['get_goal'] });
  const config = await loadAgentConfiguration(root);
  assert.deepEqual(config.agents[0].allowedSkills, []);
  assert.deepEqual(config.agents[1].availableTools, ['get_goal']);
});

test('unavailable skills do not disclose skills outside the allowlist', async t => {
  const root = await setup(t);
  await writeFile(join(root, 'skills/private.md'), content);
  await save(root, 'orchestrator', definition('orchestrator', ['review.md']));
  const config = await loadAgentConfiguration(root), allowed = tools(config, config.agents[0]);
  assert.deepEqual(JSON.parse((await call(allowed.skill_list)).content[0].text).map(s => s.filename), ['review.md']);
  for (const filename of ['private.md', 'nonexistent.md']) {
    await assert.rejects(call(allowed.skill_read, { filename }), {
      message: `Skill ${JSON.stringify(filename)} is unavailable to this agent. Call skill_list({}) to see available skills, then call skill_read with an exact filename from that list.`,
    });
  }
});

test('invalid skill allowlists and missing files fail configuration loading', async t => {
  const root = await setup(t);
  for (const id of ['orchestrator', 'worker']) {
    for (const allowed of [['missing.md'], ['../review.md'], ['/review.md'], ['review.md\n'], ['review.md', 'review.md'], [1], 'review.md', null]) {
      await save(root, id, definition(id, allowed));
      await assert.rejects(loadAgentConfiguration(root), /Invalid agent|missing skill/);
    }
    await save(root, id, definition(id));
  }
});

test('malformed skill metadata and symlinks fail closed, even for unused skills', async t => {
  const root = await setup(t), path = join(root, 'skills/review.md');
  for (const text of ['no frontmatter', '---\nname: Test\n---\nBody',
    '---\nname: Test\ndescription: 123\n---\nBody',
    '---\nname: " "\ndescription: Test\n---\nBody',
    '---\nname: Test\nname: Again\ndescription: Test\n---\nBody',
    '---\n- Test\n---\nBody', '---\nname: [\ndescription: Test\n---\nBody']) {
    await writeFile(path, text);
    await assert.rejects(loadAgentConfiguration(root), /Invalid skill review.md/);
  }
  await rm(path); await symlink(join(root, 'missing'), path);
  await assert.rejects(loadAgentConfiguration(root), /Invalid skill file/);
  await rm(join(root, 'skills'), { recursive: true });
  await symlink(join(root, 'missing'), join(root, 'skills'));
  await assert.rejects(loadAgentConfiguration(root), /Skills must be a directory/);
});

test('actual server boot rejects invalid catalogs before model setup', async t => {
  const root = await setup(t);
  const environment = `export const configRoot = ${JSON.stringify(root)};
    export const storageRoot = ${JSON.stringify(join(root, 'storage'))};
    export const workspaceRoot = ${JSON.stringify(join(root, 'workspace'))};
    export const environment = () => 'test';
    export const modelConfiguration = () => { throw Error('MODEL_SETUP_REACHED'); };`;
  const script = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (url.endsWith('/source/environment.ts')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(environment)} };
      return next(url, context);
    }});
    await import('./source/main.ts');`;
  for (const [value, pattern] of [
    [definition('orchestrator', ['missing.md']), /orchestrator allows missing skill/],
    [definition('worker', ['missing.md']), /worker allows missing skill/],
    [{ ...definition('worker'), availableTools: ['unknown_tool', 'get_goal'] }, /Invalid agent/],
    [{ ...definition('worker'), availableTools: ['spawn_agent', 'get_goal'] }, /agents\/worker\.yaml: spawn_agent requires at least one allowedAgents entry/],
  ]) {
    for (const id of ['orchestrator', 'worker']) await save(root, id, definition(id));
    await save(root, value.id, value);
    await assert.rejects(promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { timeout: 15000 }), error => {
      assert.equal(error.code, 1); assert.match(error.stderr, pattern);
      assert.doesNotMatch(error.stderr, /MODEL_SETUP_REACHED/); return true;
    });
  }
});

test('real Pi sessions call skill tools without workspace tools and preserve frozen contents', async t => {
  const root = await setup(t);
  for (const id of ['orchestrator', 'worker']) await save(root, id, definition(id, ['review.md']));
  const config = await loadAgentConfiguration(root), store = new Store(root);
  const flow = await testWorkflow(store, config, 'Test skills');
  validateAgentCheckpoint(flow.state);
  assert.equal(JSON.parse(JSON.stringify(flow.state)).configuration.skills[0].content, content);
  await rm(join(root, 'skills'), { recursive: true });
  const workspace = join(root, 'workspace'); await mkdir(workspace);
  const registry = { current: { models: [{ id: 'test', context_length: 250000, supported_parameters: ['tools'] }] },
    reference: () => ({ registrySnapshotId: null, registryFreshness: 'fresh' }) };
  const scripted = new ScriptedResponses({ prompt: 'Test skills', responses: [
    { agent: 'orchestrator', tool: 'skill_list', arguments: {} },
    { agent: 'orchestrator', tool: 'skill_read', arguments: { filename: 'review.md' } },
    { agent: 'orchestrator', text: 'Done' },
  ] });
  const adapter = new PiAdapter(store, flow, registry, 'test', '', workspace, 20, scripted);
  await adapter.initialize();
  const id = flow.state.rootAgentId, rootDefinition = config.agents[0];
  const agent = await adapter.create(rootDefinition, id, {
    instanceId: id, root: true, allowedAgents: rootDefinition.allowedAgents, prompts: {}, lifecycle: rootDefinition.prompts,
    action: (sessionId, callId, name, args) => flow.action(id, sessionId, callId, name, args),
    yielded: () => !!flow.state.pendingAction,
  });
  t.after(() => agent.session.dispose());
  await flow.startSession(id, agent.sessionId, agent.path);
  assert.ok(agent.session.getActiveToolNames().includes('skill_read'));
  assert.ok(agent.session.getActiveToolNames().includes('skill_list'));
  assert.ok(!agent.session.getActiveToolNames().includes('read'));
  await agent.prompt({ event: 'firstPrompt', message: { text: 'Use your skills', tools: [] } });
  const results = agent.session.messages.filter(m => m.role === 'toolResult');
  assert.equal(results.length, 2);
  assert.equal(JSON.parse(results[0].content[0].text)[0].filename, 'review.md');
  assert.equal(results[1].content[0].text, content);
  assert.ok(results.every(result => !result.isError));
});
