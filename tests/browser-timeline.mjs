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
  assert.equal(await page.locator('#agent-roster .roster-entry').count(), 7);
  assert.equal(new Set(await page.locator('#agent-roster .agent-number').allTextContents()).size, 7);
  assert(await page.locator('#agent-roster .roster-link[aria-disabled="true"]').count() > 0,
    'unloaded agents never jump to absent records or trigger automatic paging');
  assert.match(await page.locator('#job-stats').textContent(), /7Agent instances/);
  assert(await page.locator('.item-user.message-card').first().isVisible(), 'harness inputs are prominent');
  assert(await page.locator('.compact-record .record-disclosure:not([open])').count() > 0);
  assert.equal(await page.locator('.compact-record .record-disclosure[open]').count(), 0);
  const compact = page.locator('.compact-record').first();
  assert.equal(await compact.locator('.record-body').isVisible(), false);
  await compact.locator(':scope > details > summary').focus(); await page.keyboard.press('Enter');
  assert(await compact.locator('.record-body').isVisible(), 'supporting records are keyboard-expandable');
  await page.keyboard.press('Enter');
  assert.equal(await compact.locator('.record-body').isVisible(), false);
  assert.equal(requests.length, before, 'disclosures are local, not storage reads');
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

  // Prominent messages retain text; reasoning and tool calls are quiet until opened.
  const mixed = page.locator(`#${expectedMixed.id}`);
  assert(await mixed.locator('.block-text .preview-text').first().isVisible());
  assert.equal(await mixed.locator('.block-reasoning .block-body').first().isVisible(), false);
  assert.equal(await mixed.locator('.block-tool-call .block-body').first().isVisible(), false);
  assert.match(await mixed.locator('.item-actor').textContent(), /#\d+/);
  assert.equal(await page.locator('.item-error.compact-record').count(), 0, 'errors never collapse out of sight');
  assert.equal(await page.locator('#agent-roster .roster-link[aria-disabled]').count(), 0);
  const roster = page.locator('#agent-roster [data-agent-id="agent-006"] a');
  assert.match(await roster.textContent(), /Specialist.*From/);
  await roster.click();
  assert.equal(page.url().split('#')[1], await deep.getAttribute('id'));
  await page.waitForFunction(id => {
    const top = document.getElementById(id).getBoundingClientRect().top;
    return top >= 0 && top <= 32;
  }, await deep.getAttribute('id'));

  // Call/result links open their exact target even inside collapsed records.
  const linkedCall = mixed.locator('.block-tool-call').first();
  await linkedCall.locator(':scope > details > summary').click();
  await linkedCall.locator('.related-item').click();
  const linkedResult = page.locator(`#${expectedMixed.blocks[3].relatedItemId}`);
  assert(await linkedResult.locator('.record-body').isVisible());
  await linkedResult.locator('.record-body > .related-item').click();
  assert(page.url().endsWith(`#${expectedMixed.id}-block-3`));
  assert(await linkedCall.locator('.block-body').isVisible());

  // Bulk expansion is local and does not open source payloads. Newly loaded
  // records use the same mode; collapsing retains attention-worthy diagnostics.
  const localRequests = requests.length;
  await page.locator('#technical-toggle').click();
  assert.equal(await page.locator('#technical-toggle').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.support-disclosure:not([open])').count(), 0);
  assert.equal(await page.locator('.json-payload[open]').count(), 0);
  await page.locator('#technical-toggle').click();
  assert.equal(await page.locator('.support-disclosure[open]:not([data-keep-open])').count(), 0);
  assert(await page.locator('.item-error.message-card').count() >= 3);
  assert.equal(requests.length, localRequests);
  await page.locator('#technical-toggle').click();

  // The assistant record is one card, with ordered, labeled native content blocks.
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
  await shortCall.locator('.structured-table').waitFor();
  assert.deepEqual(await shortCall.locator('thead th').allTextContents(), ['Field', 'Value']);
  assert.match(await shortCall.locator('.structured-host').textContent(), /path.*example\.txt/);
  assert(await shortCall.locator('.structured-host').isVisible());
  assert.equal(await shortCall.locator('[contenteditable=true]').count(), 0);
  assert.equal(await shortCall.locator('.preview-toggle:visible').count(), 1, 'outer toggle is always available without measuring overflow');
  await shortCall.locator('.related-item').click();
  const firstResult = page.locator(`#${expectedMixed.blocks[3].relatedItemId}`);
  assert.equal(await firstResult.getAttribute('data-kind'), 'tool-result');
  assert.match(await firstResult.locator('.preview-text').first().textContent(), /Example file contents/);
  assert(await firstResult.locator('.preview-text').first().isVisible());
  await firstResult.locator('.record-body > .related-item').click();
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

  // Simple document tables, inline nested values and local expansion.
  const tools = page.locator('.record-block').filter({ has: page.getByRole('heading', { name: 'Tools Added', exact: true }) }).first();
  await tools.scrollIntoViewIfNeeded();
  const rootTable = tools.locator('.structured-host > .structured-collection > .structured-table-wrap > table');
  const rootToggle = tools.locator('.structured-preview > .preview-toggle');
  assert.deepEqual(await rootTable.locator(':scope > thead > tr > th').allTextContents(), ['name', 'description', 'parameters']);
  const rows = rootTable.locator(':scope > tbody > tr');
  assert.equal(await rows.count(), 5);
  assert.match(await tools.locator('.structured-host > .structured-collection > .structured-status').textContent(), /5 of 6 Items/);
  await rootToggle.focus(); await page.keyboard.press('Enter');
  await rows.nth(5).waitFor();
  assert.equal(await rows.count(), 6);
  assert.deepEqual(await rootTable.locator(':scope > thead > tr > th').allTextContents(), ['name', 'description', 'parameters', 'availability']);
  await rootToggle.click();
  assert.equal(await rows.count(), 5);
  assert.match(await rows.first().textContent(), /properties.*path/);
  assert.equal(await tools.locator('.structured-host button, .structured-host summary').count(), 0, 'clipped content has no hidden focusable controls');
  await rootToggle.click();
  const nested = rows.first().locator('.structured-nested').first();
  await nested.locator('summary').click();
  await nested.locator('table').waitFor();
  assert.match(await nested.textContent(), /string/);
  assert.equal(await page.locator('dialog, .jse-main, [contenteditable=true]').count(), 0);
  await tools.getByText('https://invalid.example/fixture', { exact: true }).click({ modifiers: ['Control'] });
  assert.equal(await tools.locator('img, script, iframe').count(), 0);
  assert.equal(await page.evaluate(() => window.fixturePwned), undefined);
  assert.equal(await tools.locator('[contenteditable=true]').count(), 0);

  const jsonResult = page.locator('.item-tool-result').filter({ has: page.locator('.block-call-id', { hasText: 'json-preview-result' }) });
  await jsonResult.scrollIntoViewIfNeeded();
  await jsonResult.locator('.structured-preview').waitFor();
  const resultToggle = jsonResult.locator('.structured-preview > .preview-toggle');
  assert.match(await jsonResult.locator('.structured-host > .structured-collection > .structured-status').textContent(), /5 of 6 Fields/);
  await resultToggle.click();
  await jsonResult.getByText('html', { exact: true }).waitFor();
  assert.equal(await jsonResult.locator('img, script').count(), 0);
  assert.match(await jsonResult.locator('.structured-host').textContent(), /<img src=/);
  await jsonResult.locator('.structured-value > .preview-toggle').click();
  assert((await jsonResult.locator('.structured-host').textContent()).includes('🧪'.repeat(1700)));
  await resultToggle.click();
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

  // Strappy-style shape handling, own-property keys, and bounded deep nesting.
  assert.deepEqual(await page.evaluate(async () => {
    const { structuredPreview } = await import('/assets/json-preview.js');
    const view = value => structuredPreview(value, JSON.stringify(value), 'shape-test');
    const headers = element => [...element.querySelector('thead').querySelectorAll('th')].map(e => e.textContent);
    const mixed = view([1, null, { ok: true }]);
    const matrix = view([[1, 2], [3]]);
    const records = view(JSON.parse('[{"__proto__":"safe","x":null},{"constructor":"also safe","x":false}]'));
    let deep = { leaf: 'deep value' };
    for (let i = 0; i < 1000; i++) deep = { child: deep };
    const deepView = view(deep);
    deepView.querySelector(':scope > button').click();
    return {
      mixed: headers(mixed), matrix: headers(matrix),
      missing: matrix.textContent.includes('—'),
      records: headers(records), nullAndFalse: /null.*false/.test(records.textContent),
      empty: [view({}), view([])].map(element => element.querySelector('.structured-host').textContent),
      emptyRows: view([{}, {}]).querySelectorAll('tbody > tr').length,
      deepTables: deepView.querySelectorAll('table').length,
      deepDisclosure: deepView.querySelectorAll('details').length,
      unsafeElements: records.querySelectorAll('script, a, input, iframe').length,
    };
  }), {
    mixed: ['Index', 'Value'], matrix: ['0', '1'], missing: true,
    records: ['__proto__', 'x', 'constructor'], nullAndFalse: true,
    empty: ['Empty object', 'Empty array'], emptyRows: 2,
    deepTables: 3, deepDisclosure: 1, unsafeElements: 0,
  });

  // Height, not row/character count, bounds collapsed structured samples.
  await page.evaluate(async () => {
    const { structuredPreview } = await import('/assets/json-preview.js');
    const sample = structuredPreview({ preamble: 'line\n'.repeat(120), tools: 'Short text.' }, '', 'height-sample');
    sample.id = 'height-regression';
    document.querySelector('#timeline').append(sample);
  });
  const heightSample = page.locator('#height-regression');
  const heightHost = heightSample.locator('.structured-host');
  const heightToggle = heightSample.locator(':scope > button');
  for (const viewport of [{ width: 1280, height: 1000 }, { width: 375, height: 600 }]) {
    await page.setViewportSize(viewport);
    const cap = Math.min(240, viewport.height * .3);
    assert.equal(await heightHost.evaluate(e => e.clientHeight), cap);
    assert.equal(await heightHost.evaluate(e => getComputedStyle(e).overflowY), 'hidden');
    assert(await heightHost.evaluate(e => e.scrollHeight > e.clientHeight));
    assert.equal(await heightToggle.getAttribute('aria-controls'), 'height-sample');
    assert.equal(await heightToggle.getAttribute('aria-expanded'), 'false');
    assert(await heightToggle.evaluate(e => e.getBoundingClientRect().top >= e.previousElementSibling.getBoundingClientRect().bottom));
    await heightToggle.focus(); await page.keyboard.press('Enter');
    assert.equal(await heightToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await heightHost.evaluate(e => getComputedStyle(e).maxHeight), 'none');
    assert(await heightHost.evaluate(e => e.clientHeight > 240));
    await heightToggle.click();
    assert.equal(await heightHost.evaluate(e => e.clientHeight), cap);
    assert.equal(await heightHost.locator('button, summary').count(), 0);
  }
  await heightSample.evaluate(e => e.remove());
  await page.setViewportSize({ width: 1280, height: 1000 });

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
  assert(await rootTable.isVisible());
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert(await nested.isVisible());
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 1280, height: 1000 });
  await responsive.locator('.preview-toggle').waitFor({ state: 'hidden' });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert(requests.every(request => request.method() === 'GET'));
  assert(requests.every(request => request.url().startsWith(origin) || request.url().startsWith('data:')));

  assert.deepEqual(await page.evaluate(() => window.cspViolations), [], 'plain tables work without unsafe-inline/eval');
  assert(await rootTable.evaluate(element => {
    const host = element.closest('.structured-host');
    return !host.style.height && host.clientHeight >= element.clientHeight;
  }), 'tables grow with the page instead of using fixed-height editor viewports');

  // A direct fragment opens a collapsed result, without opening its JSON payload.
  await page.goto(`${origin}/jobs/${flow.state.runId}#${expectedMixed.blocks[3].relatedItemId}`);
  await page.reload(); // A fragment-only navigation otherwise keeps the old DOM.
  await page.locator('.timeline-item').first().waitFor();
  assert.equal(await page.locator('.timeline-item').count(), 100);
  assert(await firstResult.locator('.record-body').isVisible());
  assert.equal(await page.locator('.json-payload[open]').count(), 0);
  await page.locator('#technical-toggle').click();
  const pageResponse = page.waitForResponse(response => response.url().includes('/api/jobs/'));
  await page.locator('#load-more').click(); await pageResponse;
  await page.waitForFunction(() => !document.querySelector('#load-more').disabled);
  assert(await page.locator('.timeline-item').count() > 100);
  assert.equal(await page.locator('.support-disclosure:not([open])').count(), 0,
    'manual paging inherits the expanded-details mode');

  // A fragment on an unloaded page never fetches automatically; it is revealed
  // once explicit paging reaches it, and subsequent pages do not jump backwards.
  const lateResult = expected.groups.flatMap(group => group.items).slice(100).find(item => item.kind === 'tool-result');
  assert(lateResult);
  await page.goto(`${origin}/jobs/${flow.state.runId}#${lateResult.id}`);
  await page.reload(); await page.locator('.timeline-item').first().waitFor();
  assert.equal(await page.locator(`#${lateResult.id}`).count(), 0);
  const lateRequests = requests.length;
  await page.waitForTimeout(300);
  assert.equal(requests.length, lateRequests);
  while (!await page.locator(`#${lateResult.id}`).count()) {
    await page.locator('#load-more').click();
    await page.waitForFunction(() => !document.querySelector('#load-more').disabled);
  }
  assert(await page.locator(`#${lateResult.id} .record-body`).isVisible());
  assert.equal(await page.locator('.json-payload[open]').count(), 0);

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
  console.log('Timeline browser passed: message-first hierarchy, agent roster, keyboard disclosures and deep links, atomic records, inline tables, safe content/CSP, exact payloads, mobile layout and manual paging.');
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await rm(directory, { recursive: true, force: true });
}
