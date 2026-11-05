import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateProviders, providerConfiguration, ProviderCatalogs, requiredCredentials, validateCredentials, modelBinding, apiFor } from '../source/backend/providers.ts';
import { providerFetch } from '../source/backend/pi.ts';
import { Store } from '../source/backend/storage.ts';
import { attachInference, responseStats } from '../source/backend/timeline-summary.ts';

const config = () => ({ schemaVersion: 1, defaultModel: { provider: 'one', model: 'model' }, providers: [{
  id: 'one', name: 'One', adapter: 'openai-completions', baseUrl: 'http://127.0.0.1:9999/v1',
  allowedSimultaneousSessions: 1, auth: { type: 'none' },
  models: [{ id: 'model', tools: true, contextWindow: 131072, maxOutputTokens: 8192 }],
}] });

test('the checked-in multi-provider example is schema-valid without network discovery', async () => {
  assert.equal(validateProviders(JSON.parse(await readFile(new URL('../examples/providers.json', import.meta.url), 'utf8'))).providers.length, 3);
});

test('provider capacity is explicit, numeric and independent of adapter, address or pricing', () => {
  for (const capacity of [0, 1, 8]) {
    const value = config(); value.providers[0].allowedSimultaneousSessions = capacity;
    assert.equal(validateProviders(value).providers[0].allowedSimultaneousSessions, capacity);
  }
  for (const capacity of [undefined, null, -1, 0.2, '1', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const value = config(); value.providers[0].allowedSimultaneousSessions = capacity;
    assert.throws(() => validateProviders(value), /Invalid providers/);
  }
  for (const extra of [{ local: true }, { schedulingClass: 'remote' }, { apiKey: 'do-not-store' }]) {
    const value = config(); Object.assign(value.providers[0], extra);
    assert.throws(() => validateProviders(value));
  }
  assert.deepEqual(validateProviders(config()).scheduler, { toolWaitYieldMs: 2000, userInteractiveAllowsYielding: true });
});

test('schema validates protocol metadata, bindings, prices and credential-free URLs before execution', () => {
  for (const change of [
    p => p.id = '__proto__', p => p.baseUrl = 'https://user:password@example.test/v1',
    p => p.baseUrl = 'https://example.test/v1?key=secret', p => p.baseUrl = 'file:///tmp/model',
    p => p.auth = { type: 'header', credentialRef: 'KEY', headerName: 'Host' },
    p => p.auth = { type: 'api-key', credentialRef: 'bad-key' },
    p => p.models.push({ ...p.models[0] }), p => p.models[0].maxOutputTokens = 999999,
    p => p.adapter = 'unknown', p => p.adapter = 'google-generative-ai',
    p => p.models[0].pricing = { currency: 'USD', input: 0 },
  ]) {
    const value = config(); change(value.providers[0]); assert.throws(() => validateProviders(value));
  }
  const value = config(); value.providers[0].adapter = 'anthropic-messages';
  delete value.providers[0].models[0].maxOutputTokens;
  assert.throws(() => validateProviders(value), /explicit output/);
  assert.deepEqual(modelBinding(undefined, config().defaultModel), config().defaultModel);
  assert.deepEqual(modelBinding('other', config().defaultModel), { provider: 'one', model: 'other' });
  assert.deepEqual(modelBinding({ provider: 'two', model: 'other' }, config().defaultModel), { provider: 'two', model: 'other' });
  assert.equal(apiFor('openrouter'), 'openai-completions');
  for (const api of ['openai-responses', 'anthropic-messages', 'google-generative-ai']) assert.equal(apiFor(api), api);
});

test('legacy operator model configuration migrates read-only and new providers take precedence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-provider-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'model.json'), JSON.stringify({ provider: 'openrouter', model: 'existing/model',
    registry: 'https://openrouter.ai/api/v1/models', compactionReserveTokens: 2048 }));
  const migrated = await providerConfiguration(root);
  assert.equal(migrated.providers[0].allowedSimultaneousSessions, 1);
  assert.equal(migrated.defaultModel.model, 'existing/model'); assert.equal(migrated.compactionReserveTokens, 2048);
  await writeFile(join(root, 'providers.json'), JSON.stringify(config()));
  assert.equal((await providerConfiguration(root)).defaultModel.provider, 'one');
  await writeFile(join(root, 'providers.json'), '{}');
  await assert.rejects(providerConfiguration(root), /Invalid providers/); // invalid new config never silently falls back
});

