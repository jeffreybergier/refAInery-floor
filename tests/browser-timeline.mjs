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
  assert.match(await shortCall.locator('.preview-text').textContent(), /example\.txt/);
  assert(await shortCall.locator('.preview-text').isVisible());
  assert.equal(await shortCall.locator('.hljs-attr').textContent(), '"path"');
  assert.equal(await shortCall.locator('.hljs-string').textContent(), '"example.txt"');
  assert.notEqual(await shortCall.locator('.hljs-attr').evaluate(e => getComputedStyle(e).color),
    await shortCall.locator('.hljs-string').evaluate(e => getComputedStyle(e).color));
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
  assert(await mixed.locator('.json-payload .hljs-attr').count() > 0);
  assert.equal(raw.message.content[0].thinkingSignature, 'opaque-fixture-signature');
  assert.equal(raw.message.content[2].thinkingSignature, 'encrypted-fixture-payload');
  await mixed.locator('.json-payload > summary').click();
  assert.equal(await page.evaluate(() => window.fixturePwned), undefined);
  assert.equal(await page.locator('#timeline script, #timeline iframe, #timeline object').count(), 0);
  assert(await page.locator('.branch-note').count() > 0);
  assert(await page.locator('.item-error').count() >= 3);
  assert(await page.locator('.workflow-annotation').count() > 0);
  assert.match(await page.locator('.workflow-annotation .record-description').first().textContent(), /not a Pi message/);

  // All previews share a five-visible-line / 1600-character limit.
  const blockWith = text => page.locator('.record-block').filter({ has: page.locator('.preview-text', { hasText: text }) });
  const jsonResult = blockWith('JSON preview fixture');
  const jsonPreview = jsonResult.locator('.preview-text');
  await jsonResult.locator('.preview-toggle').waitFor({ state: 'visible' });
  const clippedJSON = await jsonPreview.textContent();
  assert.equal(Array.from(clippedJSON).length, 1600);
  assert.match(clippedJSON, /^\{\n  "example":/);
  assert.equal(await jsonPreview.locator('.hljs-attr').count(), 2);
  await jsonResult.locator('.preview-toggle').click();
  const fullJSON = await jsonPreview.textContent();
  assert.equal(JSON.parse(fullJSON).text, '🧪'.repeat(1700));
  assert.equal(await jsonPreview.locator('.hljs-number').textContent(), '42');
  assert.deepEqual(await jsonPreview.locator('.hljs-literal').allTextContents(), ['true', 'null']);
  assert.equal(await jsonPreview.locator('img, script').count(), 0);
  assert.equal(await page.evaluate(() => window.fixturePwned), undefined);
  await jsonResult.locator('.preview-toggle').click();
  assert.equal(await jsonPreview.textContent(), clippedJSON);
  assert.equal(await jsonPreview.locator('.hljs-attr').count(), 2);
  assert.equal(await mixed.locator('.block-reasoning .json-highlight').count(), 0);
  assert.equal(await firstResult.locator('.preview-text').first().locator('.hljs-attr').count(), 0, 'ordinary tool output stays plain');
  // Malformed JSON falls back; formatting must not round large numbers, reorder
  // keys, discard duplicate keys, or change escaped string representations.
  assert.deepEqual(await page.evaluate(async () => {
    const { jsonPresentation } = await import('/assets/json-preview.js');
    const samples = ['{"id":9007199254740993}', '{"x":1,"x":2}', '{"2":0,"1":1}', '{"x":-0}'];
    return {
      invalid: jsonPresentation('{broken JSON') === null,
      prose: jsonPresentation('ordinary text') === null,
      preserved: samples.every(text => jsonPresentation(text).text === text),
    };
  }), { invalid: true, prose: true, preserved: true });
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
  await page.setViewportSize({ width: 1280, height: 1000 });
  await responsive.locator('.preview-toggle').waitFor({ state: 'hidden' });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert(requests.every(request => request.method() === 'GET'));
  assert(requests.every(request => request.url().startsWith(origin) || request.url().startsWith('data:')));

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
  console.log('Timeline browser passed: atomic message cards, ordered sub-blocks, visible tool previews, conditional expansion, exact JSON payloads, mobile layout, safe content and manual paging.');
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await rm(directory, { recursive: true, force: true });
}
