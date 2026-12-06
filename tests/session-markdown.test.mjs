import assert from 'node:assert/strict';
import { test } from 'node:test';
import MarkdownIt from 'markdown-it';
import { renderSessionMarkdown } from '../source/backend/session-markdown.ts';
import { boxTable } from '../source/backend/session-box-table.ts';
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

// The rule is registered exactly as the transcript renderer registers it.
const markdown = new MarkdownIt({ html: false, linkify: false });
markdown.block.ruler.before('paragraph', 'session_box_table', boxTable, { alt: ['paragraph', 'reference'] });
const render = source => markdown.render(source);

const square = ['┌', '┬', '┐', '├', '┼', '┤', '└', '┴', '┘', '─', '│'];
const rounded = ['╭', '┬', '╮', '├', '┼', '┤', '╰', '┴', '╯', '─', '│'];
const double = ['╔', '╦', '╗', '╠', '╬', '╣', '╚', '╩', '╝', '═', '║'];

// Build a frame from body groups, where each group is one logical row of terminal lines.
function frame (header, groups, glyphs = square) {
  const lines = groups.flat();
  const widths = header.map((cell, column) => Math.max(cell.length, ...lines.map(line => line[column].length)));
  const border = (left, middle, right) => left + widths.map(width => glyphs[9].repeat(width)).join(middle) + right;
  const row = cells => glyphs[10] + cells.map((cell, column) => cell.padEnd(widths[column])).join(glyphs[10]) + glyphs[10];
  const body = groups.map(group => group.map(row));
  const rows = body.length ? [body[0], ...body.slice(1).map(group => [[border(glyphs[3], glyphs[4], glyphs[5])], ...group])] : [];
  return [border(glyphs[0], glyphs[1], glyphs[2]), row(header), border(glyphs[3], glyphs[4], glyphs[5]),
    ...rows.flat(), border(glyphs[6], glyphs[7], glyphs[8])].join('\n');
}

// @relation(RF-SWT-FLOOR-077, scope=range_start, role=Test)
test('a complete terminal frame becomes one table and malformed geometry stays literal text', () => {
  const html = render(`Before:\n${boxTableFixture}\nAfter.`);
  assert.equal((html.match(/<table\b/g) ?? []).length, 1);
  assert.match(html, /<p>Before:<\/p>\s*<table class="transcript-box-table">/);
  assert.match(html, /<thead>\s*<tr>\s*<th scope="col">Record<\/th>\s*<th scope="col">Status<\/th>\s*<\/tr>\s*<\/thead>/);
  assert.match(html, /<tbody>\s*<tr>\s*<td>Alpha<\/td>\s*<td>Ready\n&lt;b&gt;literal&lt;\/b&gt;<\/td>\s*<\/tr>\s*<tr>\s*<td>Beta<\/td>\s*<td>Pending<\/td>\s*<\/tr>\s*<\/tbody>/);
  assert.match(html, /<\/table>\s*<p>After\.<\/p>/);

  // Every supported frame family, any number of columns, and a wide header all parse.
  for (const [glyphs, header, groups] of [
    [square, ['Record', 'Status'], [[['Alpha', 'Ready']]]],
    [rounded, ['One', 'Two', 'Three'], [[['a', 'b', 'c']], [['d', 'e', 'f']]]],
    [double, ['A longer header', 'B'], [[['value', 'x'], ['wrapped', 'y']]]],
  ]) {
    const source = frame(header, groups, glyphs);
    const rendered = render(source);
    assert.match(rendered, /<table class="transcript-box-table">/, glyphs[0]);
    assert.equal((rendered.match(/<tr>/g) ?? []).length, groups.length + 1, glyphs[0]);
    assert.equal((rendered.match(/<th scope="col">/g) ?? []).length, header.length, glyphs[0]);
    assert.doesNotMatch(rendered, /<pre>|┌|╭|╔|\╱/, glyphs[0]);
  }

  const staysLiteral = (label, source) => {
    const rendered = render(`${source}\n\n**Still prose**`);
    assert.doesNotMatch(rendered, /<table\b/, label);
    assert.match(rendered, /<strong>Still prose<\/strong>/, label);
  };
  staysLiteral('three lines only', '┌───┬───┐\n│ A │ B │\n├───┼───┤');
  staysLiteral('one column', frame(['Only'], [[['Body']], [['Rows']]]));
  staysLiteral('decorated top border', '┌───┬──x──┐\n│ A │ B   │\n├───┼─────┤\n│ 1 │ 2   │\n└───┴─────┘');
  staysLiteral('top border without a closing corner', '┌───┬───\n│ A │ B │\n├───┼───┤\n│ 1 │ 2 │\n└───┴───┘');
  staysLiteral('lower border of another width', boxTableFixture.replace('└────────┴', '└───────┴'));
  staysLiteral('lower border of another family', boxTableFixture.replace('└────────┴─────────────────┘', '╚════════╝═════════════════╝'));
  staysLiteral('missing lower border', boxTableFixture.slice(0, boxTableFixture.lastIndexOf('\n')));
  staysLiteral('header with no body row', frame(['Record', 'Status'], []));
  staysLiteral('row with too few dividers', boxTableFixture.replace('│ Alpha  │ Ready           │', '│ Alpha  Ready         │'));
  staysLiteral('row without side bars', boxTableFixture.replace('│ Beta   │ Pending         │', 'Beta    │ Pending        │'));
  staysLiteral('body indented as code', boxTableFixture.replace('│ Beta   │', '    │ Beta'));
  staysLiteral('whole frame indented as code', boxTableFixture.replace(/^/gm, '    '));
  staysLiteral('whole frame fenced', '```text\n' + boxTableFixture + '\n```');
});
// @relation(RF-SWT-FLOOR-077, scope=range_end)

// @relation(RF-SWT-FLOOR-077, scope=range_start, role=Test)
test('frame cells stay literal text with the first row scoped as column headers', () => {
  const source = frame(['Note', 'Value'], [
    [['**bold** and _em_', '[link](https://example.org)']],
    [['<img src=x onerror=alert(1)>', '<script>alert(2)</script>']],
  ]);
  const table = /<table class="transcript-box-table">([\s\S]*?)<\/table>/.exec(render(source))?.[1];
  assert.ok(table, 'a frame carrying hostile text still renders as a table');
  assert.match(table, /<td>\*\*bold\*\* and _em_<\/td>/);
  assert.match(table, /<td>\[link]\(https:\/\/example\.org\)<\/td>/);
  assert.match(table, /<td>&lt;img src=x onerror=alert\(1\)&gt;<\/td>/);
  assert.match(table, /<td>&lt;script&gt;alert\(2\)&lt;\/script&gt;<\/td>/);
  assert.doesNotMatch(table, /<strong>|<em>|<a href|<img|<script/);
  // The header row is the only row of column headers and it carries no body cells.
  const header = /<thead>([\s\S]*?)<\/thead>/.exec(table)[1];
  assert.equal((header.match(/<th scope="col">/g) ?? []).length, 2);
  assert.doesNotMatch(header, /<td>/);
  assert.equal((/<tbody>([\s\S]*?)<\/tbody>/.exec(table)[1].match(/<td>/g) ?? []).length, 4);

  // Multiple terminal lines between two borders are one row, joined and trimmed inside the cell.
  assert.match(render(boxTableFixture), /<td>Ready\n&lt;b&gt;literal&lt;\/b&gt;<\/td>/);
  assert.doesNotMatch(render(boxTableFixture), /<td>Ready<\/td>\s*<td>/);
});
// @relation(RF-SWT-FLOOR-077, scope=range_end)
