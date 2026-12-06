import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionExcerpt } from '../source/backend/session-preview.ts';

// @relation(RF-SWT-FLOOR-094, scope=line, role=Test)
test('preview excerpts flatten saved Markdown to single-line plain text', () => {
  const markdown = [
    '## Answer notes',
    '',
    '> Quoted **decision** about the `index` and ~~dropped~~ plan.',
    '',
    '- first bullet',
    '* second bullet',
    '+ third bullet',
    '1. ordered step',
    '',
    '```typescript',
    'const kept = "fence contents stay";',
    '```',
    '',
    'Read [the report](https://example.org/report) and ![chart](https://example.org/chart.png),',
    '__then__ the trailing    sentence\nwith   newlines.',
  ].join('\n');
  const excerpt = sessionExcerpt(markdown, 1000);
  assert.equal(excerpt,
    'Answer notes Quoted decision about the index and dropped plan. first bullet second bullet third bullet ' +
    'ordered step const kept = "fence contents stay"; Read the report and chart, then the trailing sentence ' +
    'with newlines.');
  assert.doesNotMatch(excerpt, /#{1,6}\s|```|https?:\/\/|\[[^\]]*\]\(|^[-*+]|\n/);
  assert.ok(!excerpt.startsWith(' '));
  // Single markers are not emphasis and text that survives must stay verbatim.
  assert.match(sessionExcerpt('A *single* star and 100% _uptime_', 100), /^A \*single\* star and 100% _uptime_$/);
  assert.equal(sessionExcerpt('   \n\t  ', 100), '');
});

// @relation(RF-SWT-FLOOR-094, scope=line, role=Test)
test('preview excerpts clip to the requested bound without splitting a surrogate pair', () => {
  const text = 'x'.repeat(500);
  assert.equal(sessionExcerpt(text, 500), text);
  assert.equal(sessionExcerpt('a'.repeat(501), 500).length, 500);
  assert.equal(sessionExcerpt('a'.repeat(501), 500).at(-1), '…');
  assert.equal(sessionExcerpt('a'.repeat(501), 500).at(-2), 'a');
  // One character over the bound still fits inside it after the ellipsis is added.
  assert.equal(sessionExcerpt('ab c'.repeat(3), 7), 'ab cab…');
  // Trailing whitespace before the ellipsis is dropped rather than padded.
  assert.equal(sessionExcerpt('short text  ' + 'y'.repeat(20), 12), 'short text…');
  const astral = 'x'.repeat(11) + '😀tail';
  const clipped = sessionExcerpt(astral, 13);
  assert.ok(!(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(clipped)), clipped);
  assert.equal(clipped, `${'x'.repeat(11)}…`);
  // A pair that ends up entirely below the bound is kept whole.
  assert.equal(sessionExcerpt('x'.repeat(10) + '😀' + 'y'.repeat(10), 13), `${'x'.repeat(10)}😀…`);
});
