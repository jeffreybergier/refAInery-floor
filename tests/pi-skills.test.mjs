import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { listProfileSkills, profileSkillDirectories, skillFlags } from '../source/backend/pi-skills.ts';

async function skillsFixture(t, definitions) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, frontmatter] of Object.entries(definitions)) {
    const directory = join(root, name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'SKILL.md'), frontmatter);
  }
  const previous = process.env.REFAINERY_PI_SKILLS_DIR;
  process.env.REFAINERY_PI_SKILLS_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.REFAINERY_PI_SKILLS_DIR; else process.env.REFAINERY_PI_SKILLS_DIR = previous; });
  return root;
}

test('profile skill discovery reports names, descriptions, and the directories Pi would load', async t => {
  const root = await skillsFixture(t, {
    demo: '---\nname: demo\ndescription: Demo    skill\n---\nBody\n',
    nested: '---\nname: nested-skill\ndescription: Found recursively\n---\n',
    broken: '# not frontmatter\n',
    'no-description': '---\nname: no-description\n---\n',
  });
  assert.deepEqual(profileSkillDirectories(), [root]);
  assert.deepEqual(await listProfileSkills(), [
    { name: 'demo', description: 'Demo skill', directory: join(root, 'demo') },
    { name: 'nested-skill', description: 'Found recursively', directory: join(root, 'nested') },
  ]);
});

test('grants close the skill set; omission keeps the profile default and unknown names fail closed', async t => {
  const root = await skillsFixture(t, { demo: '---\nname: demo\ndescription: Demo skill\n---\n' });
  const available = await listProfileSkills();
  assert.deepEqual(skillFlags(undefined, available), []);
  assert.deepEqual(skillFlags([], available), ['--no-skills']);
  assert.deepEqual(skillFlags(['demo'], available), ['--no-skills', '--skill', join(root, 'demo')]);
  assert.throws(() => skillFlags(['missing'], available), /Unknown skill "missing"/);
});

test('a missing skills directory is an empty discovery, never a failure', async t => {
  await skillsFixture(t, {});
  process.env.REFAINERY_PI_SKILLS_DIR = join(tmpdir(), 'refainery-skills-absent-directory');
  assert.deepEqual(await listProfileSkills(), []);
});
