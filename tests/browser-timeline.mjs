// Actual saved JSONL + workflow journal, served offline through production routes.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { createAppServer } from '../source/server.ts';
import { timelineFixture } from './helpers/timeline-fixture.mjs';

const directory = await mkdtemp(join(tmpdir(), 'refainery-browser-timeline-'));
let browser, server;
try {
  const { store, flow } = await timelineFixture(directory, { padding: 30 });
  const interrupted = await timelineFixture(directory, { interrupted: true });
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
  const link = page.locator(`a[href="/jobs/${flow.state.runId}"]`);
  await link.click();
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
  assert(count > 150);
  assert.equal(new Set(await page.locator('.timeline-item').evaluateAll(items => items.map(i => i.id))).size, count);
  const kinds = new Set(await page.locator('.timeline-item').evaluateAll(items => items.map(i => i.dataset.kind)));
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
  assert.match(await page.locator('#timeline [data-agent-id="agent-001"]').last().locator('.agent-name').textContent(), /resumed/);
  assert.equal(await page.evaluate(() => window.fixturePwned), undefined);
  assert.equal(await page.locator('#timeline script, #timeline iframe, #timeline object').count(), 0);
  assert(!(await page.locator('body').textContent()).includes('DO NOT DISPLAY REDACTED FIXTURE TEXT'));
  assert(!(await page.locator('body').textContent()).includes('encrypted-fixture-payload'));
  assert(await page.locator('.branch-note').count() > 0);
  assert.equal(await page.locator('.item-preview').count(), 2);
  const longReply = page.locator('.item-agent').filter({ has: page.locator('.item-preview') });
  await longReply.locator('.item-content > summary').click();
  assert((await longReply.locator('.item-body').textContent()).length > 1600);
  const tool = page.locator('.item-tool-call').first();
  assert.equal(await tool.locator('.item-content').evaluate(e => e.open), false);
  await tool.locator('.item-content > summary').focus(); await page.keyboard.press('Enter');
  assert(await tool.locator('.item-code').first().isVisible());
  await tool.locator('.related-item').click();
  assert.match(page.url(), /#item-\d+$/);
  assert(await page.locator('.item-error').count() >= 3);
  const reasoning = page.locator('.item-reasoning').first();
  await reasoning.locator('.item-content > summary').click();
  assert.match(await reasoning.locator('.item-body').textContent(), /Synthetic visible reasoning/);
  const imageItem = page.locator('.item-attachment').first();
  await imageItem.locator('xpath=ancestor::details[1]').locator('summary').first().click();
  await imageItem.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll('.item-attachment')].some(img => img.complete && img.naturalWidth > 0));
  assert((await page.locator('.item-attachment').evaluateAll(images => images.map(i => i.src))).every(src => src.startsWith('data:image/png;base64,')));
  await page.locator('#agent-directory > summary').click();
  assert.equal(await page.locator('.agent-directory-row').count(), 7);
  assert.match(await page.locator('#agent-directory').textContent(), /not invented developer messages/);
  await page.locator('#agent-directory > summary').click();
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 1000 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no horizontal overflow at ${width}`);
  }
  assert.equal(await deep.evaluate(e => getComputedStyle(e).marginLeft), '24px');
  assert(requests.every(request => request.method() === 'GET'));
  assert(requests.every(request => request.url().startsWith(origin) || request.url().startsWith('data:')));
  // Reload re-reads storage. A changed revision cannot be mixed into later pages.
  await page.reload(); await page.locator('.timeline-item').first().waitFor();
  await flow.save();
  await page.locator('#load-more').click();
  await page.waitForFunction(() => document.querySelector('#load-status').textContent.includes('Saved progress changed'));
  assert.equal(await page.locator('.timeline-item').count(), 100);
  assert.equal(await page.locator('#load-more').isVisible(), false);
  await page.goto(`${origin}/jobs/${interrupted.flow.state.runId}`);
  await page.locator('.timeline-item').first().waitFor();
  assert.match(await page.locator('#job-status').textContent(), /Archived.*interrupted/);
  assert.match(await page.locator('#timeline').textContent(), /No matching result in this saved snapshot/);
  await page.goto(`${origin}/jobs/run-missing`);
  await page.waitForFunction(() => document.querySelector('#load-status').textContent.includes('unavailable'));
  assert.equal(await page.locator('.timeline-item').count(), 0);
  const noJS = await browser.newPage({ javaScriptEnabled: false });
  await noJS.goto(`${origin}/jobs/${flow.state.runId}`);
  assert.match(await noJS.locator('noscript').textContent(), /never executes a job/);
  await noJS.close();
  assert.deepEqual(errors, []);
  console.log('Timeline browser passed: all item styles, nested groups/returns, keyboard, images, escaping, capped mobile indentation, manual snapshot paging and stale-page protection.');
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await rm(directory, { recursive: true, force: true });
}
