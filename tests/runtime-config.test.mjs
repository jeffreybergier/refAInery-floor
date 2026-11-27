import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAgentConfiguration as loadConfiguration } from '../source/backend/agent-config.ts';
import { writeCatalog } from './helpers/catalog.mjs';
import { fixtureGuidance, writeGuidance } from './helpers/guidance.mjs';

async function root(t) {
  const path = await mkdtemp(join(tmpdir(), 'refainery-runtime-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  await writeCatalog(path);
  return path;
}

test('guidance is required, validated, and preserves authored whitespace', async t => {
  const path = await root(t);
  await rm(join(path, 'guidance.json'));
  await assert.rejects(loadConfiguration(path), /guidance\.json/);
  const { legacy, ...current } = fixtureGuidance;
  await writeGuidance(path, current);
  await assert.rejects(loadConfiguration(path), /guidance\.json.*legacy/);
  await writeGuidance(path, { ...fixtureGuidance, toolDescriptions: { ...fixtureGuidance.toolDescriptions, get_goal: ' ' } });
  await assert.rejects(loadConfiguration(path), /guidance\.json.*toolDescriptions\/get_goal/);
  await writeGuidance(path, { ...fixtureGuidance, misspelled: 'Unexpected text' });
  await assert.rejects(loadConfiguration(path), /guidance\.json.*additional properties/);
  await writeGuidance(path, { ...fixtureGuidance, childResultPrefix: '  Custom prefix:\n' });
  assert.equal((await loadConfiguration(path)).guidance.childResultPrefix, '  Custom prefix:\n');
});

test('absent runtime configuration defaults to unlimited', async t => {
  assert.deepEqual((await loadConfiguration(await root(t))).runtime,
    { schemaVersion: 1, maxInferenceCalls: 0, promptTimeoutMs: 0 });
});

for (const limit of [0, 1, 15, 100]) {
  test(`runtime configuration accepts ${limit} and snapshots its value`, async t => {
    const path = await root(t);
    const runtime = { schemaVersion: 1, maxInferenceCalls: limit };
    await writeFile(join(path, 'runtime.json'), JSON.stringify(runtime));
    const config = await loadConfiguration(path);
    await writeFile(join(path, 'runtime.json'), JSON.stringify({ ...runtime, maxInferenceCalls: 999 }));
    assert.deepEqual(config.runtime, { ...runtime, promptTimeoutMs: 0 });
  });
}

for (const promptTimeoutMs of [0, 1, 180000, 2147483647]) {
  test(`prompt timeout accepts and freezes ${promptTimeoutMs} milliseconds`, async t => {
    const path = await root(t);
    const runtime = { schemaVersion: 1, maxInferenceCalls: 15, promptTimeoutMs };
    await writeFile(join(path, 'runtime.json'), JSON.stringify(runtime));
    const config = await loadConfiguration(path);
    await writeFile(join(path, 'runtime.json'), JSON.stringify({ ...runtime, promptTimeoutMs: 999 }));
    assert.deepEqual(config.runtime, runtime);
  });
}

for (const value of [
  ...[-1, 1.5, '180000', null, false, 2147483648].map(promptTimeoutMs =>
    ({ schemaVersion: 1, maxInferenceCalls: 0, promptTimeoutMs })),
  { schemaVersion: 1, maxInferenceCalls: -1 },
  { schemaVersion: 1, maxInferenceCalls: 1.5 },
  { schemaVersion: 1, maxInferenceCalls: '15' },
  { schemaVersion: 1, maxInferenceCalls: null },
  { schemaVersion: 1, maxInferenceCalls: false },
  { schemaVersion: 1, maxInferenceCalls: 1e20 },
  { schemaVersion: 1 },
  { schemaVersion: 2, maxInferenceCalls: 0 },
  { schemaVersion: 1, maxInferenceCalls: 0, maxRounds: 15 },
  null,
]) {
  test(`invalid runtime configuration fails closed: ${JSON.stringify(value)}`, async t => {
    const path = await root(t);
    await writeFile(join(path, 'runtime.json'), JSON.stringify(value));
    await assert.rejects(loadConfiguration(path), /Invalid runtime configuration/);
  });
}

test('malformed runtime JSON does not fall back to unlimited', async t => {
  const path = await root(t);
  await writeFile(join(path, 'runtime.json'), '{');
  await assert.rejects(loadConfiguration(path), /Configuration error/);
});

test('dangling runtime symlink does not fall back to unlimited', async t => {
  const path = await root(t);
  await symlink(join(path, 'missing.json'), join(path, 'runtime.json'));
  await assert.rejects(loadConfiguration(path));
});
