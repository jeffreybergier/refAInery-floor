import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PiCatalogCache, shapePiCatalog } from '../source/backend/pi-catalog.ts';

const tool = (name, extra = {}) => ({
  name, description: `Use ${name}.`, parameters: { type: 'object', properties: { path: { type: 'string' } } },
  promptGuidelines: ['Be careful.'], sourceInfo: { path: `/secret/${name}`, source: 'Builtin', scope: 'User', origin: 'Top-Level' },
  ...extra,
});

test('the catalog probe report is shaped, labelled and never leaks Pi resource paths', () => {
  const catalog = shapePiCatalog({
    tools: [tool('bash'), tool('get_goal'), tool('read', { description: 'x'.repeat(9000) }),
      tool('read'), tool('huge', { parameters: { type: 'object', properties: { a: { type: 'string', default: 'y'.repeat(20_000) } } } })],
    commands: [
      { name: 'skill:pim', description: 'Mail  and   contacts', source: 'skill',
        sourceInfo: { path: '/secret/skills/pim/SKILL.md', source: 'auto', scope: 'user', origin: 'top-level' } },
      { name: 'fix-tests', description: 'Not a skill', source: 'prompt', sourceInfo: {} },
      { name: 'skill:../../etc/passwd', source: 'skill', sourceInfo: {} },
      { name: 'skill:pim', source: 'skill', sourceInfo: {} },
    ],
  }, '1.7.0');

  // Workflow tools sort first so the coordinator's own lifecycle tools stay on top.
  assert.deepEqual(catalog.tools.map(entry => entry.name), ['get_goal', 'bash', 'huge', 'read']);
  assert.equal(catalog.tools[0].workflow, true);
  assert.equal(catalog.tools[0].source, 'builtin');
  assert.equal(catalog.tools[1].origin, 'top-level');
  assert.deepEqual(catalog.tools[1].guidelines, ['Be careful.']);
  assert.equal(catalog.tools.find(entry => entry.name === 'read').description.length, 4096);
  // Oversized schemas are dropped rather than truncated into nonsense.
  assert.equal(catalog.tools.find(entry => entry.name === 'huge').parameters, null);
  assert.deepEqual(catalog.skills, [{ name: 'pim', description: 'Mail and contacts', invocation: '/skill:pim',
    source: 'auto', scope: 'user', origin: 'top-level' }]);
  assert.equal(JSON.stringify(catalog).includes('/secret'), false);
  assert.equal(catalog.piVersion, '1.7.0');
});

test('a malformed or empty Pi report yields an empty catalog instead of a crash', () => {
  for (const raw of [{}, { tools: null, commands: 'no' }, { tools: [{}, { name: 7 }], commands: [null, { source: 'skill' }] }]) {
    const catalog = shapePiCatalog(raw, '1.7.0');
    assert.deepEqual(catalog.tools, []);
    assert.deepEqual(catalog.skills, []);
  }
});

test('the catalog cache probes once per window, shares one probe, and keeps the last good report', async () => {
  let opens = 0, sequence = 0;
  const report = tools => ({ piVersion: '1.7.0', probedAt: Date.now(), tools: [{ name: tools, description: '', parameters: null,
    guidelines: [], source: 'builtin', scope: 'temporary', origin: 'top-level', workflow: false }], skills: [] });
  const cache = new PiCatalogCache(async () => {
    opens += 1;
    await new Promise(resolve => setTimeout(resolve, 5));
    if (sequence === 1) throw new Error('Pi is busy');
    return report(`tool-${sequence}`);
  }, 60_000);

  sequence = 0;
  assert.equal((await cache.read()).tools[0].name, 'tool-0');
  assert.equal((await cache.read()).tools[0].name, 'tool-0');
  assert.equal(opens, 1, 'the fresh catalog is reused without another probe');

  sequence = 1;
  assert.equal((await cache.read(true)).tools[0].name, 'tool-0', 'a failed probe serves the last good catalog');
  assert.equal(opens, 2);

  sequence = 2;
  const [first, second] = await Promise.all([cache.read(true), cache.read(true)]);
  assert.equal(first.tools[0].name, 'tool-2');
  assert.equal(second.tools[0].name, 'tool-2');
  assert.equal(opens, 3, 'concurrent readers share one probe');

  sequence = 3;
  assert.equal((await cache.read()).tools[0].name, 'tool-2');
  assert.equal(opens, 3, 'the probe that replaced a failed one is cached');
});
