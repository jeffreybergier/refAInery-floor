import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadOpenRouterProxies, OpenRouterPricing } from '../source/backend/openrouter-baseline.ts';

const rows = [
  { id: 'openai/example', canonical_slug: 'openai/example-dated', pricing: {
    prompt: '0.01', completion: '0.02', internal_reasoning: '0.03', input_cache_read: '0.001',
    input_cache_write: '0.0125', input_cache_write_1h: '0.02',
  } },
  { id: 'openai/example:batch', canonical_slug: 'openai/example-dated', pricing: { prompt: '0.005', completion: '0.01' } },
];
const tokens = { input: 100, output: 25, reasoning: 5, cacheRead: 50, cacheWrite: 10, cacheWrite1h: 2 };
const record = { provider: 'openai-codex', model: 'example-dated', tokens };
// Cache-free usage: the only shape a rate row without cache prices can ever bill.
const flat = { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 };

// Prices records from a fixed catalog through an injected fetch, on a frozen clock.
const priceWith = async (catalog, records, proxies) => {
  const estimate = await new OpenRouterPricing(async () => Response.json({ data: catalog }), () => 0, proxies).load();
  return estimate(Array.isArray(records) ? records : [records], Array.isArray(records) ? records.length : 1);
};

// @relation(RF-SWT-FLOOR-086, scope=line, role=Test)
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

