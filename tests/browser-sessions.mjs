// Browser check using synthetic Pi JSONL and no model calls.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { createAppServer } from '../source/server.ts';
import { SubmissionError } from '../source/backend/web-dispatch.ts';
import { entry, header, jsonl, marker, message, piSessionsFixture } from './helpers/pi-sessions.mjs';

const root = await mkdtemp(join(tmpdir(), 'refainery-browser-sessions-'));
process.env.REFAINERY_BIND = '0.0.0.0';
let browser, server;
try {
  const f = await piSessionsFixture(root);
  await appendFile(f.managed, jsonl(...Array.from({ length: 50 }, (_, i) =>
    message('assistant', `page-${i}`, i ? `page-${i - 1}` : 'new', `Page reply ${i}`))));
  const submissions = [];
  const queued = { request: { id: 'request-queued', prompt: 'Queued fixture goal', rootAgent: 'root', priority: 'background' }, status: 'queued' };
  let active = [queued];
  server = createAppServer({
    enabled: () => true, busy: () => true,
    activeRequests: () => active,
    cancel: async id => { assert.equal(id, queued.request.id); active = []; },
    requestStatus: () => ({ request: { id: 'request-fixture', prompt: 'Fixture goal' }, status: 'running' }),
    catalog: () => ({ rootAgent: 'root', agents: [{ id: 'root', name: 'Root' }, { id: 'alternate', name: 'Alternate' }] }),
    async submit(prompt, rootAgent, options) {
      submissions.push({ prompt, rootAgent, ...options });
      if (submissions.length === 1) throw new SubmissionError(503, 'Fixture: acknowledgment lost.');
      await writeFile(join(f.directory, 'created.jsonl'), jsonl(header('created'),
        { ...marker, data: { ...marker.data, sessionId: 'created', requestId: 'request-fixture' } },
        message('user', 'request', 'mark', prompt)));
      return { requestId: 'request-fixture', runId: null, status: 'queued' };
    },
  }, undefined, f.cache, f.sessions);
  server.listen(0, '0.0.0.0'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.REFAINERY_TEST_CHROMIUM, headless: true, args: ['--no-proxy-server'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole('heading', { name: 'Pi sessions', exact: true }).waitFor();
  const goals = page.getByRole('region', { name: 'Active Goals' });
  await goals.getByText('Queued fixture goal').waitFor();
  assert.equal(await page.locator('#sessions').getByText('Queued fixture goal').count(), 0);
  await goals.getByRole('button', { name: 'Cancel' }).click();
  await goals.getByText('Cancellation accepted.').waitFor();
  await goals.getByText('Queued fixture goal').waitFor({ state: 'detached' });
  const dialog = page.getByRole('dialog');
  const open = page.locator('#open-goal');
  await open.click();
  await dialog.getByLabel('Goal', { exact: true }).fill('Create a fixture session');
  await dialog.getByLabel('Root agent').selectOption('alternate');
  await dialog.getByLabel('Priority').selectOption('background');
  await dialog.getByRole('button', { name: 'Submit Goal' }).click();
  await dialog.getByText('Fixture: acknowledgment lost.').waitFor();
  await page.reload();
  await open.click();
  assert.equal(await dialog.getByLabel('Goal', { exact: true }).inputValue(), 'Create a fixture session');
  await dialog.getByRole('button', { name: 'Retry Submission' }).click();
  await page.getByRole('link', { name: 'Open session', exact: true }).click();
  await page.locator('#session-entries').getByText('Create a fixture session', { exact: true }).waitFor();
  assert.deepEqual(submissions[0], submissions[1]);
  assert.equal(submissions[1].priority, 'background');
  assert.equal(submissions[1].rootAgent, 'alternate');
  const list = page.locator('#sessions');
  await list.getByText('Desktop conversation').waitFor();
  await page.getByRole('checkbox', { name: 'Managed only' }).check();
  assert.equal(await list.getByText('Desktop conversation').count(), 0);
  await list.getByRole('link', { name: /Managed conversation/ }).click();
  await page.getByText('Latest reply', { exact: true }).waitFor();
  assert.equal(await page.getByText('Alternative reply', { exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.equal(await page.locator('#session-entries script').count(), 0);
  const future = page.locator('article').filter({ has: page.getByRole('heading', { name: 'unexpected_new_type' }) });
  await future.getByText('Entry JSON').click();
  await future.getByText(/Keep me verbatim/).waitFor();
  await page.getByRole('button', { name: 'Load more entries' }).click();
  await page.getByText('Page reply 49', { exact: true }).waitFor();
  const branch = page.getByRole('combobox', { name: 'Branch' });
  await branch.selectOption({ label: await branch.locator('option').filter({ hasText: '· old ·' }).textContent() });
  await page.getByText('Alternative reply', { exact: true }).waitFor();
  assert.equal(await page.getByText('Latest reply', { exact: true }).count(), 0);
  await appendFile(f.managed, jsonl(entry('session_info', 'new-title', 'page-49', { name: 'Live rename' })));
  await page.getByRole('button', { name: 'Refresh' }).click();
  await page.getByRole('heading', { name: 'Live rename' }).waitFor();
  await page.getByRole('checkbox', { name: 'Managed only' }).uncheck();
  await page.getByRole('searchbox').fill('desktop');
  assert.equal(await list.getByRole('link').count(), 1);
  assert.deepEqual(errors, []);
  console.log('Browser session checks passed.');
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
