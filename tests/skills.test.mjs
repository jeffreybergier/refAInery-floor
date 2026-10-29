import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Type } from '@earendil-works/pi-ai';
import { loadConfiguration } from '../source/backend/config.ts';
import { createSkillsExtension } from '../source/extensions/skills.ts';
import { PiAdapter } from '../source/backend/pi.ts';
import { ScriptedResponses } from '../source/backend/scenario.ts';
import { Store } from '../source/backend/storage.ts';
import { Workflow, enqueue } from '../source/backend/workflow.ts';
import { validateCheckpoint } from '../source/backend/validation.ts';

const content = '---\nname: "Careful review"\ndescription: Review changes and report findings.\n---\n\n# Review\nCheck edge cases.\n';
const overlay = (id, allowedSkills = []) => ({ schemaVersion: 1, id, name: id,
  role: id === 'orchestrator' ? id : 'subagent', allowedSkills });
const save = (root, id, value) => writeFile(join(root, 'agents', `${id}.json`), JSON.stringify(value));
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'agents'));
  await mkdir(join(root, 'skills'));
  await writeFile(join(root, 'skills/review.md'), content);
  return root;
}
function tools(config, personality) {
  const registered = {};
  createSkillsExtension(Type, config.skills, personality.allowedSkills)({ registerTool: tool => { registered[tool.name] = tool; } });
  return registered;
}
const call = (tool, args = {}) => tool.execute('test', args);

test('skills are scoped per personality, return exact contents, and survive source removal', async t => {
  const root = await setup(t);
  await save(root, 'orchestrator', overlay('orchestrator', ['review.md']));
  const config = await loadConfiguration(root);
  const allowed = tools(config, config.personalities[0]);
  const denied = tools(config, config.personalities[1]);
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
  await assert.rejects(loadConfiguration(root), /orchestrator allows missing skill: review.md/);
});

test('both roles get skill tools even with no file or shell tools; omission grants no skills', async t => {
  const root = await setup(t);
  await save(root, 'worker', { ...overlay('worker', ['review.md']), availableTools: ['get_goal'] });
  const config = await loadConfiguration(root);
  assert.deepEqual(config.personalities[0].allowedSkills, []);
  assert.deepEqual(config.personalities[1].availableTools, ['get_goal', 'skill_list', 'skill_read']);
  assert.equal((await call(tools(config, config.personalities[1]).skill_read, { filename: 'review.md' })).content[0].text, content);
});

test('unavailable skills do not disclose skills outside the personality allowlist', async t => {
  const root = await setup(t);
  await writeFile(join(root, 'skills/private.md'), content);
  await save(root, 'orchestrator', overlay('orchestrator', ['review.md']));
  const config = await loadConfiguration(root);
  const allowed = tools(config, config.personalities[0]);
  assert.deepEqual(JSON.parse((await call(allowed.skill_list)).content[0].text).map(s => s.filename), ['review.md']);
  for (const filename of ['private.md', 'nonexistent.md']) {
    await assert.rejects(call(allowed.skill_read, { filename }), {
      message: `Skill ${JSON.stringify(filename)} is unavailable to this agent. Call skill_list({}) to see available skills, then call skill_read with an exact filename from that list.`,
    });
  }
});

test('invalid skill allowlists and missing files fail configuration loading for both roles', async t => {
  const root = await setup(t);
  for (const id of ['orchestrator', 'worker']) {
    for (const allowed of [['missing.md'], ['../review.md'], ['/review.md'], ['review.md\n'], ['review.md', 'review.md'], [1], 'review.md', null]) {
      await save(root, id, overlay(id, allowed));
      await assert.rejects(loadConfiguration(root), /Invalid personality|missing skill/);
    }
    await save(root, id, overlay(id));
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
    await assert.rejects(loadConfiguration(root), /Invalid skill review.md/);
  }
  await rm(path);
  await symlink(join(root, 'missing'), path);
  await assert.rejects(loadConfiguration(root), /Invalid skill file/);
  await rm(join(root, 'skills'), { recursive: true });
  await symlink(join(root, 'missing'), join(root, 'skills'));
  await assert.rejects(loadConfiguration(root), /Skills must be a directory/);
});

