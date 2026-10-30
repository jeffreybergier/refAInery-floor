// Offline UI smoke checks only; no dispatch, credentials or model calls.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { createAppServer } from '../source/server.ts';

const server = createAppServer();
let browser;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const errors = [], requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => requests.push(request));
  await page.goto(origin);
  assert.equal(await page.locator('textarea').count(), 1);
  assert.equal(await page.getByRole('button').count(), 1);
  assert.equal(await page.locator('header .brand-mark').textContent(), 'r/');
  const prompt = page.getByRole('textbox', { name: 'Request', exact: true });
  const submit = page.getByRole('button', { name: 'Submit', exact: true });
  await submit.click();
  assert.equal(await prompt.evaluate(element => element.validity.valueMissing), true);
  await prompt.fill('   ');
  await submit.click();
  assert.equal(await prompt.evaluate(element => element.validity.customError), true);
  const text = '  <script>window.pwned = true</script>\nKeep my request.  ';
  await prompt.fill(text);
  const requestCount = requests.length;
  await submit.click();
  assert.match(await page.getByRole('status').textContent(), /Not submitted: web submission is not connected/);
  assert.equal(await prompt.inputValue(), text);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.equal(page.url(), origin + '/');
  await page.waitForTimeout(2200); // No leftover dashboard polling.
  assert.equal(requests.length, requestCount);
  assert(requests.every(request => request.method() === 'GET' && !request.url().includes('/api/')));
  await prompt.fill('Changed request');
  assert.equal(await page.getByRole('status').isVisible(), false);
  await prompt.focus();
  await page.keyboard.press('Tab');
  assert.equal(await submit.evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('Enter');
  assert.equal(await page.getByRole('status').isVisible(), true);
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert(await prompt.isVisible());
    assert(await submit.isVisible());
  }
  const noJS = await browser.newPage({ javaScriptEnabled: false });
  await noJS.goto(origin);
  assert(await noJS.getByRole('button', { name: 'Submit' }).isDisabled());
  assert.match(await noJS.locator('noscript').textContent(), /not connected/);
  await noJS.close();

  // The reference must work from disk without application assets or services.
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
  assert.equal(await reference.locator('body').evaluate(element => getComputedStyle(element).color), 'rgb(240, 235, 228)');
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
  console.log('Launch UI passed: minimal form, honest no-dispatch feedback, keyboard/mobile/no-JS behavior, no polling, and standalone V1 reference.');
} finally {
  await browser?.close();
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}
