// Offline UI checks: mocked dispatch and snapshots, never paid calls.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { createAppServer } from '../source/server.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webConfig } from './helpers/web-config.mjs';

const submitted = [], cancelled = [];
const config = await mkdtemp(join(tmpdir(), 'refainery-browser-config-'));
await webConfig(config);
const networkHost = 'refainery-network.test';
process.env.REFAINERY_BIND = '0.0.0.0';
process.env.REFAINERY_NETWORK_HOSTNAMES = networkHost;
const server = createAppServer(undefined, undefined, 'test', {
  enabled: () => true, busy: () => true,
  cancel: async id => { cancelled.push(id); },
  submit: async (prompt, rootAgent, options) => { submitted.push({ prompt, rootAgent, ...options }); return { requestId: 'request-new', runId: null, status: 'queued' }; },
}, config, undefined, false); // Explicitly exercise legacy network submissions.
let browser;
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true, args: [
    '--no-proxy-server', `--host-resolver-rules=MAP ${networkHost} 127.0.0.1`,
  ] });
  const page = await browser.newPage();
  const errors = [], requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => requests.push(request));
  let snapshots = 0;
  const records = ['running', 'completed', 'blocked', 'failed', 'paused'].map((status, index) => ({
    id: `request-${index}`, runId: `run-${index}`, status,
    prompt: index === 0 ? '<script>window.pwned = true</script>\nKeep my request.' : `Request ${index}`,
    receivedAt: '2026-10-30T10:00:00Z', savedAt: '2026-10-30T10:01:00Z',
    endedAt: status === 'completed' ? '2026-10-30T10:02:00Z' : null,
    rootAgent: 'orchestrator', model: 'test-model', phase: status === 'running' ? 'executing' : 'ended',
    summary: status === 'completed' ? 'Work finished.' : null,
  }));
  await page.route('**/api/requests', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    snapshots++;
    await route.fulfill({ json: { enabled: true, busy: true, environment: 'test',
      providers: [{ provider: 'provider-one', allowedSimultaneousSessions: 1, occupiedSlots: 1, modelCalls: 1, waiting: 3, reservedSlots: 0 }],
      asOf: '2026-10-30T10:03:00Z', requests: records } });
  });
  await page.goto(origin);
  const prompt = page.getByRole('textbox', { name: 'Goal', exact: true });
  const chooser = page.getByRole('combobox', { name: 'Root agent', exact: true });
  const priority = page.getByRole('combobox', { name: 'Priority', exact: true });
  await page.waitForFunction(() => !document.querySelector('#root-agent').disabled);
  assert.equal(await chooser.inputValue(), 'orchestrator');
  assert.equal(await priority.inputValue(), 'user-initiated');
  assert.match(await page.locator('#provider-list').textContent(), /provider-one: 1 \/ 1 slots/);
  assert(await priority.isEnabled()); // Busy providers never disable durable intake.
  await priority.selectOption('user-interactive');
  assert.deepEqual(await chooser.locator('option').evaluateAll(options => options.map(o => o.value)), ['orchestrator', 'alternate']);
  assert.equal(await chooser.locator('script').count(), 0);
  await chooser.selectOption('alternate');
  const submit = page.locator('#submit-request');
  await page.locator('.request-card').first().waitFor();
  assert.equal(await page.locator('.request-card').count(), 5);
  assert.equal(await page.locator('.request-running .request-badge').textContent(), 'Running');
  assert.equal(await page.locator('.request-completed .request-badge').textContent(), 'Completed');
  assert.notEqual(await page.locator('.request-running').evaluate(e => getComputedStyle(e).backgroundColor),
    await page.locator('.request-completed').evaluate(e => getComputedStyle(e).backgroundColor));
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.equal(await page.locator('#request-list details, #request-list summary').count(), 0);
  await page.getByRole('button', { name: 'Cancel request', exact: true }).click();
  await page.getByRole('button', { name: 'Cancellation recorded; reload for details' }).waitFor();
  assert.deepEqual(cancelled, ['request-0']);
  assert.equal(await page.locator('#request-list .request-job-link').count(), 5);
  assert.equal(await page.locator('.request-running .request-job-link').getAttribute('href'), '/jobs/run-0');
  assert.equal(await page.getByText('Request details', { exact: true }).count(), 0);
  assert.equal(await page.locator('.request-full-text, .request-id').count(), 0);
  assert.match(await page.locator('.request-running .request-title').textContent(), /<script>/);
  assert.equal(await page.locator('.request-completed .request-summary').textContent(), 'Work finished.');
  await submit.click();
  assert.equal(await prompt.evaluate(e => e.validity.valueMissing), true);
  await prompt.fill('   '); await submit.click();
  assert.equal(await prompt.evaluate(e => e.validity.customError), true);
  const text = '  <script>window.pwned = true</script>\nKeep my request.  ';
  await prompt.fill(text);
  await prompt.focus(); await page.keyboard.press('Tab');
  assert.equal(await chooser.evaluate(e => e === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await priority.evaluate(e => e === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await submit.evaluate(e => e === document.activeElement), true);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('#submit-status').textContent.startsWith('Accepted'));
  assert.equal(submitted.length, 1);
  assert.deepEqual({ ...submitted[0], sourceRequestId: undefined }, {
    prompt: text, rootAgent: 'alternate', priority: 'user-interactive', sourceRequestId: undefined });
  assert.match(submitted[0].sourceRequestId, /^[a-z0-9-]+$/);
  assert(await chooser.isEnabled());
  assert.equal(await prompt.inputValue(), '');
  assert(await submit.isEnabled());
  assert.equal(snapshots, 1);
  const count = requests.length;
  await page.waitForTimeout(2200);
  assert.equal(requests.length, count);
  assert.equal(await page.locator('.request-card').count(), 5);
  records[0].status = 'completed';
  records.push({ ...records[0], id: 'request-queued', runId: null, status: 'queued', prompt: 'Waiting goal', priority: 'background' });
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('.request-completed').length === 2);
  assert.equal(snapshots, 2);
  assert.equal(await page.getByText('Queued', { exact: true }).count(), 1);
  assert.equal(await page.getByText('Waiting goal', { exact: true }).getAttribute('href'), null);
  assert.equal(submitted.length, 1); // Reload never resubmits.
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert(await prompt.isVisible()); assert(await submit.isVisible()); assert(await chooser.isVisible());
  }
  // Lost acknowledgment retains the same idempotency key, including a reload.
  const retries = [];
  await page.route('**/api/requests', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    retries.push(route.request().postDataJSON());
    return retries.length === 1 ? route.abort() : route.continue();
  });
  await prompt.fill('Uncertain submission'); await submit.click();
  await page.waitForFunction(() => document.querySelector('#submit-status').textContent.includes('Could not confirm'));
  assert(await submit.isEnabled());
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#submit-status').textContent.includes('earlier submission'));
  assert.equal(await prompt.inputValue(), 'Uncertain submission');
  assert.equal(retries.length, 1); // Reload is still read-only.
  await submit.click();
  await page.waitForFunction(() => document.querySelector('#submit-status').textContent.startsWith('Accepted'));
  assert.equal(retries.length, 2);
  assert.equal(retries[0].sourceRequestId, retries[1].sourceRequestId);
  assert.equal(submitted.length, 2);
  await page.unroute('**/api/requests');
  await page.route('**/api/requests', route => route.fulfill({ status: 503,
    json: { error: 'Saved requests are unavailable or invalid.' } }));
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#history-status').textContent.includes('unavailable'));
  await page.waitForFunction(() => document.querySelector('#root-agent').value === 'orchestrator');
  assert.deepEqual(await chooser.locator('option').evaluateAll(options => options.map(o => o.value)), ['orchestrator', 'alternate']);
  assert(await chooser.isDisabled());
  assert.match(await page.locator('#submit-status').textContent(), /saved requests can be loaded/);
  assert(await submit.isDisabled());
  // Unlike loopback HTTP, the network URL is not a secure browser context.
  const networkPage = await browser.newPage();
  await networkPage.goto(`http://${networkHost}:${server.address().port}`);
  assert.equal(await networkPage.evaluate(() => isSecureContext), false);
  assert.equal(await networkPage.evaluate(() => typeof crypto.randomUUID), 'undefined');
  await networkPage.locator('#request').fill('Goal over network HTTP');
  await networkPage.locator('#submit-request').click({ timeout: 5000 });
  await networkPage.getByText('Accepted request-new into the queue.', { exact: false }).waitFor({ timeout: 5000 });
  assert.equal(submitted.length, 3);
  assert.equal(submitted[2].prompt, 'Goal over network HTTP');
  assert.match(submitted[2].sourceRequestId, /^[a-f0-9]{32}$/);
  assert.notEqual(submitted[2].sourceRequestId, submitted[0].sourceRequestId);
  await networkPage.close();
  const viewer = await browser.newPage();
  await viewer.route('**/api/requests', route => route.fulfill({ json: {
    enabled: false, busy: false, environment: 'prod', asOf: new Date().toISOString(), requests: [],
  } }));
  await viewer.goto(origin);
  await viewer.waitForFunction(() => document.querySelector('#submit-status').textContent.includes('Viewing only'));
  assert(await viewer.locator('#submit-request').isDisabled());
  assert.match(await viewer.locator('#history-status').textContent(), /No goals yet/);
  assert(await viewer.locator('#root-agent').isDisabled());
  await viewer.close();
  const unavailable = await browser.newPage();
  await unavailable.route('**/api/agents', route => route.fulfill({ json: { rootAgent: null, agents: [] } }));
  await unavailable.goto(origin);
  await unavailable.waitForFunction(() => document.querySelector('#submit-status').textContent.includes('No valid root agent'));
  assert(await unavailable.locator('#submit-request').isDisabled());
  assert(await unavailable.locator('#root-agent').isDisabled());
  await unavailable.route('**/api/agents', route => route.fulfill({ status: 503,
    json: { error: 'Agent configuration is unavailable or invalid.' } }));
  await unavailable.reload();
  await unavailable.waitForFunction(() => document.querySelector('#submit-status').textContent.includes('Agent configuration'));
  assert(await unavailable.locator('#submit-request').isDisabled());
  await unavailable.close();
  const noJS = await browser.newPage({ javaScriptEnabled: false });
  await noJS.goto(origin);
  assert(await noJS.getByRole('button', { name: 'Submit Goal' }).isDisabled());
  assert.match(await noJS.locator('noscript').textContent(), /Enable JavaScript/);
  await noJS.close();
  const reference = await browser.newPage();
  const external = [];
  reference.on('request', request => {
    if (!request.url().startsWith('file:') && !request.url().startsWith('data:')) external.push(request.url());
  });
  await reference.goto(new URL('../docs/reference/dashboard-v1.html', import.meta.url).href);
  assert.equal(await reference.locator('script, link[rel="stylesheet"]').count(), 0);
  assert.equal(await reference.locator('#request-list article').count(), 3);
  assert.equal(await reference.locator('.floor-bar').count(), 9);
  assert.match(await reference.locator('#test-notice').textContent(), /STATIC DESIGN REFERENCE/);
  assert.equal(await reference.locator('button:enabled').count(), 0);
  assert.deepEqual(external, []); assert.deepEqual(errors, []);
  console.log('Request UI passed: durable busy intake, priority, provider capacity, cancellation, reload-safe retry identity, snapshot history, no polling/replay, escaping, mobile and keyboard.');
} finally {
  await browser?.close();
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await rm(config, { recursive: true, force: true });
}