test('actual server boot rejects missing skills, unknown tools, and role-forbidden tools before model setup', async t => {
  const root = await setup(t);
  // Redirect only environment paths in a child process; execute the real main.ts.
  const environment = `export const configRoot = ${JSON.stringify(root)};
    export const storageRoot = ${JSON.stringify(join(root, 'storage'))};
    export const environment = () => 'test';
    export const modelConfiguration = () => { throw Error('MODEL_SETUP_REACHED'); };`;
  const script = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (url.endsWith('/source/environment.ts')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(environment)} };
      return next(url, context);
    }});
    await import('./source/main.ts');`;
  for (const [value, pattern] of [
    [overlay('orchestrator', ['missing.md']), /missing skill: missing.md/],
    [overlay('worker', ['missing.md']), /worker allows missing skill: missing.md/],
    [{ ...overlay('worker'), availableTools: ['unknown_tool', 'get_goal'] }, /Unauthorized tool.*worker.*unknown_tool/],
    [{ ...overlay('worker'), availableTools: ['spawn_agent', 'get_goal'] }, /Unauthorized tool.*worker.*spawn_agent/],
    [{ ...overlay('orchestrator'), availableTools: ['unknown_tool', 'get_goal', 'update_goal', 'update_plan', 'spawn_agent'] }, /Unauthorized tool.*unknown_tool/],
    [{ ...overlay('orchestrator'), availableTools: ['bash', 'get_goal', 'update_goal', 'update_plan', 'spawn_agent'] }, /Unauthorized tool.*bash/],
    [{ ...overlay('orchestrator'), availableTools: [] }, /Missing workflow tool/],
  ]) {
    for (const id of ['orchestrator', 'worker']) await save(root, id, overlay(id));
    await save(root, value.id, value);
    await assert.rejects(promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { timeout: 15000 }), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, pattern);
      assert.doesNotMatch(error.stderr, /MODEL_SETUP_REACHED/);
      return true;
    });
  }
});

test('real Pi sessions call skill tools without workspace tools and preserve the frozen checkpoint', async t => {
  const root = await setup(t);
  for (const id of ['orchestrator', 'worker']) await save(root, id, {
    ...overlay(id, ['review.md']),
    availableTools: id === 'worker' ? ['get_goal'] : ['get_goal', 'update_goal', 'update_plan', 'spawn_agent'],
  });
  const config = await loadConfiguration(root), store = new Store(root);
  const flow = new Workflow(store, await enqueue(store, 'Test skills'), {
    ...config, id: 'config-test', models: [{ id: 'default', provider: 'faux', modelId: 'test', contextWindow: 250000 }], orchestratorModel: 'default',
  });
  await flow.save();
  validateCheckpoint(flow.state);
  assert.equal(JSON.parse(JSON.stringify(flow.state)).configuration.skills[0].content, content);
  for (const extension of config.extensions) await store.document(`${flow.prefix}/config/extensions/${extension.name}.ts`, extension.code);
  await rm(join(root, 'skills'), { recursive: true });
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const registry = { current: { models: [{ id: 'test', context_length: 250000, supported_parameters: ['tools'] }] },
    reference: () => ({ registrySnapshotId: null, registryFreshness: 'fresh' }) };
  const scripted = new ScriptedResponses({ prompt: 'Test skills', responses: config.personalities.flatMap(p => [
    { agent: p.id, tool: 'skill_list', arguments: {} },
    { agent: p.id, tool: 'skill_read', arguments: { filename: 'review.md' } },
    { agent: p.id, text: 'Done' },
  ]) });
  const adapter = new PiAdapter(store, flow, registry, 'test', '', workspace, 20, scripted);
  await adapter.initialize();
  for (const personality of config.personalities) {
    const agent = await adapter.create({ ...personality, resolvedPrompts: { ...personality.resolvedPrompts, finalAnswer: '' } });
    try {
      if (personality.role === 'orchestrator') flow.state.orchestrator.sessionId = agent.sessionId;
      assert.ok(agent.session.getActiveToolNames().includes('skill_read'));
      assert.ok(agent.session.getActiveToolNames().includes('skill_list'));
      assert.ok(!agent.session.getActiveToolNames().includes('read_skill'));
      assert.ok(!agent.session.getActiveToolNames().includes('list_skills'));
      assert.ok(!agent.session.getActiveToolNames().includes('read'));
      await agent.prompt('Use your skills');
      const results = agent.session.messages.filter(m => m.role === 'toolResult' && m.toolName !== 'get_goal');
      assert.equal(results.length, 2);
      assert.equal(JSON.parse(results[0].content[0].text)[0].filename, 'review.md');
      assert.equal(results[1].content[0].text, content);
      assert.ok(results.every(result => !result.isError));
    } finally { agent.session.dispose(); }
  }
});
