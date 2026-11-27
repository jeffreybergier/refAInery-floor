import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SettingsManager } from '@earendil-works/pi-coding-agent';
import { modelConfiguration } from '../source/environment.ts';
import { resolveModelLimits, resolveRunModelLimits } from '../source/backend/model-limits.ts';

const base = { provider: 'openrouter', model: 'test', registry: 'https://openrouter.ai/api/v1/models' };
async function config(t, value) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-model-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'model.json'), JSON.stringify(value));
  return { root, read: () => modelConfiguration(root) };
}

test('model limits are configurable, frozen values; omission uses catalog and Pi defaults', async t => {
  assert.deepEqual(resolveModelLimits({}, 262144), {
    contextWindow: 262144, compactionReserveTokens: SettingsManager.inMemory().getCompactionReserveTokens(),
  });
  const expected = { ...base, contextWindow: 32768, compactionReserveTokens: 4096 };
  const fixture = await config(t, expected);
  const loaded = await fixture.read();
  assert.deepEqual(loaded, expected);
  assert.deepEqual(resolveModelLimits(loaded, 262144), { contextWindow: 32768, compactionReserveTokens: 4096 });
  await writeFile(join(fixture.root, 'model.json'), JSON.stringify({ ...expected, contextWindow: 65536 }));
  assert.equal(loaded.contextWindow, 32768);
  assert.equal((await fixture.read()).contextWindow, 65536);
});

for (const field of ['contextWindow', 'compactionReserveTokens']) {
  for (const value of [0, -1, 1.5, '262144', null, false, Number.MAX_SAFE_INTEGER + 1]) {
    test(`${field} rejects ${JSON.stringify(value)}`, async t => {
      const fixture = await config(t, { ...base, [field]: value });
      await assert.rejects(fixture.read(), /positive safe integer/);
    });
  }
}

test('model limits reject oversubscribed capacity and insufficient handoff reserve', () => {
  assert.throws(() => resolveModelLimits({ contextWindow: 262144 }, 131072), /exceeds/);
  assert.throws(() => resolveModelLimits({ contextWindow: 8192 }, 32768), /leave room/);
  for (const compactionReserveTokens of [32768, 40000]) {
    assert.throws(() => resolveModelLimits({ contextWindow: 32768, compactionReserveTokens }, 32768), /leave room/);
  }
  assert.deepEqual(resolveModelLimits({ contextWindow: 8192, compactionReserveTokens: 1024 }, 32768),
    { contextWindow: 8192, compactionReserveTokens: 1024 });
});

test('a run applies the operator override only to its selected model, never to smaller delegated models', () => {
  const override = { contextWindow: 262144, compactionReserveTokens: 4096 };
  const reserve = SettingsManager.inMemory().getCompactionReserveTokens();
  assert.deepEqual(resolveRunModelLimits(override, 262144, true),
    { contextWindow: 262144, compactionReserveTokens: 4096 });
  assert.deepEqual(resolveRunModelLimits(override, 131072, false),
    { contextWindow: 131072, compactionReserveTokens: reserve });
  assert.throws(() => resolveRunModelLimits(override, 131072, true), /exceeds/);
  assert.throws(() => resolveRunModelLimits({ contextWindow: 0 }, 131072, false), /positive safe integer/);
});

test('model config rejects misspelled limits rather than silently using defaults', async t => {
  const fixture = await config(t, { ...base, contextLimit: 262144 });
  await assert.rejects(fixture.read(), /Invalid model.json/);
});

test('Gufo selects its model from config and pins only the registry source', async t => {
  const gufo = { provider: 'gufo', model: 'qwen-flash-next', registry: 'http://gufo-server:8080/v1/models' };
  assert.deepEqual(await (await config(t, gufo)).read(), gufo);
  await assert.rejects((await config(t, { ...gufo, registry: base.registry })).read(), /Gufo requires/);
});
