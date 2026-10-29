// Native JSONL reader security, incremental polling and unpublished-prefix isolation.
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { jsonlFixture, assistant } from './helpers/jsonl.mjs';
import { createAppServer } from '../source/server.ts';

const root = await mkdtemp(join(tmpdir(), 'refainery-live-browser-'));
let browser, server;
try {
  const { flow, store, manager, session, publish, userId } = await jsonlFixture(root);
  await flow.beginTurn();
  const hostile = '<img src="/probe" onerror="window.pwned=1"><script>window.pwned=1</script><iframe src="/probe"></iframe>';
  manager.appendMessage(assistant(`**Initial saved reply**. ${hostile}\n\n[Unsafe](javascript:alert(1))\n\n![Remote image](/probe)`));
  await publish();
  server = createAppServer(undefined, store, 'test');
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [], probes = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.url().includes('/probe')) probes.push(request.url()); });
  await page.goto(`${origin}/sessions/${flow.state.runId}/${session.sessionId}`);
  await page.waitForSelector('.assistant-message');
  assert.match(await page.locator('#session-messages').textContent(), /Initial saved reply/);
  assert.equal(await page.locator('#session-messages strong').first().textContent(), 'Initial saved reply');
  assert.equal(await page.locator('#session-messages script, #session-messages iframe, #session-messages img, #session-messages a').count(), 0);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.deepEqual(probes, []);

  manager.appendMessage(assistant('UNPUBLISHED progress'));
  await page.waitForTimeout(2300);
  assert.doesNotMatch(await page.locator('#session-messages').textContent(), /UNPUBLISHED/);
  await publish();
  await page.waitForFunction(() => document.querySelector('#session-messages').textContent.includes('UNPUBLISHED progress'));
  const disclosure = page.locator('.assistant-message details').first();
  await disclosure.locator('summary').click();
  manager.appendMessage(assistant('Another durable turn')); await publish();
  await page.waitForFunction(() => document.querySelector('#session-messages').textContent.includes('Another durable turn'));
  assert.equal(await disclosure.evaluate(element => element.open), true);

  manager.branch(userId);
  manager.appendMessage({ role: 'system', content: 'Hidden system instructions', sections: { testing: 'Frozen prompt' }, timestamp: Date.now() });
  manager.appendMessage(assistant([{ type: 'thinking', thinking: 'Hidden thinking content' }, { type: 'text', text: 'Active alternate branch' }]));
  await publish();
  await page.waitForFunction(() => document.querySelector('#session-messages').textContent.includes('Active alternate branch'));
  assert.doesNotMatch(await page.locator('#session-messages').textContent(), /Initial saved reply|Hidden thinking content|Hidden system instructions/);
  await page.getByLabel('All branches', { exact: true }).check();
  assert.match(await page.locator('#session-messages').textContent(), /Initial saved reply/);
  await page.getByLabel('Thinking content', { exact: true }).check();
  assert.match(await page.locator('#session-messages').textContent(), /Hidden thinking content/);
  await page.getByLabel('System messages', { exact: true }).check();
  assert.match(await page.locator('#session-messages').textContent(), /Hidden system instructions/);
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  const jsonDownload = page.waitForEvent('download'); await page.getByRole('link', { name: 'Download JSONL', exact: true }).click();
  const json = await readFile(await (await jsonDownload).path(), 'utf8');
  assert.equal(json, await readFile(session.sessionFile, 'utf8'));
  const htmlDownload = page.waitForEvent('download'); await page.getByRole('button', { name: 'Download HTML view', exact: true }).click();
  const html = await readFile(await (await htmlDownload).path(), 'utf8');
  assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<script[ >]/i);

  // The main timeline also refreshes without a manual click.
  const dashboard = await browser.newPage(); dashboard.on('pageerror', error => errors.push(error.message));
  await dashboard.goto(origin + '/v1'); await dashboard.waitForSelector('.floor-job-button');
  await dashboard.locator('.floor-job-button').last().click();
  await flow.action('orchestrator', session.sessionId, 'live-plan', 'update_plan', { explanation: 'New live plan', plan: [] });
  await dashboard.waitForFunction(() => document.querySelector('.floor-inspector')?.textContent.includes('New live plan'));
  assert.equal(await dashboard.locator('.floor-job-button[aria-pressed="true"]').count(), 1);

  await writeFile(session.sessionFile, 'corrupt published session\n');
  await page.waitForSelector('#session-error:not([hidden])');
  assert.equal(await page.locator('.session-entry').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Download HTML view', exact: true }).isDisabled(), true);
  assert.equal(await page.locator('#session-download').getAttribute('href'), null);
  await dashboard.waitForSelector('#preview-error:not([hidden])');
  assert.equal(await dashboard.locator('.floor-bar').count(), 0);
  assert.deepEqual(errors, []); assert.deepEqual(probes, []);
  console.log('Live session browser passed: turn polling, hidden unpublished bytes, branches, safe content, downloads, mobile layout, live timeline and fail-closed corruption.');
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await rm(root, { recursive: true, force: true });
}
