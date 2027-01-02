import { cursorPattern, PiSessionError } from './pi-session-index.ts';
import { boundDocumentDetail, type DocumentLocator } from './session-documents.ts';
import type { TranscriptFilters } from './session-transcript.ts';

// @relation(RF-SW-FLOOR-DOC-003, RF-SW-FLOOR-144, scope=range_start, role=Implementation)
export function sessionDetailQuery(p: URLSearchParams) {
  const invalid = () => new PiSessionError(400, 'Invalid session page.');
  const offset = p.get('offset') ?? '0', tip = p.get('tip'), tier = p.get('tier') ?? '2', order = p.get('order') ?? 'asc';
  const errors = p.get('errors') ?? '1', usage = p.get('usage') ?? '0', after = p.get('after'), format = p.get('format');
  const documents = format === 'doc-v1';
  const selectors = ['line', 'card', 'piece', 'revision'];
  const allowed = ['offset', 'tip', 'tier', 'order', 'errors', 'usage', 'after', 'format', ...(documents ? selectors : [])];
  if ([...p.keys()].some(name => !allowed.includes(name) || p.getAll(name).length !== 1) ||
      !/^\d{1,9}$/.test(offset) || (after !== null && (p.has('offset') || !cursorPattern.test(after))) ||
      (tip !== null && !/^[1-9]\d{0,8}$/.test(tip)) || !/^[1-4]$/.test(tier) ||
      (order !== 'asc' && order !== 'desc') || !/^[01]$/.test(errors) || !/^[01]$/.test(usage) ||
      (format !== null && format !== 'text' && !documents)) throw invalid();
  let locator: DocumentLocator | undefined;
  if (selectors.some(name => p.has(name))) {
    const line = p.get('line') ?? '', card = p.get('card') ?? '', piece = p.get('piece') ?? '', revision = p.get('revision') ?? '';
    if (after !== null || !p.has('offset') || !/^[1-9]\d{0,8}$/.test(line) || !/^\d{1,9}$/.test(card) ||
        !/^\d{1,9}$/.test(piece) || !/^[a-f0-9]{64}$/.test(revision)) throw invalid();
    locator = { line: Number(line), card: Number(card), piece: Number(piece), revision, offset: Number(offset) };
  }
  const filters: TranscriptFilters = { tier: Number(tier) as TranscriptFilters['tier'], order,
    errors: errors === '1', ...(!p.has('errors') && { defaultErrors: true }), usage: usage === '1', plainText: format === 'text', documents };
  return { tip: tip === null ? null : Number(tip), offset: Number(offset), after: after ?? undefined, filters, locator };
}

export function sessionDetailResponse<T extends { entries: { body: object[] }[] }>(detail: T, filters: TranscriptFilters): T {
  if (!filters.documents) return detail;
  const bounded = boundDocumentDetail(detail);
  if (!bounded) throw new PiSessionError(503, 'Session page metadata exceeds the document response limit.');
  return bounded;
}
// @relation(RF-SW-FLOOR-DOC-003, RF-SW-FLOOR-144, scope=range_end)
