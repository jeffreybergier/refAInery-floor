import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fetchGufoCatalog, gufoRegistryURL } from '../source/backend/gufo.ts';
import { Registry } from '../source/backend/registry.ts';
import { Store } from '../source/backend/storage.ts';

test('Gufo registry uses the served context and does not admit a cached model when Gufo changes or stops', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-gufo-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root);
  const configured = 'qwen-flash-next';
  let advertised = configured;
  const registry = new Registry(store, gufoRegistryURL, async (url, init) => {
    assert.equal(url, gufoRegistryURL);
    assert.equal(init.redirect, 'error');
    return advertised ? Response.json({ data: [{ id: advertised, context_length: 65536 }] })
      : new Response(null, { status: 503 });
  }, 'gufo', undefined, configured);
  await registry.refresh();
  assert.equal(registry.current?.provider, 'gufo');
  assert.deepEqual(registry.current.models, [{ id: configured, context_length: 65536,
    supported_parameters: ['tools'], pricing: { prompt: '0', completion: '0' } }]);
  for (advertised of ['different-model', null]) {
    await registry.refresh();
    assert.equal(registry.reference().registryFreshness, 'unavailable');
  }
});

test('Gufo catalog requires the configured model instead of a built-in one', async () => {
  await assert.rejects(fetchGufoCatalog(gufoRegistryURL, ''), /requires the configured model/);
  const catalog = await fetchGufoCatalog(gufoRegistryURL, 'served-model', undefined,
    async () => Response.json({ data: [{ id: 'served-model', context_length: 262144 }] }));
  assert.deepEqual((await catalog.json()).data,
    [{ id: 'served-model', context_length: 262144, supported_parameters: ['tools'],
      pricing: { prompt: '0', completion: '0' } }]);
  await assert.rejects(fetchGufoCatalog(gufoRegistryURL, 'other-model', undefined,
    async () => Response.json({ data: [{ id: 'served-model', context_length: 262144 }] })),
    /Gufo must serve other-model/);
});
