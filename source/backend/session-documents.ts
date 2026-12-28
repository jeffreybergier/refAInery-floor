import { createHash } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import { readBoxTable } from './session-box-table.ts';

const profile = 'rf-md-1';
const documentLimit = 2 * 1024 * 1024;
const pageLimit = 64 * 1024;
export const documentResponseLimit = 1024 * 1024;
const oversized = { profile, state: 'oversized' } as const;
type Descriptor = { profile: typeof profile; state: 'ready'; revision: string; bytes: number; assets: [] };
export type DocumentValue = typeof oversized | (Descriptor & { offset?: number; nextOffset?: number | null; markdown?: string });
export type DocumentPiece = { format: 'document'; document: DocumentValue } | { format: 'image'; alt: '[Image]' };
export type DocumentLocator = { line: number; card: number; piece: number; revision: string; offset: number };

const normalize = (text: string) => text.replace(/\r\n?/g, '\n').replace(/[\0\uD800-\uDFFF]/gu, '\uFFFD');

// @relation(RF-SW-FLOOR-DOC-004, scope=range_start, role=Implementation)
const prose = new MarkdownIt({ html: false, linkify: false, maxNesting: 64 });
type Replacement = { start: number; end: number; lines: string[] };
// Entities protect terminal cell punctuation, including pipes, HTML and URL
// delimiters, without interpreting any of it as inline Markdown.
const cell = (text: string) => text.replace(/[\n\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/g, c => `&#${c.charCodeAt(0)};`);
const row = (values: string[]) => `| ${values.map(cell).join(' | ')} |`;
prose.block.ruler.before('paragraph', 'document_box_table', (state, start, end, silent) => {
  const frame = readBoxTable(state, start, end, true);
  if (!frame || silent) return !!frame;
  const { replacements, lines } = state.env as { replacements: Replacement[]; lines: string[] };
  // Markdown-it adjusts bMarks and tShift inside containers. Preserve the
  // exact original quote/list prefix of each emitted logical row.
  const prefix = (line: number) => lines[line].slice(0,
    lines[line].length - (state.eMarks[line] - state.bMarks[line] - state.tShift[line]));
  const first = prefix(start), continuation = prefix(start + 1);
  const replacement = [first + row(frame.rows[0]),
    prefix(frame.headerDivider) + `| ${frame.rows[0].map(() => '---').join(' | ')} |`,
    ...frame.rows.slice(1).map((values, i) => prefix(frame.rowLines[i + 1]) + row(values))];
  // A GFM table cannot interrupt a paragraph and may swallow a following
  // non-pipe line. Add a blank separator only at the replaced block edges.
  if (first === continuation && start > 0 && lines[start - 1].startsWith(first) && lines[start - 1].slice(first.length).trim()) {
    replacement.unshift(first.trimEnd());
  }
  if (lines[frame.end]?.trim()) replacement.push(continuation.trimEnd());
  replacements.push({ start, end: frame.end, lines: replacement });
  state.line = frame.end;
  return true;
}, { alt: ['paragraph', 'reference'] });

function authored(text: string): string {
  if (!/[┌╭╔]/u.test(text)) return text;
  const lines = text.split('\n'), replacements: Replacement[] = [];
  // Only the block parser runs: no HTML round trip or rewriting inline prose.
  prose.block.parse(text, prose, { replacements, lines }, []);
  if (!replacements.length) return text;
  const parts: string[] = [];
  let next = 0;
  for (const { start, end, lines: replacement } of replacements) {
    parts.push(lines.slice(next, start).join('\n') + (next < start ? '\n' : ''), replacement.join('\n') + (end < lines.length ? '\n' : ''));
    next = end;
  }
  parts.push(lines.slice(next).join('\n'));
  return parts.join('');
}
// @relation(RF-SW-FLOOR-DOC-004, scope=range_end)

// @relation(RF-SW-FLOOR-DOC-001, RF-SW-FLOOR-DOC-002, RF-SW-FLOOR-DOC-005, RF-SW-DOC-002, scope=range_start, role=Implementation)
export function prepareDocument(source: string, isAuthored: boolean) {
  const text = normalize(source);
  // Literal fences only grow the original. For authored frames check the
  // actual serialized size after conversion (a frame can shrink or grow).
  if (!isAuthored && Buffer.byteLength(text) > documentLimit) return { descriptor: oversized };
  let markdown: string;
  if (isAuthored) markdown = authored(text);
  else {
    let length = 3;
    for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
    const fence = '`'.repeat(length);
    markdown = `${fence}\n${text}\n${fence}`;
  }
  const bytes = Buffer.from(markdown);
  if (bytes.length > documentLimit) return { descriptor: oversized };
  // FLOOR never declares an illustration or issues an action/resource token
  // from authored Markdown. Its images are descriptive in the reader profile.
  const assets: [] = [];
  const revision = createHash('sha256').update(JSON.stringify([profile, markdown, assets])).digest('hex');
  const descriptor: Descriptor = { profile, state: 'ready', revision, bytes: bytes.length, assets };
  return { descriptor, bytes };
}
// @relation(RF-SW-FLOOR-DOC-001, RF-SW-FLOOR-DOC-002, RF-SW-FLOOR-DOC-005, RF-SW-DOC-002, scope=range_end)

type Prepared = ReturnType<typeof prepareDocument>;
const withinScalar = (byte: number) => (byte & 0xc0) === 0x80;

// @relation(RF-SW-FLOOR-DOC-003, RF-SW-DOC-007, scope=range_start, role=Implementation)
export function documentPage({ descriptor, bytes }: Prepared, offset: number): DocumentValue | undefined {
  if (!bytes) return descriptor;
  if (offset > bytes.length || (offset === bytes.length && offset !== 0) || withinScalar(bytes[offset])) return;
  let end = Math.min(offset + pageLimit, bytes.length);
  while (withinScalar(bytes[end])) end--;
  return { ...descriptor, offset, nextOffset: end < bytes.length ? end : null, markdown: bytes.toString('utf8', offset, end) };
}

/** Fit the complete producer response, including unchanged metadata and JSON
 * escaping. In an inline batch only the Markdown page fields are optional. */
export function boundDocumentDetail<T extends { entries: { body: object[] }[] }>(detail: T): T | undefined {
  let size = Buffer.byteLength(JSON.stringify(detail));
  if (size <= documentResponseLimit) return detail;
  for (let i = detail.entries.length - 1; i >= 0; i--) {
    const { body } = detail.entries[i];
    for (let j = body.length - 1; j >= 0; j--) {
      const value = body[j] as DocumentPiece;
      if (value.format !== 'document' || value.document.state !== 'ready' || value.document.markdown === undefined) continue;
      const { markdown, offset, nextOffset, ...descriptor } = value.document;
      size -= Buffer.byteLength(JSON.stringify({ markdown, offset, nextOffset })) - 1;
      value.document = descriptor;
      if (size <= documentResponseLimit) return detail;
    }
  }
}
// @relation(RF-SW-FLOOR-DOC-003, RF-SW-DOC-007, scope=range_end)
