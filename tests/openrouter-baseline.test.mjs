import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenRouterPricing } from '../source/backend/openrouter-baseline.ts';

const rows = [
  { id: 'openai/example', canonical_slug: 'openai/example-dated', pricing: {
    prompt: '0.01', completion: '0.02', internal_reasoning: '0.03', input_cache_read: '0.001',
    input_cache_write: '0.0125', input_cache_write_1h: '0.02',
  } },
  { id: 'openai/example:batch', canonical_slug: 'openai/example-dated', pricing: { prompt: '0.005', completion: '0.01' } },
];
const tokens = { input: 100, output: 25, reasoning: 5, cacheRead: 50, cacheWrite: 10, cacheWrite1h: 2 };
const record = { provider: 'openai-codex', model: 'example-dated', tokens };

test('prices exact equivalents and preserves coverage without guessing missing prices or tokens', async () => {
  const pricing = new OpenRouterPricing(async (url, options) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/models');
    assert.equal(options.body, undefined);
    return Response.json({ data: rows });
  }, () => 0);
  const estimate = await pricing.load();
  const result = estimate([record, { ...record, provider: 'local' }, { ...record, tokens: { ...tokens, reasoning: undefined } },
    { provider: 'openrouter', model: 'openai/example:batch', tokens }], 5);
  assert.equal(result.priced, 1);
  assert.equal(result.totalRecords, 5);
  assert.ok(Math.abs(result.value - 1.74) < 1e-12);
  assert.equal(result.fetchedAt, '1970-01-01T00:00:00.000Z');
});

test('deduplicates refreshes, retains stale prices on failure, and retries after a cooldown', async () => {
  let now = 0, calls = 0, fail = false;
  const pricing = new OpenRouterPricing(async () => {
    calls++;
    if (fail) throw new Error('offline');
    return Response.json({ data: rows });
  }, () => now);
  await Promise.all([pricing.load(), pricing.load()]);
  assert.equal(calls, 1);
  now += 3_600_000;
  fail = true;
  const stale = (await pricing.load())([record], 1);
  assert.equal(stale.stale, true);
  assert.equal(stale.priced, 1);
  await pricing.load();
  assert.equal(calls, 2);
  fail = false;
  now += 60_000;
  await pricing.load();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await pricing.load())([record], 1).stale, false);
  assert.equal(calls, 3);
  const unavailable = await new OpenRouterPricing(async () => new Response(null, { status: 503 })).load();
  assert.equal(unavailable([record], 1).value, null);
});
