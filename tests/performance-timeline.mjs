// Structural performance budgets, not machine-dependent latency assertions.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright-core';
import { TimelineIndex } from '../source/backend/timeline-index.ts';
import { createAppServer } from '../source/server.ts';
import { assistant } from './helpers/jsonl.mjs';
import { currentJsonlFixture } from './helpers/current-run.mjs';

const directory = await mkdtemp(join(tmpdir(), 'refainery-timeline-performance-'));
let index, server, browser;
try {
  await mkdir(join(directory, 'source'));
  const f = await currentJsonlFixture(join(directory, 'source'), 'Large offline timeline performance fixture');
  for (let n = 1; n <= 6000; n++) {
    const message = assistant(`Response ${n}. ` + 'Readable saved text, not a hidden full payload. '.repeat(50));
    const callId = `performance-read-${n}`;
    if (n % 2 === 0) {
      message.content.push({ type: 'toolCall', id: callId, name: 'read', arguments: { path: `fixture-${n}.txt` } });
      message.stopReason = 'toolUse';
    }
    f.manager.appendMessage(message);
    if (n % 2 === 0) f.manager.appendMessage({ role: 'toolResult', toolCallId: callId, toolName: 'read',
      content: [{ type: 'text', text: `Result ${n}. ` + 'Complete readable tool output. '.repeat(80) }],
      isError: false, timestamp: Date.now() });
  }
  await f.publish();
  index = await TimelineIndex.open(f.store, join(directory, 'cache'));
  const query = { level: 2, order: 'desc', q: '', limit: 100 };
  const coldStart = performance.now(); const first = await index.page(f.flow.state.runId, query);
  const coldMs = performance.now() - coldStart;
  const parses = index.metrics.nativeParses;
  const warmStart = performance.now(); const warm = await index.page(f.flow.state.runId, query);
  const warmMs = performance.now() - warmStart;
  assert.equal(index.metrics.nativeParses, parses, 'warm reads do not reparse a 6,000-response history');
  assert.equal(first.groups.flatMap(g => g.items).length, 100);
  assert.equal(first.revision, warm.revision);
  assert.equal(index.metrics.toolAncestorSteps, 3000, 'adjacent tool pairing is linear, not quadratic in history length');
  assert.equal(Number(index.reader.prepare('SELECT count(*) AS n FROM results').get().n), 3000);
  const encoded = Buffer.from(JSON.stringify(first));
  assert(encoded.length < 400000, 'bounded record/text budget, even when every message is long');
  assert(!encoded.includes(Buffer.from('"payload":')));
  const bytesBefore = (await stat(index.filename)).size;
  assert.equal((await stat(index.filename + '-wal')).size, 0, 'a bulk build reclaims its large WAL');
  const sourceBytes = (await stat(f.session.sessionFile)).size;
  for (let n = 0; n < 10; n++) {
    f.manager.appendMessage(assistant(`Completed append ${n}`)); await f.publish();
    await index.page(f.flow.state.runId, query);
  }
  assert.equal(index.metrics.nativeParses - parses, 10, 'ten revisions parse ten new native records, not ten histories');
  assert.equal(index.metrics.builds, 1); assert.equal(index.metrics.updates, 10);
  assert.equal(Number(index.reader.prepare('SELECT count(*) AS n FROM records').get().n), first.totalItems + 10);
  server = createAppServer(f.store); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  browser = await chromium.launch({ executablePath: process.env.REFAINERY_TEST_CHROMIUM, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  let details = 0, reads = 0; const errors = [];
  page.on('request', request => {
    if (request.url().includes('/records/')) details++;
    if (request.url().includes('/timeline?')) reads++;
  });
  page.on('pageerror', error => errors.push(error.message));
  const url = `http://127.0.0.1:${server.address().port}/jobs/${f.flow.state.runId}?order=desc`;
  await page.goto(url); await page.waitForFunction(() => document.querySelector('#timeline').getAttribute('aria-busy') === 'false');
  const nodes = await page.locator('#timeline *').count();
  assert.equal(await page.locator('.timeline-item').count(), 100); assert(nodes < 3500);
  assert.equal(details, 0); assert.equal(reads, 1);
  await page.reload(); await page.waitForFunction(() => document.querySelector('#timeline').getAttribute('aria-busy') === 'false');
  const timings = await page.evaluate(() => ({ navigationMs: performance.now(),
    transfers: performance.getEntriesByType('resource').map(r => ({ name: new URL(r.name).pathname, transfer: r.transferSize, decoded: r.decodedBodySize })) }));
  assert.equal(details, 0); assert.equal(reads, 2); assert.deepEqual(errors, []);
  console.log('Timeline performance budgets passed:', JSON.stringify({ nativeRecords: parses, toolPairs: 3000,
    coldIndexMs: Math.round(coldMs), warmReadMs: Math.round(warmMs), initialJsonBytes: encoded.length,
    initialGzipBytes: gzipSync(encoded).length, initialDOMNodes: nodes, sourceBytes, sqliteBytes: bytesBefore,
    sqliteAuxiliaryBytes: (await stat(index.filename + '-wal')).size + (await stat(index.filename + '-shm')).size,
    warmBrowser: timings }));
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  index?.close(); await rm(directory, { recursive: true, force: true });
}
