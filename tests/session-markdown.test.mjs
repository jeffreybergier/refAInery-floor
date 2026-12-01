import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderSessionMarkdown } from '../source/backend/session-markdown.ts';
import { boxTableFixture } from './helpers/pi-sessions.mjs';

const pipeTable = '| Real | Markdown |\n| --- | ---: |\n| *A* | 2 |';

test('renders pasted terminal tables alongside Markdown tables and preserves wrapped cells as literal text', () => {
  const html = renderSessionMarkdown(`Before:\n${boxTableFixture}\nAfter.\n\n${pipeTable}`);
  assert.equal((html.match(/<table\b/g) ?? []).length, 2);
  assert.match(html, /<p>Before:<\/p>\s*<table class="transcript-box-table">/);
  assert.match(html, /<th scope="col">Record<\/th>\s*<th scope="col">Status<\/th>/);
  assert.match(html, /<td>Alpha<\/td>\s*<td>Ready\n&lt;b&gt;literal&lt;\/b&gt;<\/td>/);
  assert.match(html, /<td>Beta<\/td>\s*<td>Pending<\/td>/);
  assert.match(html, /<\/table>\s*<p>After\.<\/p>/);
  assert.match(html, /<td><em>A<\/em><\/td>\s*<td class="transcript-align-right">2<\/td>/);
  assert.doesNotMatch(html, /<b>literal<\/b>/);
});

test('recognizes rounded and double-line terminal frames', () => {
  const convert = (from, to) => [...from].reduce((box, char, i) => box.replaceAll(char, to[i]), boxTableFixture);
  for (const input of [convert('┌┐└┘', '╭╮╰╯'), convert('┌┬┐├┼┤└┴┘─│', '╔╦╗╠╬╣╚╩╝═║')]) {
    assert.match(renderSessionMarkdown(input), /<table class="transcript-box-table">/);
  }
});

test('leaves malformed frames and tables in fenced or indented code untouched', () => {
  const mismatch = boxTableFixture.replace('└────────┴', '└───────┴');
  const partial = boxTableFixture.slice(0, boxTableFixture.lastIndexOf('\n'));
  const literal = (html) => assert.doesNotMatch(html, /<table\b/);
  for (const input of [mismatch, partial]) {
    const html = renderSessionMarkdown(`${input}\n\n**Still prose**`);
    literal(html);
    assert.match(html, /┌─/);
    assert.match(html, /<strong>Still prose<\/strong>/);
  }
  for (const input of ['```text\n' + boxTableFixture + '\n```', boxTableFixture.replace(/^/gm, '    ')]) {
    const html = renderSessionMarkdown(input);
    literal(html);
    assert.match(html, /<pre><code\b/);
    assert.match(html, /├──/);
  }
});