test('catalog freezes provider/model pairs, explicit limits and nullable pricing without discovering static offerings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-static-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const value = config(); value.providers.push({ ...structuredClone(value.providers[0]), id: 'two', auth: { type: 'api-key', credentialRef: 'SECOND_KEY' } });
  value.providers[1].models[0].pricing = { currency: 'USD', unit: 'per-million-tokens', input: 2, output: 4, cacheRead: null, cacheWrite: null };
  const validated = validateProviders(value);
  const catalogs = new ProviderCatalogs(validated, new Store(root), undefined, () => { throw new Error('Static metadata must not fetch'); });
  await catalogs.start();
  const agents = [{ id: 'root', availableTools: [] }, { id: 'specialist', availableTools: [], model: { provider: 'two', model: 'model' } }];
  const frozen = catalogs.resolve(agents);
  assert.equal(frozen.models.length, 2); assert.equal(frozen.models[0].pricing, null); assert.equal(frozen.models[0].tools, true);
  assert.equal(frozen.models[1].pricing.input, 2); assert.equal(frozen.models[1].maxOutputTokens, 8192);
  assert.equal(frozen.agents[0].model.provider, 'one'); assert.equal(agents[0].model, undefined);
  value.providers[1].models[0].pricing.input = 100;
  assert.equal(frozen.models[1].pricing.input, 2);
  assert.throws(() => catalogs.resolve([{ ...agents[0], availableTools: ['web_search'] }]), /native web capability/);
  assert.throws(() => catalogs.resolve([{ ...agents[0], model: { provider: 'missing', model: 'model' } }]), /Unknown configured provider/);
  validated.providers[0].models[0].tools = false;
  assert.throws(() => catalogs.resolve(agents), /verified tool support/);
  assert.deepEqual(requiredCredentials(validated), ['GITHUB_TOKEN', 'SECOND_KEY']);
  const credentials = validateCredentials(validated, { GITHUB_TOKEN: 'github', SECOND_KEY: 'model-secret', UNUSED: 'ignored' });
  assert.equal(credentials.UNUSED, undefined); assert.throws(() => validateCredentials(validated, { GITHUB_TOKEN: 'github' }), /SECOND_KEY/);
});

test('no-auth and custom-header transports remove native placeholders and preserve body/cancellation without global credential changes', async () => {
  const original = process.env.SECOND_KEY;
  for (const auth of [{ type: 'none' }, { type: 'header', credentialRef: 'SECOND_KEY', headerName: 'X-Endpoint-Token', prefix: 'Token ' }]) {
    let request;
    const transport = providerFetch({ connection: { adapter: 'openai-completions', auth } }, { SECOND_KEY: 'private' }, async input => { request = input; return new Response('ok'); });
    const controller = new AbortController();
    await transport('http://127.0.0.1:9999/generate?key=placeholder&api_key=placeholder&alt=sse', { method: 'POST',
      headers: { Authorization: 'Bearer placeholder', 'x-api-key': 'placeholder', 'x-goog-api-key': 'placeholder', 'Content-Type': 'application/json' },
      body: '{"test":true}', signal: controller.signal });
    assert.equal(new URL(request.url).search, '?alt=sse');
    for (const name of ['authorization', 'x-api-key', 'x-goog-api-key']) assert.equal(request.headers.get(name), null);
    assert.equal(request.headers.get('x-endpoint-token'), auth.type === 'header' ? 'Token private' : null);
    assert.equal(await request.text(), '{"test":true}'); assert.equal(request.redirect, 'error');
    controller.abort(); assert.equal(request.signal.aborted, true);
  }
  assert.equal(process.env.SECOND_KEY, original);
});

test('accounting never substitutes native zero for unknown pricing and reported charges override estimates', () => {
  const stats = { durationMs: null, cost: { amount: 0, source: 'pi-estimate' }, model: 'model' };
  const base = { id: 'call-example', startedAt: '2026-11-05T00:00:00Z', endedAt: '2026-11-05T00:00:01Z', actualModel: null, reportedCost: null };
  const message = { role: 'assistant', provider: 'one', model: 'model', usage: { input: 100, output: 20, cost: { total: 0 } } };
  assert.equal(responseStats(message, [{ provider: 'one', modelId: 'model', connection: {} }]).cost, null,
    'missing/ambiguous provider response IDs must not expose SDK zero placeholders');
  assert.equal(responseStats(message).cost.amount, 0, 'unbound historical SDK accounting is unchanged');
  assert.equal(attachInference(stats, { ...base, estimatedCost: null }, 1).cost, null);
  const estimate = { amount: 0.12, currency: 'USD', source: 'frozen-pricing' };
  assert.deepEqual(attachInference(stats, { ...base, estimatedCost: estimate }, 1).cost, { amount: 0.12, source: 'frozen-pricing' });
  assert.deepEqual(attachInference(stats, { ...base, estimatedCost: estimate, reportedCost: { amount: '0.07', currency: 'USD' } }, 1).cost,
    { amount: 0.07, source: 'provider-reported' });
});
