import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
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

// @relation(RF-SWT-FLOOR-092, scope=range_start, role=Test)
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

test('the Pi profile layout decides the scanned directories unless an override names one', async t => {
  const previousAgent = process.env.PI_CODING_AGENT_DIR, previousSkills = process.env.REFAINERY_PI_SKILLS_DIR;
  t.after(() => {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent;
    if (previousSkills === undefined) delete process.env.REFAINERY_PI_SKILLS_DIR; else process.env.REFAINERY_PI_SKILLS_DIR = previousSkills;
  });

  process.env.REFAINERY_PI_SKILLS_DIR = join(tmpdir(), 'refainery-skills-single-directory');
  process.env.PI_CODING_AGENT_DIR = join(tmpdir(), 'refainery-skills-ignored-agent-root');
  assert.deepEqual(profileSkillDirectories(), [process.env.REFAINERY_PI_SKILLS_DIR],
    'one explicit directory replaces the whole profile layout');

  delete process.env.REFAINERY_PI_SKILLS_DIR;
  process.env.PI_CODING_AGENT_DIR = '/fixture/agent';
  assert.deepEqual(profileSkillDirectories(), ['/fixture/agent/skills', join(process.env.HOME ?? '', '.agents', 'skills')],
    'a relocated profile still adds the shared .agents directory');
});

test('discovery reads the first skill document in a directory and stops descending', async t => {
  const root = await skillsFixture(t, {});
  await mkdir(join(root, 'pack', 'inner'), { recursive: true });
  await writeFile(join(root, 'pack', 'SKILL.md'), '---\nname: outer\ndescription: The pack skill\n---\n');
  await writeFile(join(root, 'pack', 'inner', 'SKILL.md'), '---\nname: inner\ndescription: Never discovered\n---\n');
  await mkdir(join(root, '.vendored', 'hidden'), { recursive: true });
  await writeFile(join(root, '.vendored', 'hidden', 'SKILL.md'), '---\nname: hidden\ndescription: Vendored\n---\n');
  await writeFile(join(root, 'notes.md'), '---\nname: loose\ndescription: Not in a skill directory\n---\n');
  assert.deepEqual(await listProfileSkills(), [{ name: 'outer', description: 'The pack skill', directory: join(root, 'pack') }]);
});

test('skill documents without usable frontmatter stay out of the listing', async t => {
  const root = await skillsFixture(t, {
    unreadable: '---\nname: broken\n\tdescription: tabbed frontmatter\n---\n',
    numbers: '---\nname: 7\ndescription: A numeric name\n---\n',
    'description-object': '---\nname: description-object\ndescription:\n  text: nested\n---\n',
    carriage: '---\r\nname: crlf\r\ndescription: Windows line endings\r\n---\r\n',
  });
  assert.deepEqual(await listProfileSkills(), [
    { name: 'crlf', description: 'Windows line endings', directory: join(root, 'carriage') },
  ]);
});

test('one name is listed once, from the directory the scan reaches first', async t => {
  const root = await skillsFixture(t, {});
  for (const [directory, description] of [['a-first', 'Wins the race'], ['z-later', 'Loses the race']]) {
    await mkdir(join(root, directory), { recursive: true });
    await writeFile(join(root, directory, 'SKILL.md'), `---\nname: shared\ndescription: ${description}\n---\n`);
  }
  const listed = await listProfileSkills();
  assert.equal(listed.length, 1, 'a repeated name is never listed twice');
  assert.equal(listed[0].name, 'shared');
  // Pi lists a directory's entries in readdir order, so the first listed directory wins.
  const directories = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name);
  assert.equal(listed[0].directory, join(root, directories[0]), 'the first discovered directory is kept');
});

test('a directory that cannot be read is skipped, and the scan is bounded in depth', async t => {
  const previous = process.env.REFAINERY_PI_SKILLS_DIR;
  t.after(() => { if (previous === undefined) delete process.env.REFAINERY_PI_SKILLS_DIR; else process.env.REFAINERY_PI_SKILLS_DIR = previous; });
  const blocked = await mkdtemp(join(tmpdir(), 'refainery-skills-file-'));
  t.after(() => rm(blocked, { recursive: true, force: true }));
  const blockingFile = join(blocked, 'not-a-directory');
  await writeFile(blockingFile, 'readdir must fail here\n');
  process.env.REFAINERY_PI_SKILLS_DIR = blockingFile;
  assert.deepEqual(await listProfileSkills(), [], 'an unreadable skill root is an empty listing, not a crash');

  const root = await mkdtemp(join(tmpdir(), 'refainery-skills-depth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.REFAINERY_PI_SKILLS_DIR = root;
  const tooDeep = ['a', 'b', 'c', 'd', 'e'].reduce((path, part) => join(path, part), root);
  await mkdir(tooDeep, { recursive: true });
  await writeFile(join(tooDeep, 'SKILL.md'), '---\nname: too-deep\ndescription: Below the depth bound\n---\n');
  assert.deepEqual(await listProfileSkills(), [], 'the scan never opens the fifth level');
  const atTheBound = tooDeep.split('/').slice(0, -1).join('/');
  await writeFile(join(atTheBound, 'SKILL.md'), '---\nname: deep-enough\ndescription: At the depth bound\n---\n');
  assert.deepEqual((await listProfileSkills()).map(({ name }) => name), ['deep-enough'],
    'the fourth level is still scanned, and its own document ends the descent');
});
// @relation(RF-SWT-FLOOR-092, scope=range_end)

test('grants close the skill set; omission keeps the profile default and unknown names fail closed', async t => {
  const root = await skillsFixture(t, { demo: '---\nname: demo\ndescription: Demo skill\n---\n' });
  const available = await listProfileSkills();
  assert.deepEqual(skillFlags(undefined, available), []);
  assert.deepEqual(skillFlags([], available), ['--no-skills']);
  assert.deepEqual(skillFlags(['demo'], available), ['--no-skills', '--skill', join(root, 'demo')]);
  assert.throws(() => skillFlags(['missing'], available), /Unknown skill "missing"/);
});

// @relation(RF-SWT-FLOOR-092, scope=range_start, role=Test)
test('a grant names a discovered directory, never a caller-supplied path', async t => {
  const root = await skillsFixture(t, { demo: '---\nname: demo\ndescription: Demo skill\n---\n' });
  const available = await listProfileSkills();

  assert.deepEqual(skillFlags(['demo'], available), ['--no-skills', '--skill', join(root, 'demo')],
    'the flag carries the discovered directory rather than the grant name');
  for (const grant of [join(root, 'demo'), '../../etc', 'Demo', 'demo ']) {
    assert.throws(() => skillFlags([grant], available), /Unknown skill/, JSON.stringify(grant));
  }
  assert.throws(() => skillFlags(['demo', 'absent'], available), /Unknown skill "absent"/);
  assert.deepEqual(skillFlags(undefined, []), [], 'an omitted grant still keeps the profile default');
  assert.deepEqual(skillFlags([], []), ['--no-skills'], 'an empty grant still closes the set with no profile skills');
  assert.throws(() => skillFlags(['demo'], []), /Unknown skill "demo"/, 'an empty profile satisfies nothing');
});
// @relation(RF-SWT-FLOOR-092, scope=range_end)

test('a missing skills directory is an empty discovery, never a failure', async t => {
  await skillsFixture(t, {});
  process.env.REFAINERY_PI_SKILLS_DIR = join(tmpdir(), 'refainery-skills-absent-directory');
  assert.deepEqual(await listProfileSkills(), []);
});
