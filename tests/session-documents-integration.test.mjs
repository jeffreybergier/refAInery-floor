import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, appendFile, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { entry, header, jsonl, message, piSessionsFixture } from './helpers/pi-sessions.mjs';

const transfer = JSON.parse(await readFile(new URL('../../refAInery-spec/fixtures/document-read/transfer.json', import.meta.url)));
const [split, exact, over] = transfer.recipes;
const payload = split.prefix + split.repeatAscii.unit.repeat(split.repeatAscii.count) + split.separator + split.tail.repeat(split.repeatTail);
const saved = [header('managed'), message('user', 'root', null, '# Real prompt'),
  entry('message', 'mixed', 'root', { message: { role: 'assistant', content: [
    { type: 'text', text: 'Same opening.' }, { type: 'thinking', thinking: 'tier-4-only' },
    { type: 'toolCall', name: 'fake', arguments: { private: 'tier-3-only' } },
    { type: 'text', text: 'Same opening.' }, { type: 'image', mimeType: 'image/png', data: 'not-on-wire' },
    { type: 'text', text: payload },
  ], usage: { input: 5 }, diagnostics: [{ type: 'provider', error: { message: 'error-only' } }] } }),
  message('assistant', 'alt', 'root', 'Private alternative branch.'),
  message('user', 'cap', 'mixed', exact.repeatAscii.unit.repeat(exact.repeatAscii.count)),
  message('assistant', 'capplus', 'cap', over.repeatAscii.unit.repeat(over.repeatAscii.count)),
  ...Array.from({ length: 54 }, (_, i) => message('user', `row-${i}`, i ? `row-${i - 1}` : 'capplus',
    i < 22 ? '"'.repeat(transfer.pageLimit) : `row ${i}`))];