// @relation(RF-SWT-FLOOR-088, scope=line, role=Test)
test('loads configured proxy IDs and labels only proxies used in the estimate', async t => {
  const root = await mkdtemp(join(tmpdir(), 'floor-baseline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal((await loadOpenRouterProxies(root)).size, 0);
  await writeFile(join(root, 'openrouter-baseline.json'), JSON.stringify({ proxies: { 'local/model': 'openai/example' } }));
  const pricing = new OpenRouterPricing(async () => Response.json({ data: rows }), () => 0, await loadOpenRouterProxies(root));
  const estimate = await pricing.load();
  const result = estimate([{ ...record, provider: 'local', model: 'model' }, record], 2);
  assert.equal(result.priced, 2);
  assert.deepEqual(result.proxiesUsed, ['openai/example']);
  assert.deepEqual(estimate([record], 1).proxiesUsed, []);
});

// @relation(RF-SWT-FLOOR-087, scope=line, role=Test)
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

// @relation(RF-SWT-FLOOR-086, scope=range_start, role=Test)
test('a priced record sums each published rate against exactly the tokens it matches', async () => {
  const summed = await priceWith(rows, [record]);
  assert.equal(summed.priced, 1);
  const expected = 100 * 0.01 + (25 - 5) * 0.02 + 5 * 0.03 + 50 * 0.001 + (10 - 2) * 0.0125 + 2 * 0.02;
  assert.ok(Math.abs(summed.value - expected) < 1e-12, String(summed.value));

  // A published per-request fee belongs to every priced record, not to the call.
  const fee = [{ id: 'openai/fee', pricing: { prompt: 1, completion: 2, request: 0.5 } }];
  const billed = await priceWith(fee, [{ provider: 'openai', model: 'fee', tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
    { provider: 'openai', model: 'fee', tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }]);
  assert.equal(billed.priced, 2);
  assert.equal(billed.value, 7);

  // With no separate reasoning rate, reasoning tokens bill at the completion rate.
  const sameRate = await priceWith(fee, [{ provider: 'openai', model: 'fee',
    tokens: { input: 1, output: 3, reasoning: 1, cacheRead: 0, cacheWrite: 0 } }]);
  assert.equal(sameRate.value, 1 * 1 + 2 * 2 + 1 * 2 + 0.5);
});

test('a recorded identity is only priced when it is the published model it claims to be', async () => {
  const cases = [
    ['the codex account publishes OpenAI models', { provider: 'openai-codex', model: 'example-dated' }, true],
    ['the bare publisher prefix is accepted', { provider: 'openai', model: 'openai/example-dated' }, true],
    ['the aggregator namespace is accepted verbatim', { provider: 'openrouter', model: 'openai/example-dated' }, true],
    ['a local provider naming someone else model is refused', { provider: 'local', model: 'openai/example-dated' }, false],
    ['the proxy is looked up under the recorded provider and model', { provider: 'local', model: 'example' }, true],
    ['a model only published under someone else namespace is refused', { provider: 'local', model: 'local/example' }, false],
    ['a model absent from the catalog is refused', { provider: 'openai', model: 'not-published' }, false],
    ['a record without a provider is refused', { provider: null, model: 'example-dated' }, false],
    ['a record without a model is refused', { provider: 'openai', model: null }, false],
    ['a record without tokens is refused', { provider: 'openai', model: 'example-dated', tokens: undefined }, false],
  ];
  const proxies = new Map([['local/example', 'openai/example']]);
  for (const [label, identity, priced] of cases) {
    const result = await priceWith(rows, { tokens, ...identity }, proxies);
    assert.equal(result.priced, priced ? 1 : 0, label);
    assert.equal(result.value === null, !priced, label);
    assert.deepEqual(result.proxiesUsed, identity.provider === 'local' && identity.model === 'example' ? ['openai/example'] : [], label);
  }
});

test('a fixed alias table prices renamed models and nothing else', async () => {
  const aliased = [
    { id: 'anthropic/claude-sonnet-4.5', pricing: { prompt: 1, completion: 2 } },
    { id: 'anthropic/claude-sonnet-4.6', pricing: { prompt: 2, completion: 4 } },
  ];
  // The recorded dated ID is gone from the catalog; only its published successor is priced.
  const dated = await priceWith(aliased, { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929', tokens: flat });
  assert.equal(dated.priced, 1);
  assert.equal(dated.value, 10 * 1 + 10 * 2);
  // Both the recorded ID and its alias target are published: the exact row wins.
  const competing = [...aliased, { id: 'anthropic/claude-sonnet-4-6', pricing: { prompt: 2, completion: 4 } },
    { id: 'anthropic/claude-sonnet-4.5', pricing: { prompt: 8, completion: 8 } }];
  const renamed = await priceWith(competing, { provider: 'anthropic', model: 'claude-sonnet-4-6', tokens: flat });
  assert.equal(renamed.priced, 1);
  assert.equal(renamed.value, 10 * 2 + 10 * 4, 'an exact catalog row wins over the alias table');
  const unknown = await priceWith(aliased, { provider: 'anthropic', model: 'claude-haiku-4-5-20251001', tokens: flat });
  assert.equal(unknown.priced, 0, 'only the four configured aliases are substituted');
});

test('partial token accounting is never priced with a guessed rate', async () => {
  const full = [rows[0]];
  const noCacheRates = [{ id: 'openai/example', pricing: { prompt: '0.01', completion: '0.02' } }];
  const readRate = [{ id: 'openai/example',
    pricing: { prompt: '0.01', completion: '0.02', input_cache_read: '0.001' } }];
  const writeRate = [{ id: 'openai/example',
    pricing: { prompt: '0.01', completion: '0.02', input_cache_read: '0.001', input_cache_write: '0.0125' } }];
  const splitReasoning = [{ id: 'openai/example',
    pricing: { prompt: '0.01', completion: '0.02', input_cache_read: '0.001', input_cache_write: '0.0125',
      input_cache_write_1h: '0.02', internal_reasoning: '0.03' } }];
  const unpriceable = [
    ['a missing uncached input count', full, { ...tokens, input: undefined }],
    ['a missing output count', full, { ...tokens, output: undefined }],
    ['a missing cache read count', full, { ...tokens, cacheRead: undefined }],
    ['a missing cache write count', full, { ...tokens, cacheWrite: undefined }],
    ['an hourly write larger than the whole write', full, { ...tokens, cacheWrite1h: 11 }],
    ['output billed as an image', full, { ...tokens, imageOutput: 1 }],
    ['reasoning larger than the reported output', full, { ...tokens, reasoning: 26 }],
    ['cache reads with no published read rate', noCacheRates, tokens],
    ['cache writes with no published write rate', readRate, { ...tokens, cacheWrite1h: 0 }],
    ['hourly writes with no published hourly rate', writeRate, tokens],
    ['output with no reasoning split while reasoning bills separately', splitReasoning,
      { ...tokens, reasoning: undefined }],
  ];
  for (const [label, catalog, usage] of unpriceable) {
    const result = await priceWith(catalog, { provider: 'openai', model: 'example', tokens: usage });
    assert.equal(result.priced, 0, label);
    assert.equal(result.value, null, label);
  }
  // The same reasoning rule keeps a zero-output record and a record reporting its reasoning split.
  const kept = await priceWith(splitReasoning, [
    { provider: 'openai', model: 'example', tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } },
    { provider: 'openai', model: 'example', tokens: { ...tokens, reasoning: 25 } },
  ]);
  assert.equal(kept.priced, 2);
});

test('a proxy whose published target has no rates is never priced nor labelled', async () => {
  const proxies = new Map([['local/model', 'openai/gone']]);
  const result = await priceWith(rows, { provider: 'local', model: 'model', tokens }, proxies);
  assert.equal(result.priced, 0);
  assert.deepEqual(result.proxiesUsed, []);
});
// @relation(RF-SWT-FLOOR-086, scope=range_end)

// @relation(RF-SWT-FLOOR-087, scope=range_start, role=Test)
test('the catalog request is a body-less GET that forbids redirects and bounds its own wait', async () => {
  const seen = [];
  const pricing = new OpenRouterPricing(async (url, options) => {
    seen.push({ url, options });
    return Response.json({ data: rows });
  }, () => 0);
  await pricing.load();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://openrouter.ai/api/v1/models');
  assert.equal(seen[0].options.redirect, 'error');
  assert.equal(seen[0].options.body, undefined);
  assert.ok(seen[0].options.signal instanceof AbortSignal, 'the catalog call bounds its own wait');
  assert.equal(seen[0].options.signal.aborted, false);
});

test('every unusable catalog payload estimates nothing at all', async () => {
  const unusable = [
    ['a payload without a data array', { models: [] }],
    ['a data value that is not an array', { data: 'openai/example' }],
    ['an empty catalog', { data: [] }],
    ['rows that are not objects', { data: [null, 7, 'x'] }],
    ['rows without a usable identifier', { data: [{ id: 7, pricing: { prompt: 1, completion: 1 } }] }],
    ['rows without pricing', { data: [{ id: 'openai/x' }] }],
    ['rows without both required rates', { data: [{ id: 'openai/x', pricing: { prompt: 1 } }] }],
    ['rates that are not finite non-negative numbers', { data: [
      { id: 'openai/a', pricing: { prompt: 'abc', completion: 1 } },
      { id: 'openai/b', pricing: { prompt: -1, completion: 1 } },
      { id: 'openai/c', pricing: { prompt: ' ', completion: 1 } },
    ] }],
  ];
  for (const [label, payload] of unusable) {
    const estimate = await new OpenRouterPricing(async () => Response.json(payload), () => 0).load();
    const result = estimate([record], 1);
    assert.equal(result.value, null, label);
    assert.equal(result.priced, 0, label);
    assert.equal(result.fetchedAt, null, label);
    assert.equal(result.stale, false, label);
    assert.deepEqual(result.proxiesUsed, [], label);
  }
});

test('optional rates keep only their usable members and required rates may be numeric or numeric text', async () => {
  const usable = await priceWith([{ id: 'openai/example',
    pricing: { prompt: '0.01', completion: 0.02, input_cache_read: '', request: 'nope' } }],
  { provider: 'openai', model: 'example', tokens: { input: 100, output: 100, cacheRead: 0, cacheWrite: 0 } });
  assert.equal(usable.priced, 1, 'a blank or non-numeric optional rate is dropped, not rejected');
  assert.equal(usable.value, 100 * 0.01 + 100 * 0.02);

  // A rate of exactly zero is published data and is kept, including for cache reads.
  const free = await priceWith([{ id: 'openai/example',
    pricing: { prompt: 0, completion: 0, input_cache_read: 0, input_cache_write: 0 } }],
  { provider: 'openai', model: 'example', tokens: { input: 10, output: 10, cacheRead: 5, cacheWrite: 5 } });
  assert.equal(free.priced, 1, 'a published zero rate still prices the record');
  assert.equal(free.value, 0);
});

test('a canonical slug is inherited only from a single unambiguous regular model', async () => {
  const datedRow = [{ id: 'openai/example-20250101', canonical_slug: 'openai/example',
    pricing: { prompt: 1, completion: 2 } }];
  const inherited = await priceWith(datedRow, { provider: 'openrouter', model: 'openai/example', tokens: flat });
  assert.equal(inherited.priced, 1, 'the regular model is also published under its canonical slug');
  assert.equal(inherited.value, 10 + 20);

  const variants = [{ id: 'openai/example:batch', canonical_slug: 'openai/example',
    pricing: { prompt: 1, completion: 2 } }];
  assert.equal((await priceWith(variants, { provider: 'openrouter', model: 'openai/example', tokens: flat })).priced, 0,
    'a variant row never publishes its canonical slug');
  assert.equal((await priceWith(variants, { provider: 'openrouter', model: 'openai/example:batch', tokens: flat })).priced, 1);

  const clashing = [
    { id: 'openai/example-20250101', canonical_slug: 'openai/example', pricing: { prompt: 1, completion: 2 } },
    { id: 'openai/example-20250601', canonical_slug: 'openai/example', pricing: { prompt: 3, completion: 4 } },
  ];
  assert.equal((await priceWith(clashing, { provider: 'openrouter', model: 'openai/example', tokens: flat })).priced, 0,
    'two regular rows sharing one slug leave the slug unpriced');
  assert.equal((await priceWith(clashing, { provider: 'openrouter', model: 'openai/example-20250601', tokens: flat })).value, 70);
});
// @relation(RF-SWT-FLOOR-087, scope=range_end)

// @relation(RF-SWT-FLOOR-088, scope=range_start, role=Test)
test('a baseline file is honoured only when it is exactly a provider/model proxy map', async t => {
  const root = await mkdtemp(join(tmpdir(), 'floor-baseline-map-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'openrouter-baseline.json');
  const load = async text => {
    await writeFile(path, text);
    return [...(await loadOpenRouterProxies(root)).entries()];
  };
  assert.deepEqual(await load(JSON.stringify({ proxies: { 'local/model': 'openai/example' } })),
    [['local/model', 'openai/example']]);
  assert.deepEqual(await load('{}'), [], 'an empty map is a valid empty baseline');
  for (const [label, text] of [
    ['a non-object document', '[]'],
    ['a document with a sibling key', '{"proxies":{},"extra":1}'],
    ['a proxies value that is not an object', '{"proxies":[]}'],
    ['a source without a provider', '{"proxies":{"model":"openai/example"}}'],
    ['a target that is not a string', '{"proxies":{"local/model":7}}'],
    ['a target without a provider', '{"proxies":{"local/model":"example"}}'],
    ['an empty identifier part', '{"proxies":{"local/":"openai/example"}}'],
    ['a target with a space', '{"proxies":{"local/model":"openai/example model"}}'],
    ['unterminated JSON', '{"proxies":'],
  ]) assert.deepEqual(await load(text), [], label);
});
// @relation(RF-SWT-FLOOR-088, scope=range_end)
