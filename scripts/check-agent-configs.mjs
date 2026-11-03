#!/usr/bin/env node
// Validate current authoring files with the same YAML reader used at runtime.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { parseAgentYAML } from '../source/backend/agent-yaml.ts';
import { safeRead } from '../source/backend/storage.ts';

const schema = JSON.parse(await readFile(new URL('../schemas/config/v3/agent.schema.json', import.meta.url), 'utf8'));
const ajv = new Ajv2020({ strict: true }), validate = ajv.compile(schema);
if (process.argv.length < 3) throw new Error('Provide one or more agent definition directories');
for (const directory of process.argv.slice(2)) {
  let count = 0;
  for (const name of (await readdir(directory)).sort()) {
    if (/\.orig\.(json|yaml)$/.test(name)) continue;
    if (name.endsWith('.json') || name.endsWith('.yml')) throw new Error(`${join(directory, name)}: migrate to .yaml`);
    if (!name.endsWith('.yaml')) continue;
    const file = join(directory, name), value = parseAgentYAML(await safeRead(directory, name), file);
    if (!validate(value)) throw new Error(`${file}: ${ajv.errorsText(validate.errors)}`);
    assert.equal(value.id, basename(name, '.yaml'), `${file}: filename must match id`);
    count++;
  }
  assert(count > 0, `${directory}: no active agent YAML definitions`);
  console.log(`Validated ${count} agent YAML definitions in ${directory}`);
}
