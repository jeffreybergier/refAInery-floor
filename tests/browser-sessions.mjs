// Browser check using synthetic Pi JSONL and no model calls.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { createAppServer } from '../source/server.ts';
import { SubmissionError } from '../source/backend/web-dispatch.ts';
import { entry, header, jsonl, marker, message, piSessionsFixture, transcriptEntries } from './helpers/pi-sessions.mjs';

const root = await mkdtemp(join(tmpdir(), 'refainery-browser-sessions-'));
process.env.REFAINERY_BIND = '0.0.0.0';
let browser, server;
try {
  const f = await piSessionsFixture(root);
  await appendFile(f.managed, jsonl(...transcriptEntries(), ...Array.from({ length: 50 }, (_, i) =>
    message('assistant', `page-${i}`, i ? `page-${i - 1}` : 'saved', `Page reply ${i}`))));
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
  }, undefined, f.cache, f.sessions, f.state);
  server.listen(0, '0.0.0.0'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.REFAINERY_TEST_CHROMIUM, headless: true, args: ['--no-proxy-server'] });
  const page = await browser.newPage();
  const errors = [], external = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.url().startsWith('https://example.org')) external.push(request.url()); });
  await page.goto(origin);
  await page.getByRole('heading', { name: 'Pi sessions', exact: true }).waitFor();
  assert.equal(await page.locator('#session-entries').count(), 0);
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
  assert.match(new URL(page.url()).pathname, /^\/sessions\/[a-f0-9]{64}$/);
  await page.locator('#session-entries').getByText('Create a fixture session', { exact: true }).waitFor();
  assert.equal(await page.locator('#sessions, #open-goal').count(), 0);
  await page.getByRole('link', { name: '← All sessions' }).click();
  assert.deepEqual(submissions[0], submissions[1]);
  assert.equal(submissions[1].priority, 'background');
  assert.equal(submissions[1].rootAgent, 'alternate');
  const list = page.locator('#sessions');
  const row = name => list.locator('.session-row').filter({ has: page.getByRole('link', { name }) });
  const listStatus = page.locator('#list-status');
  await list.getByText('Desktop conversation').waitFor();
  // Every session starts unread except the one opened right after submission.
  assert.equal(await row(/Desktop conversation/).locator('.session-unread').count(), 1);
  assert.equal(await list.locator('.session-unread').count(), 2);
  assert.match(await listStatus.textContent(), /2 unread/);
  await page.getByRole('checkbox', { name: 'Unread only' }).check();
  assert.equal(await list.getByRole('link').count(), 2);
  await page.getByRole('checkbox', { name: 'Unread only' }).uncheck();
  await page.getByRole('checkbox', { name: 'Managed only' }).check();
  assert.equal(await list.getByText('Desktop conversation').count(), 0);
  assert.equal(await row(/Managed conversation/).locator('time[datetime]').count(), 1);
  const detail = await row(/Managed conversation/).getByRole('link').getAttribute('href');
  const trackedRequests = [];
  const trackNavigation = request => trackedRequests.push(`${request.method()} ${new URL(request.url()).pathname}`);
  page.on('request', trackNavigation);
  await row(/Managed conversation/).getByRole('link').click();
  await page.waitForFunction(pathname => location.pathname === pathname, detail);
  page.off('request', trackNavigation);
  assert.ok(trackedRequests.includes(`POST /api/pi-sessions/${detail.split('/').pop()}/read`));
  assert.equal(new URL(page.url()).pathname, detail);
  await page.getByText('Latest reply', { exact: true }).waitFor();
  const detailRequests = [];
  const trackRequest = request => detailRequests.push(new URL(request.url()).pathname);
  page.on('request', trackRequest);
  await page.reload();
  await page.getByRole('heading', { name: 'Managed conversation' }).waitFor();
  page.off('request', trackRequest);
  assert.ok(detailRequests.includes(`/api/pi-sessions/${detail.split('/').pop()}`));
  assert.ok(!detailRequests.includes('/api/pi-sessions'));
  assert.equal(await page.getByText('Alternative reply', { exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.equal(await page.locator('#session-entries script').count(), 0);
  const timeline = page.getByRole('region', { name: 'Transcript', exact: true });
  const tier = page.getByRole('combobox', { name: 'Detail tier' });
  const order = page.getByRole('combobox', { name: 'Order' });
  const alwaysErrors = page.getByRole('checkbox', { name: 'Always show errors' });
  const more = page.getByRole('button', { name: 'Load more entries' });
  await timeline.locator('strong', { hasText: 'Formatted reply' }).waitFor();
  await timeline.getByRole('table').waitFor();
  assert.deepEqual(external, []);
  assert.equal(await timeline.getByRole('link', { name: 'App link' }).count(), 0);
  assert.equal(await timeline.getByText('Activity arguments', { exact: false }).count(), 0);
  await more.click();
  await page.getByText('Page reply 49', { exact: true }).waitFor();

  const filtered = page.waitForResponse(r => new URL(r.url()).searchParams.get('tier') === '1' && r.url().includes('/api/pi-sessions/'));
  await tier.selectOption('1');
  assert.doesNotMatch(await (await filtered).text(), /Formatted reply|Thinking with|Activity arguments/);
  await timeline.getByText('Report was rejected').waitFor();
  assert.equal(await timeline.getByText('Formatted reply').count(), 0);
  await alwaysErrors.uncheck();
  await page.getByRole('status').getByText('2 entries shown').waitFor();
  assert.equal(await timeline.getByText('Report was rejected').count(), 0);
  assert.equal(await more.isVisible(), false);
  await tier.selectOption('3');
  await timeline.getByText(/Keep me verbatim/).waitFor();
  assert.equal(await timeline.locator('[data-kind="thinking"]').count(), 0);
  await tier.selectOption('4');
  await timeline.locator('em', { hasText: 'emphasis' }).waitFor();
  assert.equal(await timeline.locator('script').count(), 0);

  await order.selectOption('desc');
  await timeline.locator('article').first().getByText('Page reply 49').waitFor();
  await page.reload();
  await timeline.locator('article').first().getByText('Page reply 49').waitFor();
  assert.equal(await tier.inputValue(), '4');
  assert.equal(await order.inputValue(), 'desc');
  assert.equal(await alwaysErrors.isChecked(), false);
  await more.click();
  await timeline.getByRole('heading', { name: 'Submitted goal' }).waitFor();
  const branch = page.getByRole('combobox', { name: 'Branch' });
  await branch.selectOption({ label: await branch.locator('option').filter({ hasText: '· old ·' }).textContent() });
  await page.getByText('Alternative reply', { exact: true }).waitFor();
  assert.equal(await page.getByText('Latest reply', { exact: true }).count(), 0);
  await tier.selectOption('2');
  await timeline.getByText('Alternative reply', { exact: true }).waitFor();
  assert.equal(await timeline.getByText('Latest reply', { exact: true }).count(), 0);
  await appendFile(f.managed, jsonl(entry('session_info', 'new-title', 'page-49', { name: 'Live rename' })));
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByRole('heading', { name: 'Live rename' }).waitFor();
  await page.goBack();
  await page.getByRole('heading', { name: 'Pi sessions', exact: true }).waitFor();
  await page.getByRole('checkbox', { name: 'Managed only' }).uncheck();
  // Opening the managed session marked it read; the desktop one is still new.
  await row(/Live rename/).locator('.session-unread').waitFor({ state: 'detached' });
  await row(/Desktop conversation/).locator('.session-unread').waitFor();
  await page.getByRole('searchbox').fill('desktop');
  await list.getByText('Desktop conversation').waitFor();
  assert.equal(await list.getByRole('link').count(), 1);
  await list.getByRole('button', { name: 'Mark Desktop conversation as read' }).click();
  await row(/Desktop conversation/).locator('.session-unread').waitFor({ state: 'detached' });
  assert.equal(await row(/Desktop conversation/).getByRole('button').count(), 0);
  await page.waitForFunction(() => !document.querySelector('.session-unread'));
  await appendFile(f.desktop, jsonl(message('assistant', 'newer-reply', 'ask', 'A newer desktop reply')));
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await row(/Desktop conversation/).locator('.session-unread').waitFor();
  await page.getByRole('button', { name: 'Mark all read' }).click();
  await page.waitForFunction(() => !document.querySelector('.session-unread'));
  await page.locator('#mark-all-read').waitFor({ state: 'hidden' });
  await page.reload();
  await list.getByText('Desktop conversation').waitFor();
  assert.equal(await list.locator('.session-unread').count(), 0);
  await page.goto(`${origin}/#${detail.split('/').pop()}`);
  await page.waitForURL(`${origin}${detail}`);
  await page.getByRole('heading', { name: 'Live rename' }).waitFor();
  await page.setViewportSize({ width: 375, height: 812 });
  await timeline.getByText('Formatted reply').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.goto(`${origin}/sessions/${'0'.repeat(64)}`);
  await page.getByRole('status').getByText('Session not found.').waitFor();
  await page.getByRole('link', { name: '← All sessions' }).click();
  await list.getByRole('link', { name: /Live rename/ }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
  console.log('Browser session checks passed.');
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
