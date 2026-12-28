import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeGuidance } from './helpers/guidance.mjs';
import { writeAgentRoleFixtures } from './helpers/agent-roles.mjs';
import { stringify } from 'yaml';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';

const json = (file, data) => writeFile(file, JSON.stringify(data));
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-inheritance-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'config');
  await mkdir(join(config, 'agents'), { recursive: true });
  await writeGuidance(config);
  await writeAgentRoleFixtures(config);
  await json(join(config, 'agents.json'), { schemaVersion: 3, rootAgent: 'root', agents: ['root', 'child'] });
  const definitions = {
    root: { schemaVersion: 3, id: 'root', name: 'Root', extends: 'config:orchestrator',
      availableTools: ['update_goal', 'spawn_agent'], allowedAgents: ['child'] },
    child: { schemaVersion: 3, id: 'child', name: 'Child', extends: 'config:worker', availableTools: ['update_goal'] },
  };
  const save = async (id, value = definitions[id]) => writeFile(join(config, `agents/${id}.yaml`), stringify(value));
  await save('root'); await save('child');
  return { config, definitions, save };
}
// @relation(RF-SWT-FLOOR-066, scope=line, role=Test)
test('single inheritance replaces strings/arrays and merges message members; freezes provenance', async t => {
  const { config, definitions, save } = await setup(t);
  await save('template', { schemaVersion: 3, id: 'template', extends: 'config:worker',
    availableTools: ['read'], instructions: 'Template instructions',
    prompts: { firstReply: { text: 'Template reply', tools: ['get_goal', 'get_goal'] },
      spawnFinished: { text: 'Template child review' } } });
  definitions.child.extends = 'config:template';
  definitions.child.instructions = ''; definitions.child.availableTools = [];
  definitions.child.prompts = { firstReply: { text: '' }, spawnFinished: { tools: ['list_agents'] } };
  await save('child');
  const c = await loadAgentConfiguration(config), child = c.agents[1];
  assert.equal(child.instructions, ''); assert.deepEqual(child.availableTools, []);
  assert.deepEqual(child.prompts.firstReply, { text: '', tools: ['get_goal', 'get_goal'] });
  assert.equal(child.prompts.spawnFinished.text, 'Template child review');
  assert.deepEqual(child.prompts.spawnFinished.tools, ['list_agents']);
  assert.deepEqual(child.sources.map(s => s.reference), ['builtin:agent', 'config:worker', 'config:template', 'config:child']);
  assert(child.sources.every(s => /^[a-f0-9]{64}$/.test(s.sha256)));
  definitions.child.prompts.firstReply.tools = []; await save('child');
  const changed = await loadAgentConfiguration(config);
  assert.deepEqual(changed.agents[1].prompts.firstReply, { text: '', tools: [] });
  assert.notEqual(changed.agents[1].sources.at(-1).sha256, child.sources.at(-1).sha256);
});