// @relation(RF-SW-TEST-FLOOR-DOC-003, RF-SW-TEST-FLOOR-DOC-005, scope=range_start, role=Test)
test('standalone and module detail serve bounded, scoped document pages without mutating read state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'floor-documents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await piSessionsFixture(root);
  const before = jsonl(...saved);
  await writeFile(f.managed, before);
  Object.assign(process.env, { PI_CODING_AGENT_SESSION_DIR: f.sessions, REFAINERY_CACHE_DIR: f.cache,
    REFAINERY_CONFIG_DIR: join(root, 'config'), REFAINERY_STATE_DIR: f.state, PI_OFFLINE: '1' });
  const { createAppServer } = await import('../source/server.ts');
  const { openNocSessions } = await import('../source/backend/noc-sessions.ts');
  const { SessionReadState } = await import('../source/backend/session-read-state.ts');
  const reads = new SessionReadState();
  const module = await openNocSessions({ enabled: () => true, workflow: () => undefined,
    followupPi: () => undefined, sessionReads: () => reads, sessionContext: () => ({ requests: [], workflows: new Map() }) },
  () => assert.fail('document reads must not emit invalidations'));
  t.after(() => module.close());
  const server = createAppServer(undefined, undefined, join(root, 'http-cache'), f.sessions);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/pi-sessions`;
  const { sessions } = await (await fetch(base)).json();
  const key = sessions.find(session => session.sessionId === 'managed').key;
  const http = async (q, options, owner = key) => {
    const response = await fetch(`${base}/${owner}?${typeof q === 'string' ? q : new URLSearchParams(q)}`, options);
    const raw = await response.text();
    assert.ok(Buffer.byteLength(raw) <= transfer.maxResponseJsonBytes || !String(typeof q === 'string' ? q : q.format).includes('doc-v1'));
    return { status: response.status, value: JSON.parse(raw) };
  };
  const rpc = async (q, owner = key) => {
    try { return { status: 200, value: await module.operate({ op: 'detail', key: owner, query: new URLSearchParams(q).toString() }) }; }
    catch (error) { return { status: error.status }; }
  };
  const query = { format: 'doc-v1', tier: 4, order: 'desc' };
  const { value: first, status } = await http(query);
  assert.equal(status, 200);
  assert.ok(first.nextOffset > 0);
  const { value: second } = await http({ ...query, offset: first.nextOffset });
  const { value: legacy } = await http({ tier: 4, order: 'desc', format: 'text' });
  const { value: html } = await http({ tier: 4, order: 'desc', offset: first.nextOffset });
  assert.equal(html.entries.find(card => card.line === 2).body[0].format, 'html');
  const metadata = rows => rows.map(({ body, ...card }) => card);
  assert.equal(first.nextOffset, legacy.nextOffset);
  assert.deepEqual(metadata(first.entries), metadata(legacy.entries));
  assert.deepEqual([...new Set([...first.entries, ...second.entries].map(card => card.line))],
    [...Array.from({ length: 56 }, (_, i) => 60 - i), 3, 2]);
  assert.ok(first.entries.flatMap(card => card.body).some(({ document }) => document?.state === 'ready' && document.offset === undefined));
  assert.notEqual(first.cursor, legacy.cursor);
  assert.equal((await http({ ...query, after: legacy.cursor })).value.reset, true);
  const rpcFirst = await rpc(query);
  assert.equal(rpcFirst.status, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(rpcFirst.value)) <= transfer.maxResponseJsonBytes);
  assert.deepEqual(metadata(rpcFirst.value.entries), metadata(first.entries));
  assert.equal(rpcFirst.value.nextOffset, first.nextOffset);
  const locatorFor = (line, card, piece, document, offset = 0) => ({ ...query, line, card, piece, revision: document.revision, offset });
  const atLine = second.entries.filter(card => card.line === 3);
  assert.deepEqual(atLine.map(card => card.kind), ['usage', 'answer', 'thinking', 'call', 'answer', 'error']);
  assert.deepEqual(atLine[4].body[1], { format: 'image', alt: '[Image]' });
  assert.equal(atLine[1].body[0].document.revision, atLine[4].body[0].document.revision);
  const locator = locatorFor(3, 4, 2, atLine[4].body[2].document);
  const zero = await http(locator);
  assert.deepEqual(await rpc(locator), zero);
  assert.equal(zero.value.document.nextOffset, split.expect.firstNextOffset);
  assert.deepEqual(atLine[4].body[2].document, zero.value.document);
  let assembled = '', page = zero.value.document;
  while (true) {
    assert.equal(Buffer.byteLength(assembled), page.offset);
    assert.equal(page.revision, locator.revision);
    assert.ok(Buffer.byteLength(page.markdown) <= transfer.pageLimit);
    assembled += page.markdown;
    if (page.nextOffset === null) break;
    const next = await http({ ...locator, offset: page.nextOffset });
    assert.equal(next.status, 200);
    page = next.value.document;
    if (page.offset === split.expect.firstNextOffset) assert.ok(page.markdown.startsWith(split.separator));
  }
  assert.equal(assembled, payload);
  assert.equal(locator.revision, createHash('sha256').update(JSON.stringify(['rf-md-1', assembled, []])).digest('hex'));
  const cap = second.entries.find(card => card.line === 5).body[0].document;
  assert.equal(cap.bytes, transfer.maxDocumentBytes);
  assert.deepEqual(second.entries.find(card => card.line === 6).body[0].document, { profile: 'rf-md-1', state: 'oversized' });
  let capPages = 0;
  for (let offset = 0; offset !== null; capPages++) {
    const r = await rpc(locatorFor(5, 0, 0, cap, offset));
    assert.equal(r.status, 200);
    offset = r.value.document.nextOffset;
  }
  assert.equal(capPages, exact.expect.pageCount);
  const { revision, ...incomplete } = locator;
  const forged = [
    [incomplete, 400], [{ ...locator, after: first.cursor }, 400], [{ ...locator, format: 'text' }, 400],
    [{ ...locator, offset: split.expect.badOffset }, 400], [{ ...locator, offset: Buffer.byteLength(payload) }, 400],
    [`${new URLSearchParams(locator)}&piece=0`, 400], [{ ...locator, revision: 'F'.repeat(64) }, 400],
    [{ ...locator, revision: 'f'.repeat(64) }, 409], [{ ...locator, card: 99 }, 404], [{ ...locator, line: 1 }, 404],
    [{ ...locator, piece: 1 }, 404], [{ ...locator, tip: 4 }, 404], [{ ...locator, tier: 2 }, 404],
    [{ ...locator, order: 'asc' }, 404], [{ ...locator, tip: 999 }, 404],
    [locatorFor(3, 5, 0, atLine[5].body[0].document), 200],
    [{ ...locatorFor(3, 5, 0, atLine[5].body[0].document), tier: 2, errors: 0 }, 404],
  ];
  for (const [request, expected] of forged) {
    assert.equal((await http(request)).status, expected, JSON.stringify(request));
    assert.equal((await rpc(request)).status, expected, JSON.stringify(request));
  }
  assert.equal((await http(locator, undefined, '0'.repeat(64))).status, 404);
  assert.equal((await rpc(locator, '0'.repeat(64))).status, 404);
  assert.equal((await http(locator, { headers: { Origin: 'http://not-the-floor.invalid' } })).status, 404);
  assert.equal((await fetch(`${base}/${key}?${new URLSearchParams(query)}`, { method: 'POST' })).status, 405);
  assert.equal((await readFile(f.managed, 'utf8')), before);
  assert.equal((await reads.all()).size, 0);
  assert.equal(first.summary.readAt, null);

  // Appends keep the same locator and read cursor scope. A changed persisted
  // body receives a conflict even if the line, card, piece and old tip remain.
  const appended = jsonl(message('assistant', 'appended', 'row-53', 'An appended answer.'));
  await appendFile(f.managed, appended);
  const { value: delta } = await http({ ...query, after: first.cursor });
  assert.equal(delta.reset, false);
  assert.deepEqual(delta.entries.map(card => card.body[0].document.markdown), ['An appended answer.']);
  assert.deepEqual(await http(locator), zero);
  await writeFile(f.managed, before.replace(payload.slice(0, 48), 'b'.repeat(48)) + appended);
  assert.equal((await http({ ...locator, offset: split.expect.firstNextOffset })).status, 409);
  assert.equal((await rpc(locator)).status, 409);

  // A fresh listing may advertise an oversized piece, but that state cannot
  // satisfy a continuation of the previous ready revision (even at offset 0).
  await writeFile(f.managed, before.replace(JSON.stringify(payload), JSON.stringify(over.repeatAscii.unit.repeat(over.repeatAscii.count))) + appended);
  const expected = { profile: 'rf-md-1', state: 'oversized' };
  for (const read of [http, rpc]) {
    const detail = await read({ ...query, tip: 3 });
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.value.entries.filter(card => card.line === 3)[4].body[2].document, expected);
  }
  assert.deepEqual([(await http(locator)).status, (await rpc(locator)).status], [409, 409]);
});
// @relation(RF-SW-TEST-FLOOR-DOC-003, RF-SW-TEST-FLOOR-DOC-005, scope=range_end)
