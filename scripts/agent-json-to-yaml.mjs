#!/usr/bin/env node
// Writes a migrated definition to stdout; never overwrites the source file.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Document, isPair, isScalar, Scalar, visit } from 'yaml';
import { parseAgentYAML } from '../source/backend/agent-yaml.ts';

if (process.argv.length !== 3) throw new Error('Usage: node scripts/agent-json-to-yaml.mjs <agent.json>');
const file = process.argv[2], value = JSON.parse(await readFile(file, 'utf8'));
if (value.schemaVersion !== 3) throw new Error('Only v3 agent definitions can be migrated by this utility');
const document = new Document(value);
visit(document, (_key, node) => {
  if (isPair(node) && isScalar(node.key) && ['instructions', 'text'].includes(node.key.value) &&
      isScalar(node.value) && typeof node.value.value === 'string' && node.value.value.length) {
    // Quote significant trailing spaces so editors/whitespace cleanup cannot
    // silently remove guidance content. Ordinary text uses literal blocks.
    node.value.type = /[ \t]+(?:\r?\n|$)/.test(node.value.value) ? Scalar.QUOTE_DOUBLE : Scalar.BLOCK_LITERAL;
  }
});
// Remove emitter indentation on empty lines. Significant whitespace-only lines
// are already double-quoted above; the round-trip assertion guards exactness.
const text = document.toString({ lineWidth: 0, blockQuote: 'literal', doubleQuotedAsJSON: true })
  .replace(/^[ \t]+$/gm, '');
assert.deepEqual(parseAgentYAML(text, file), value, 'Migration must preserve every decoded value exactly');
process.stdout.write(text);