// @relation(RF-SWT-FLOOR-066, scope=line, role=Test)
test('SUPER composes resolved parent fields in place; permissions deduplicate but injections do not', async t => {
  const { config, definitions, save } = await setup(t);
  await save('base', { schemaVersion: 3, id: 'base', extends: 'builtin:agent',
    instructions: 'Base $& {{ CURRENT WORKING DIRECTORY }}',
    availableTools: ['spawn_agent', 'read'], allowedAgents: ['child'],
    prompts: { firstReply: { text: 'Base reply', tools: ['get_goal', 'get_goal'] } } });
  await save('middle', { schemaVersion: 3, id: 'middle', extends: 'config:base',
    instructions: '{{SUPER}}\nMiddle',
    availableTools: ['list_agents', '{{ SUPER }}', 'read'],
    allowedAgents: ['child', '{{ SUPER }}'],
    prompts: { firstReply: { text: 'Before\n{{ SUPER }}\nAfter', tools: ['list_agents', '{{SUPER}}'] } } });
  definitions.root = { schemaVersion: 3, id: 'root', name: 'Root', extends: 'config:middle',
    instructions: '{{ SUPER }}\nLeaf', availableTools: ['{{ SUPER }}', 'update_goal'],
    prompts: { firstReply: { tools: ['{{ SUPER }}', 'get_goal'] } } };
  await save('root');
  const resolved = (await loadAgentConfiguration(config)).agents[0];
  assert.equal(resolved.instructions, 'Base $& {{ CURRENT WORKING DIRECTORY }}\nMiddle\nLeaf');
  assert.equal(resolved.prompts.firstReply.text, 'Before\nBase reply\nAfter');
  assert.deepEqual(resolved.prompts.firstReply.tools, ['list_agents', 'get_goal', 'get_goal', 'get_goal']);
  assert.deepEqual(resolved.availableTools, ['list_agents', 'spawn_agent', 'read', 'update_goal']);
  assert.deepEqual(resolved.allowedAgents, ['child']);
  assert.deepEqual(resolved.sources.map(source => source.reference), ['builtin:agent', 'config:base', 'config:middle', 'config:root']);
  definitions.root.instructions = ''; definitions.root.availableTools = []; definitions.root.allowedAgents = [];
  definitions.root.prompts.firstReply = { text: 'Replacement', tools: [] };
  await save('root');
  const cleared = (await loadAgentConfiguration(config)).agents[0];
  assert.equal(cleared.instructions, ''); assert.deepEqual(cleared.availableTools, []);
  assert.deepEqual(cleared.allowedAgents, []);
  assert.deepEqual(cleared.prompts.firstReply, { text: 'Replacement', tools: [] });
});

test('SUPER requires a parent and standalone array elements; invalid inherited tools still fail before intake', async t => {
  const { definitions, save, config } = await setup(t);
  for (const patch of [
    { extends: undefined, instructions: '{{ SUPER }}' },
    { availableTools: ['prefix{{ SUPER }}'] },
    { allowedAgents: ['{{ SUPER }}child'] },
    { prompts: { firstReply: { tools: ['{{ SUPER }}', 'unknown_tool'] } } },
  ]) {
    await save('root', { ...definitions.root, ...patch });
    await assert.rejects(loadAgentConfiguration(config), /Configuration error/);
  }
});

// @relation(RF-SWT-FLOOR-066, RF-SWT-FLOOR-067, scope=line, role=Test)
test('invalid inheritance, identities, messages and tool schemas fail before intake', async t => {
  const { config, definitions, save } = await setup(t);
  for (const patch of [
    { extends: 'builtin:missing' }, { extends: 'config:child' }, { extends: '../outside' },
    { name: undefined }, { role: 'worker' }, { prompts: { childReview: { text: 'retired' } } },
    { prompts: { firstReply: 'old string' } }, { prompts: { firstReply: { tools: 'get_goal' } } },
    { prompts: { firstReply: { tools: ['missing'] } } },
    { prompts: { firstReply: { tools: ['read'] } } },
    { prompts: { firstReply: { tools: ['update_goal'] } } },
    { prompts: { firstReply: { tools: ['web_search'] } } },
  ]) {
    await save('child', { ...definitions.child, ...patch });
    await assert.rejects(loadAgentConfiguration(config), /Configuration error/);
  }
  await save('child', { ...definitions.child, extends: 'config:template' });
  await save('template', { schemaVersion: 3, id: 'template', extends: 'config:child' });
  await assert.rejects(loadAgentConfiguration(config), /Inheritance cycle/);
  await rm(join(config, 'agents/template.yaml'));
  const outside = join(config, '..', 'outside.json');
  await json(outside, { schemaVersion: 3, id: 'template' });
  await symlink(outside, join(config, 'agents/template.yaml'));
  await assert.rejects(loadAgentConfiguration(config), /missing or unreadable/);
});

// @relation(RF-SWT-FLOOR-059, scope=line, role=Test)
test('shell and video tools require explicit grants and do not leak to the orchestrator', async t => {
  const { config, definitions, save } = await setup(t);
  const extra = ['powershell', 'gufo_video'];
  await save('child', { ...definitions.child, availableTools: extra });
  const { agents } = await loadAgentConfiguration(config);
  assert.deepEqual(agents.find(a => a.id === 'child').availableTools, extra);
  assert(!agents.find(a => a.id === 'root').availableTools.some(tool => extra.includes(tool)));
});

