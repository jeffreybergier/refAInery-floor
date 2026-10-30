// Actual saved JSONL + workflow journal, served offline through production routes.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { createAppServer } from '../source/server.ts';
import { loadTimeline } from '../source/backend/timeline.ts';
import { timelineFixture } from './helpers/timeline-fixture.mjs';

const directory = await mkdtemp(join(tmpdir(), 'refainery-browser-timeline-'));
let browser, server;
try {
  const { store, flow } = await timelineFixture(directory, { padding: 30 });
  const interrupted = await timelineFixture(directory, { interrupted: true });
  const expected = await loadTimeline(store, flow.state.runId);
  const expectedMixed = expected.groups.flatMap(g => g.items).find(item => item.blocks.some(block => block.callId === 'fixture-command'));
  server = createAppServer(undefined, store, 'test');
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const requests = [], errors = [];
  await page.addInitScript(() => {
    window.cspViolations = [];
    document.addEventListener('securitypolicyviolation', event => window.cspViolations.push(event.effectiveDirective));
  });
  page.on('popup', popup => { errors.push('Unexpected popup from recorded content'); void popup.close(); });
  page.on('request', request => requests.push(request));
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.locator('.request-job-link').first().waitFor();
  await page.locator(`a[href="/jobs/${flow.state.runId}"]`).click();
  await page.locator('.timeline-item').first().waitFor();
  assert.match(await page.locator('#job-meta').textContent(), /Test/);
  assert.equal(await page.locator('.timeline-item').count(), 100);
  const before = requests.length;
  await page.waitForTimeout(1200);
  assert.equal(requests.length, before, 'no automatic paging, polling or refresh');
  while (await page.locator('#load-more').isVisible()) {
    const response = page.waitForResponse(response => response.url().includes('/api/jobs/'));
    await page.locator('#load-more').click(); await response;
    await page.waitForFunction(() => !document.querySelector('#load-more').disabled);
  }
  const count = await page.locator('.timeline-item').count();
  assert.equal(count, expected.totalItems);
  assert.equal(new Set(await page.locator('.timeline-item').evaluateAll(items => items.map(i => i.id))).size, count);
  const kinds = new Set(await page.locator('.timeline-item, .record-block').evaluateAll(items => items.map(i => i.dataset.kind)));
  for (const kind of ['user', 'system', 'developer', 'agent', 'reasoning', 'tool-call', 'tool-result', 'nested-tool',
    'image', 'shell', 'extension', 'notice', 'unknown', 'usage', 'context', 'session', 'handoff', 'return', 'rollover', 'lifecycle']) assert(kinds.has(kind), kind);
  assert.notEqual(await page.locator('.group-a').first().evaluate(e => getComputedStyle(e).backgroundColor),
    await page.locator('.group-b').first().evaluate(e => getComputedStyle(e).backgroundColor));
  assert.equal(await page.locator('#timeline .depth-1').first().evaluate(e => getComputedStyle(e).marginLeft), '16px');
  assert.equal(await page.locator('#timeline .depth-2').first().evaluate(e => getComputedStyle(e).marginLeft), '32px');
  const deep = page.locator('#timeline [data-agent-id="agent-006"]').first();
  assert.equal(await deep.evaluate(e => getComputedStyle(e).marginLeft), '64px');
  assert.match(await deep.locator('.agent-path').textContent(), /Orchestrator.*Implementer.*Tester.*Specialist/);
  assert.equal(await page.locator('#timeline [data-agent-id="agent-001"]').count(), 3);
  assert.match(await page.locator('#timeline [data-agent-id="agent-001"]').last().locator('.agent-name').textContent(), /Resumed/);

  // The assistant record is one card, with ordered, labeled native content blocks.
  const mixed = page.locator(`#${expectedMixed.id}`);
  assert.equal(await mixed.locator('.json-payload').count(), 1);
  assert.equal(await page.locator('h1').textContent(), 'Job Activity');
  assert.equal(await page.locator('#agent-directory > summary').textContent(), 'Agents and Frozen Instructions');
  assert.equal(await page.locator('#session-downloads > summary').textContent(), 'Source JSONL Downloads');
  assert.equal(await mixed.locator('.item-title').textContent(), 'Assistant Message');
  assert.equal(await mixed.locator('.json-payload > summary').textContent(), 'JSON Payload');
  assert.deepEqual(await mixed.locator('.block-title').allTextContents(),
    ['Reasoning · Recorded', 'Text', 'Reasoning · Redacted', 'Tool Call · read', 'Text', 'Tool Call · bash']);
  assert(await page.getByRole('heading', { name: 'Tools Added', exact: true }).count() > 0);
  assert.deepEqual(await mixed.locator('.record-block').evaluateAll(blocks => blocks.map(b => b.dataset.kind)),
    ['reasoning', 'text', 'reasoning', 'tool-call', 'text', 'tool-call']);
  assert.deepEqual(await mixed.locator('.record-block').evaluateAll(blocks => blocks.map(b => b.dataset.contentIndex)),
    ['0', '1', '2', '3', '4', '5']);
  assert.equal(await page.locator('.timeline-item.item-tool-call').count(), 0);
  assert.equal(await mixed.locator('.item-tool-result').count(), 0);
  assert.equal(await page.locator('.item-content, .item-inspector').count(), 0);
  assert.equal(await page.locator('.json-payload pre').count(), 0, 'raw JSON is built only when opened');
  assert(!(await page.locator('#timeline').textContent()).includes('DO NOT DISPLAY REDACTED FIXTURE TEXT'));
  assert(!(await page.locator('#timeline').textContent()).includes('encrypted-fixture-payload'));
  assert.match(await mixed.locator('.block-reasoning .preview-text').first().textContent(), /Synthetic visible reasoning/);
  const shortCall = mixed.locator('.block-tool-call').first();
  await shortCall.scrollIntoViewIfNeeded();
  await shortCall.locator('.structured-preview[data-ready=true]').waitFor();
  assert.equal(await shortCall.locator('.structured-preview').getAttribute('data-mode'), 'tree');
  assert.match(await shortCall.locator('.structured-host').textContent(), /path.*example\.txt/);
  assert(await shortCall.locator('.structured-host').isVisible());
  assert.equal(await shortCall.locator('[contenteditable=true]').count(), 0);
  assert.equal(await shortCall.locator('.preview-toggle').isVisible(), false);
  await shortCall.locator('.related-item').click();
  const firstResult = page.locator(`#${expectedMixed.blocks[3].relatedItemId}`);
  assert.equal(await firstResult.getAttribute('data-kind'), 'tool-result');
  assert.match(await firstResult.locator('.preview-text').first().textContent(), /Example file contents/);
  assert(await firstResult.locator('.preview-text').first().isVisible());
  await firstResult.locator(':scope > .related-item').click();
  assert(page.url().endsWith(`#${expectedMixed.id}-block-3`), 'result links to its exact call block');

  // Every payload contains the complete source record, not a filtered metadata view.
  await mixed.locator('.json-payload > summary').click();
  await mixed.locator('.json-payload pre').waitFor();
  const raw = JSON.parse(await mixed.locator('.json-payload pre').textContent());
  assert.deepEqual(raw, expectedMixed.payload);
  assert.equal(await mixed.locator('.json-payload .structured-preview').count(), 0, 'payload remains source text');
  assert.equal(raw.message.content[0].thinkingSignature, 'opaque-fixture-signature');
  assert.equal(raw.message.content[2].thinkingSignature, 'encrypted-fixture-payload');
  await mixed.locator('.json-payload > summary').click();
  assert.equal(await page.evaluate(() => window.fixturePwned), undefined);
  assert.equal(await page.locator('#timeline script, #timeline iframe, #timeline object').count(), 0);
  assert(await page.locator('.branch-note').count() > 0);
  assert(await page.locator('.item-error').count() >= 3);
  assert(await page.locator('.workflow-annotation').count() > 0);
  assert.match(await page.locator('.workflow-annotation .record-description').first().textContent(), /not a Pi message/);

  // Tables, columns, nested inspectors and long-value expansion are supplied by
  // vanilla-jsoneditor, not an application-built JSON renderer.
  const tools = page.locator('.record-block').filter({ has: page.getByRole('heading', { name: 'Tools Added', exact: true }) }).first();
  await tools.scrollIntoViewIfNeeded();
  await tools.locator('.structured-preview[data-ready=true]').waitFor();
  assert.equal(await tools.locator('.structured-preview').getAttribute('data-mode'), 'table');
  assert.deepEqual(await tools.locator('.jse-column-name').allTextContents(), ['name', 'description', 'parameters']);
  const rows = tools.locator('tr.jse-table-row:not(.jse-table-row-header)');
  assert.equal(await rows.count(), 5);
  assert.match(await tools.locator('.structured-status').textContent(), /5 of 7 Items/);
  await tools.locator('.preview-toggle').focus(); await page.keyboard.press('Enter');
  await rows.nth(6).waitFor();
  assert.equal(await rows.count(), 7);
  assert.deepEqual(await tools.locator('.jse-column-name').allTextContents(), ['name', 'description', 'parameters', 'availability']);
  await tools.locator('.preview-toggle').click();
  await page.waitForFunction(() => document.querySelector('.structured-preview[data-mode=table] table').querySelectorAll('tr.jse-table-row:not(.jse-table-row-header)').length === 5);
  await tools.locator('.jse-inline-value').first().dblclick();
  const nested = page.locator('dialog[open]');
  await nested.waitFor();
  assert.match(await nested.textContent(), /properties.*path.*string/);
  assert.equal(await nested.locator('[contenteditable=true]').count(), 0);
  assert((await nested.locator('input').evaluateAll(inputs => inputs.map(input => input.readOnly))).every(Boolean));
  await nested.getByRole('button', { name: 'Close', exact: true }).click();
  await tools.getByText('https://invalid.example/fixture', { exact: true }).click({ modifiers: ['Control'] });
  assert.equal(await tools.locator('img, script, iframe').count(), 0);
  assert.equal(await page.evaluate(() => window.fixturePwned), undefined);
  assert.equal(await tools.locator('[contenteditable=true]').count(), 0);

  const jsonResult = page.locator('.item-tool-result').filter({ has: page.locator('.block-call-id', { hasText: 'json-preview-result' }) });
  await jsonResult.scrollIntoViewIfNeeded();
  await jsonResult.locator('.structured-preview[data-ready=true]').waitFor();
  assert.match(await jsonResult.locator('.structured-status').textContent(), /5 of 6 Fields/);
  await jsonResult.locator('.preview-toggle').click();
  await jsonResult.getByText('html', { exact: true }).waitFor();
  assert.equal(await jsonResult.locator('img, script').count(), 0);
  assert.match(await jsonResult.locator('.structured-host').textContent(), /<img src=/);
  await jsonResult.getByText(/^Show more \(/).click();
  assert((await jsonResult.locator('.structured-host').textContent()).includes('🧪'.repeat(1700)));
  await jsonResult.locator('.preview-toggle').click();
  assert.equal(await mixed.locator('.block-reasoning .structured-preview').count(), 0);
  assert(await firstResult.locator('.preview-text').first().count() > 0, 'ordinary tool output stays plain');
  assert.deepEqual(await page.evaluate(async () => {
    const { structuredValue } = await import('/assets/json-preview.js');
    const samples = ['{"id":9007199254740993}', '{"x":1,"x":2}', '{"2":0,"1":1}', '{"x":-0}'];
    return {
      invalid: structuredValue('{broken JSON') === null,
      prose: structuredValue('ordinary text') === null,
      preserved: samples.every(text => structuredValue(text) === null),
      empty: structuredValue('[]'),
      mixed: structuredValue('[1,null,{"ok":true}]'),
    };
  }), { invalid: true, prose: true, preserved: true, empty: [], mixed: [1, null, { ok: true }] });

  // Plain-text previews keep the five-visible-line / 1600-character limit.
  const blockWith = text => page.locator('.record-block').filter({ has: page.locator('.preview-text', { hasText: text }) });
  const longReply = blockWith('Long agent response example.');
  await longReply.locator('.preview-toggle').waitFor({ state: 'visible' });
  assert.equal(Array.from(await longReply.locator('.preview-text').textContent()).length, 1600);
  const fiveLines = element => element.clientHeight <= parseFloat(getComputedStyle(element).lineHeight) * 5 + 1;
  assert(await longReply.locator('.preview-text').evaluate(fiveLines));
  assert.equal(await longReply.locator('.preview-toggle').textContent(), 'Show More');
  await longReply.locator('.preview-toggle').focus(); await page.keyboard.press('Enter');
  assert.equal(await longReply.locator('.preview-toggle').textContent(), 'Show Less');
  assert((await longReply.locator('.preview-text').textContent()).length > 1600);
  assert.equal(await longReply.locator('.preview-toggle').getAttribute('aria-expanded'), 'true');
  await longReply.locator('.preview-toggle').click();
  assert(await longReply.locator('.preview-text').evaluate(fiveLines));
  const multiline = blockWith('Multiline preview example.');
  assert(await multiline.locator('.preview-toggle').isVisible());
  assert(await multiline.locator('.preview-text').evaluate(fiveLines));
  await multiline.locator('.preview-toggle').click();
  assert.equal(await multiline.locator('.preview-text').evaluate(fiveLines), false);
  await multiline.locator('.preview-toggle').click();
  const exactlyFive = blockWith('Exactly five lines.');
  assert.equal(await exactlyFive.locator('.preview-toggle').isVisible(), false);
  const responsive = blockWith('Responsive wrapping example.');
  assert.equal(await responsive.locator('.preview-toggle').isVisible(), false);
  const image = page.locator('.item-attachment').first();
  await image.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll('.item-attachment')].some(img => img.complete && img.naturalWidth > 0));
  assert((await page.locator('.item-attachment').evaluateAll(images => images.map(i => i.src))).every(src => src.startsWith('data:image/png;base64,')));
  await page.locator('#agent-directory > summary').click();
  assert.equal(await page.locator('.agent-directory-row').count(), 7);
  await page.locator('#agent-directory > summary').click();
  await page.setViewportSize({ width: 375, height: 1000 });
  await responsive.locator('.preview-toggle').waitFor({ state: 'visible' });
  assert(await responsive.locator('.preview-text').evaluate(fiveLines));
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(await deep.evaluate(e => getComputedStyle(e).marginLeft), '24px');
  await tools.scrollIntoViewIfNeeded();
  assert(await tools.locator('table').isVisible());
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await tools.locator('.jse-inline-value').first().dblclick();
  await nested.waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await nested.getByRole('button', { name: 'Close', exact: true }).click();
  await page.setViewportSize({ width: 1280, height: 1000 });
  await responsive.locator('.preview-toggle').waitFor({ state: 'hidden' });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert(requests.every(request => request.method() === 'GET'));
  assert(requests.every(request => request.url().startsWith(origin) || request.url().startsWith('data:')));

  assert.deepEqual(await page.evaluate(() => window.cspViolations), [], 'vendor UI works without unsafe-inline/eval');

  // Retain live library instances for BFCache, but tear them down on final exit.
  const mounted = await page.locator('.structured-host .jse-main').count();
  assert(mounted > 0);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  assert.equal(await page.locator('.structured-host .jse-main').count(), mounted);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
  await page.waitForFunction(() => document.querySelectorAll('.structured-host .jse-main').length === 0);

  // Refresh reads storage only; changed revisions cannot be mixed into later pages.
  await page.reload(); await page.locator('.timeline-item').first().waitFor();
  await flow.save(); await page.locator('#load-more').click();
  await page.waitForFunction(() => document.querySelector('#load-status').textContent.includes('Saved progress changed'));
  assert.equal(await page.locator('.timeline-item').count(), 100);
  assert.equal(await page.locator('#load-more').isVisible(), false);
  await page.goto(`${origin}/jobs/${interrupted.flow.state.runId}`);
  await page.locator('.timeline-item').first().waitFor();
  assert.match(await page.locator('#job-status').textContent(), /Archived.*Interrupted/);
  assert.match(await page.locator('#timeline').textContent(), /No matching result in this saved snapshot/);
  await page.goto(`${origin}/jobs/run-missing`);
  await page.waitForFunction(() => document.querySelector('#load-status').textContent.includes('unavailable'));
  assert.equal(await page.locator('.timeline-item').count(), 0);
  const noJS = await browser.newPage({ javaScriptEnabled: false });
  await noJS.goto(`${origin}/jobs/${flow.state.runId}`);
  assert.match(await noJS.locator('noscript').textContent(), /never executes a job/);
  await noJS.close();
  assert.deepEqual(errors, []);
  console.log('Timeline browser passed: atomic records, package-rendered tables/trees, read-only nested views, safe content/CSP, lifecycle cleanup, exact payloads, mobile layout and manual paging.');
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await rm(directory, { recursive: true, force: true });
}
