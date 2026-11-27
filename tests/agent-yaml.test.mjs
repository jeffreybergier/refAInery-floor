import test from 'node:test';
import { writeGuidance } from './helpers/guidance.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { stringify } from 'yaml';
import { parseAgentYAML } from '../source/backend/agent-yaml.ts';
import { loadAgentConfiguration, AgentConfigurationError } from '../source/backend/agent-config.ts';

const parse = text => parseAgentYAML(text, 'example.yaml');

test('agent YAML preserves literal text, scalar types, Unicode and chomping', () => {
  const value = parse(`schemaVersion: 3
id: yes
name: "false"
allowedSkills: []
instructions: |-
  First line with "quotes", #, :, and {{ SUPER }}.

    Indented line: café 😀
prompts:
  firstPrompt:
    text: |
      One trailing newline.
  firstReply:
    text: |+
      Two trailing newlines.

`);
  assert.equal(value.schemaVersion, 3);
  assert.equal(value.id, 'yes'); assert.equal(value.name, 'false');
  assert.equal(value.instructions, 'First line with "quotes", #, :, and {{ SUPER }}.\n\n  Indented line: café 😀');
  assert.equal(value.prompts.firstPrompt.text, 'One trailing newline.\n');
  assert.equal(value.prompts.firstReply.text, 'Two trailing newlines.\n\n');
  assert.deepEqual(parse('instructions: ""\nallowedSkills: []'), { instructions: '', allowedSkills: [] });
  assert.equal(parse('instructions: |-\n  !!js/function *alias &anchor << __proto__').instructions,
    '!!js/function *alias &anchor << __proto__', 'literal guidance is not YAML syntax');
});

const invalid = {
  'executable tag': 'instructions: !!js/function "function() { return process.exit(); }"',
  'unknown tag': 'instructions: !include /etc/passwd',
  'standard explicit tag': 'instructions: !!str hello',
  'timestamp tag': 'instructions: !!timestamp 2026-11-03',
  'custom tag directive': '%TAG !x! tag:example.com,2026:\n---\ninstructions: !x!code nope',
  'YAML 1.1 directive': '%YAML 1.1\n---\nid: yes',
  'YAML 1.2 directive': '%YAML 1.2\n---\nid: worker',
  'duplicate key': 'id: worker\nid: attacker',
  'nested duplicate key': 'prompts:\n  firstReply:\n    text: one\n    text: two',
  'alias': 'instructions: *missing',
  'anchor': 'instructions: &a text',
  'cyclic alias': 'instructions: &a [*a]',
  'alias expansion': 'a: &a [x,x,x]\nb: &b [*a,*a,*a]\nc: [*b,*b,*b]',
  'merge key': 'prompts:\n  <<: {firstReply: {text: replaced}}',
  'prototype key': '__proto__: {polluted: true}',
  'constructor key': 'prompts: {constructor: {prototype: {polluted: true}}}',
  'prototype subkey': 'prompts: {prototype: {polluted: true}}',
  'complex key': '? [a, b]\n: text',
  'numeric key': '1: text',
  'non-finite number': 'schemaVersion: .inf',
  'NaN': 'schemaVersion: .nan',
  'overflowing number': 'schemaVersion: 1e999',
  'multiple documents': 'id: worker\n---\nid: attacker',
  'bad indentation': 'prompts:\n\tfirstReply: text',
  'unterminated flow': 'prompts: [',
  'sequence root': '- worker',
  'scalar root': 'worker',
  'empty document': '# empty',
  'excessive nesting': 'prompts: ' + '['.repeat(100) + '0' + ']'.repeat(100),
  'deep parser nesting regression': 'prompts: ' + '['.repeat(5000) + '0' + ']'.repeat(5000),
};
for (const [name, text] of Object.entries(invalid)) {
  test(`agent YAML rejects ${name} with a filename-bearing error`, () => {
    assert.throws(() => parse(text), error => {
      assert.equal(error.constructor, Error);
      assert.match(error.message, /^example\.yaml: invalid agent YAML:/);
      return true;
    });
    assert.equal(Object.prototype.polluted, undefined);
    assert.deepEqual(parse('id: worker'), { id: 'worker' }, 'the parser remains usable after rejection');
  });
}

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-agent-yaml-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'agents'));
  await writeGuidance(root);
  await writeFile(join(root, 'agents.json'), JSON.stringify({ schemaVersion: 3, rootAgent: 'worker', agents: ['worker'] }));
  return root;
}