// @relation(RF-SWT-FLOOR-059, RF-SWT-FLOOR-067, RF-SYST-017, scope=line, role=Test)
test('native startup rejects removed skill grants and tool names before launching Pi', async t => {
  const { config, definitions, save } = await setup(t);
  const env = { ...process.env, REFAINERY_CONFIG_DIR: config, REFAINERY_PI_BIN: '/invalid-fixture-pi' };
  // tools.json no longer authorizes arbitrary executables.
  await json(join(config, 'tools.json'), { pw: { description: 'Retired bridge' } });
  for (const [patch, expected] of [
    [{ allowedSkills: [] }, /allowedSkills/],
    ...['pw', 'skill_list', 'skill_read'].map(tool => [{ availableTools: ['update_goal', tool] }, new RegExp(`undeclared tool ${tool}`)]),
    [{ prompts: { firstReply: { tools: ['skill_list'] } } }, /no injectable tool named/],
  ]) {
    await save('child', { ...definitions.child, ...patch });
    await assert.rejects(promisify(execFile)(process.execPath, ['source/main.ts'], { env, timeout: 15000 }), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, expected);
      assert.doesNotMatch(error.stdout, /listening/);
      return true;
    });
  }
});

test('skill grants are closed sets that inherit and compose with SUPER; omission keeps the profile default', async t => {
  const { config, definitions, save } = await setup(t);
  await save('base', { schemaVersion: 3, id: 'base', extends: 'builtin:agent', skills: ['browser-use'] });
  await save('middle', { schemaVersion: 3, id: 'middle', extends: 'config:base',
    skills: ['git-github', '{{ SUPER }}'] });
  definitions.root = { schemaVersion: 3, id: 'root', name: 'Root', extends: 'config:middle',
    availableTools: ['get_goal', 'update_goal'], allowedAgents: [], skills: ['git-github', '{{ SUPER }}'] };
  await save('root');
  const granted = (await loadAgentConfiguration(config)).agents[0];
  assert.deepEqual(granted.skills, ['git-github', 'browser-use']); // resolved duplicates deduplicate
  definitions.root = { ...definitions.root, skills: [] }; await save('root');
  assert.deepEqual((await loadAgentConfiguration(config)).agents[0].skills, []);
  delete definitions.root.skills; await save('root');
  assert.deepEqual((await loadAgentConfiguration(config)).agents[0].skills, ['git-github', 'browser-use']);
  // A parentless agent that omits skills keeps the profile default, and SUPER still requires extends.
  const plain = (await loadAgentConfiguration(config)).agents[1];
  assert.equal(plain.skills, undefined);
  await save('root', { ...definitions.root, extends: undefined, skills: ['{{ SUPER }}'] });
  await assert.rejects(loadAgentConfiguration(config), /Configuration error/);
});

// @relation(RF-SWT-FLOOR-159, scope=range_start, role=Test)
test('thinking levels inherit like the model binding, override per child, and reject unknown levels', async t => {
  const { config, definitions, save } = await setup(t);
  // A level set on the parent flows to a child that omits it.
  definitions.root.thinkingLevel = 'xhigh';
  await save('root');
  // Re-parent under root and close the child's delegation set so the fixture
  // stays loadable; only the thinking level is under test here.
  definitions.child.extends = 'config:root';
  definitions.child.allowedAgents = [];
  await save('child');
  let loaded = await loadAgentConfiguration(config);
  assert.equal(loaded.agents[0].thinkingLevel, 'xhigh');
  assert.equal(loaded.agents[1].thinkingLevel, 'xhigh', 'the child inherits the parent level');
  // An explicit child level replaces the inherited one.
  await save('child', { ...definitions.child, thinkingLevel: 'low' });
  loaded = await loadAgentConfiguration(config);
  assert.equal(loaded.agents[1].thinkingLevel, 'low');
  // A level outside the Pi set fails schema validation before intake.
  await save('child', { ...definitions.child, thinkingLevel: 'loud' });
  await assert.rejects(loadAgentConfiguration(config), /Invalid/);
});
// @relation(RF-SWT-FLOOR-159, scope=range_end)