test('YAML definitions retain schema validation, inheritance and exact source provenance', async t => {
  const root = await directory(t), file = join(root, 'agents/worker.yaml');
  const value = { schemaVersion: 3, id: 'worker', name: 'Worker', extends: 'builtin:agent', availableTools: ['get_goal', 'update_goal'],
    instructions: 'First line\n\n  Exact indentation.\n', prompts: { firstReply: { text: '', tools: [] } } };
  const text = stringify(value); await writeFile(file, text);
  const configuration = await loadAgentConfiguration(root), agent = configuration.agents[0];
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const installed = JSON.parse(await readFile(new URL('../package.json',
    import.meta.resolve('@earendil-works/pi-coding-agent')), 'utf8'));
  assert.equal(configuration.sdkVersion, manifest.dependencies['@earendil-works/pi-coding-agent']);
  assert.equal(configuration.sdkVersion, manifest.dependencies['@earendil-works/pi-ai']);
  assert.equal(configuration.sdkVersion, installed.version);
  assert.equal(agent.instructions, value.instructions);
  assert.deepEqual(agent.prompts.firstReply, { text: '', tools: [] });
  assert.deepEqual(agent.availableTools, ['get_goal', 'update_goal']);
  assert.deepEqual(agent.sources.map(source => source.reference), ['builtin:agent', 'config:worker']);
  assert.equal(agent.sources.at(-1).sha256, createHash('sha256').update(text).digest('hex'));
  for (const patch of [{ id: 'different' }, { schemaVersion: '3' }, { name: false },
    { availableTools: 'read' }, { unexpected: true }, { prompts: { firstReply: 'not an object' } }]) {
    await writeFile(file, stringify({ ...value, ...patch }));
    await assert.rejects(loadAgentConfiguration(root), AgentConfigurationError);
  }
  for (const text of Object.values(invalid)) {
    await writeFile(file, text);
    await assert.rejects(loadAgentConfiguration(root), /worker\.yaml: invalid agent YAML/);
  }
  await rm(file);
  await writeFile(join(root, 'agents/worker.json'), JSON.stringify(value));
  await assert.rejects(loadAgentConfiguration(root), /worker\.yaml/, 'v3 never silently falls back to old JSON');
});

test('JSON migration utility preserves every decoded value and never rewrites its input', async t => {
  const root = await directory(t), file = join(root, 'worker.json');
  const convert = () => spawnSync(process.execPath, ['scripts/agent-json-to-yaml.mjs', file], { encoding: 'utf8' });
  for (const instructions of ['', 'No final newline', '\nLeading newline\n', '  Leading spaces\n  Trailing spaces  \n\n',
    'Quotes: "hi"; slash \\; café 😀; {{ SUPER }}\nnext', 'Carriage\r\nreturn\tand tab']) {
    const value = { schemaVersion: 3, id: 'worker', extends: 'builtin:agent', instructions,
      allowedAgents: [], prompts: { firstReply: { text: instructions, tools: [] } } };
    const original = JSON.stringify(value, null, 2); await writeFile(file, original);
    const result = convert(); assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(parse(result.stdout), value);
    assert.doesNotMatch(result.stdout, /[ \t]+$/m, 'significant trailing spaces are safely quoted');
    assert.equal(await readFile(file, 'utf8'), original);
  }
  await writeFile(file, '{');
  const bad = convert(); assert.notEqual(bad.status, 0); assert.equal(bad.stdout, '');
});
