// Browser check using synthetic Pi JSONL and no model calls.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { createAppServer } from '../source/server.ts';
import { OpenRouterPricing } from '../source/backend/openrouter-baseline.ts';
import { SubmissionError } from '../source/backend/web-dispatch.ts';
import { entry, header, jsonl, marker, message, piSessionsFixture, sampleUsage, transcriptEntries } from './helpers/pi-sessions.mjs';

import { delegationFixture, fixtureResponse } from './helpers/session-rollup.mjs';

const root = await mkdtemp(join(tmpdir(), 'refainery-browser-sessions-'));
process.env.REFAINERY_BIND = '0.0.0.0';
let browser, server;
try {
  const f = await piSessionsFixture(root);
  const [mixed, ...events] = transcriptEntries();
  Object.assign(mixed.message, { usage: { ...sampleUsage, imageOutput: 0 }, durationMs: 2750 });
  mixed.message.content[1].text += '\n\nExtra preview paragraph.'.repeat(12) + '\n\n[End of reply](https://example.org/end)';
  events[0].message.content[0].text += '\nMore tool output.'.repeat(30);
  const thinking = entry('message', 'thinking-only', 'saved', { message: { role: 'assistant', provider: 'fixture', model: 'thinker',
    content: [{ type: 'thinking', thinking: 'Only thinking' }], usage: { input: 77, output: 10 } } });
  await appendFile(f.managed, jsonl(mixed, ...events, thinking, ...Array.from({ length: 50 }, (_, i) =>
    message('assistant', `page-${i}`, i ? `page-${i - 1}` : 'thinking-only', `Page reply ${i}`))));
  const submissions = [];
  const queued = { request: { id: 'request-queued', prompt: 'Queued fixture goal', rootAgent: 'root', priority: 'background' }, status: 'queued' };
  let active = [queued], workflow;
  server = createAppServer({
    enabled: () => true, busy: () => true,
    followupPi: () => ({ executable: '/no-model-calls-in-browser-test' }),
    activeRequests: () => active,
    workflow: id => workflow?.runId === id ? workflow : undefined,
    cancel: async id => { assert.equal(id, queued.request.id); active = []; },
    requestStatus: id => id === 'request-rollup-fixture' && workflow?.status === 'completed'
      ? { request: { rootAgent: 'root', receivedAt: '2026-11-29T07:04:00Z' }, updatedAt: '2026-11-29T16:00:00Z', status: 'completed' }
      : { request: { id: 'request-fixture', prompt: 'Fixture goal' }, status: 'running' },
    catalog: () => ({ rootAgent: 'root', agents: [{ id: 'root', name: 'Root' }, { id: 'alternate', name: 'Alternate' }] }),
    async submit(prompt, rootAgent, options) {
      submissions.push({ prompt, rootAgent, ...options });
      if (submissions.length === 1) throw new SubmissionError(503, 'Fixture: acknowledgment lost.');
      await writeFile(join(f.directory, 'created.jsonl'), jsonl(header('created'),
        { ...marker, data: { ...marker.data, sessionId: 'created', requestId: 'request-fixture' } },
        message('user', 'request', 'mark', prompt)));
      return { requestId: 'request-fixture', runId: null, status: 'queued' };
    },
  }, undefined, f.cache, f.sessions, f.state, new OpenRouterPricing(async () => Response.json({ data: [
    { id: 'fixture/test-model', pricing: { prompt: '0.000001', completion: '0.000002', input_cache_read: '0.0000001', input_cache_write: '0.000001', input_cache_write_1h: '0.000002' } },
  ] })));
  server.listen(0, '0.0.0.0'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.REFAINERY_TEST_CHROMIUM, headless: true, args: ['--no-proxy-server'] });
  const page = await browser.newPage();
  const errors = [], external = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.url().startsWith('https://example.org')) external.push(request.url()); });
  await page.goto(origin);
  await page.getByRole('heading', { name: 'Pi sessions', exact: true }).waitFor();
  await page.locator('#sessions').getByText('Managed conversation').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Managed runs' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#sessions').getByText('Desktop conversation').count(), 0);
  assert.equal(await page.locator('#session-entries').count(), 0);
  const goals = page.getByRole('region', { name: 'Active Goals' });
  await goals.getByText('Queued fixture goal').waitFor();
  assert.equal(await page.locator('#sessions').getByText('Queued fixture goal').count(), 0);
  // @relation(RF-SWT-FLOOR-133, scope=line, role=Test)
  await goals.getByRole('button', { name: 'Cancel' }).click();
  await goals.getByText('Cancellation accepted.').waitFor();
  await goals.getByText('Queued fixture goal').waitFor({ state: 'detached' });
  const dialog = page.getByRole('dialog');
  const open = page.locator('#open-goal');
  await open.click();
  await dialog.getByLabel('Goal', { exact: true }).fill('Create a fixture session');
  await dialog.getByLabel('Root agent').selectOption('alternate');
  await dialog.getByLabel('Priority').selectOption('background');
  const goalSubmit = dialog.getByRole('button', { name: 'Submit Goal' });
  const buttonStyle = button => button.evaluate(el => {
    const css = getComputedStyle(el);
    return [el.getBoundingClientRect().height, css.getPropertyValue('--bs-btn-bg'), css.paddingInline, css.fontSize, css.borderRadius];
  });
  const goalButtonStyle = await buttonStyle(goalSubmit);
  await goalSubmit.click();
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
  // @relation(RF-SWT-FLOOR-132, scope=line, role=Test)
  assert.deepEqual(submissions[0], submissions[1]);
  assert.equal(submissions[1].priority, 'background');
  assert.equal(submissions[1].rootAgent, 'alternate');
  const list = page.locator('#sessions');
  const row = name => list.locator('.session-row').filter({ has: page.getByRole('link', { name }) });
  const listStatus = page.locator('#list-status');
  await page.getByRole('button', { name: 'All', exact: true }).click();
  await list.getByText('Desktop conversation').waitFor();
  // Every session starts unread except the one opened right after submission.
  assert.equal(await row(/Desktop conversation/).locator('.session-unread').count(), 1);
  assert.equal(await list.locator('.session-unread').count(), 2);
  assert.match(await listStatus.textContent(), /2 unread/);
  await page.getByRole('checkbox', { name: 'Unread only' }).check();
  assert.equal(await list.getByRole('link').count(), 2);
  await page.getByRole('checkbox', { name: 'Unread only' }).uncheck();
  await page.getByRole('button', { name: 'Managed runs' }).click();
  assert.equal(await list.getByText('Desktop conversation').count(), 0);
  assert.equal(await row(/Managed conversation/).locator('time[datetime]').count(), 1);
  const detail = await row(/Managed conversation/).getByRole('link').getAttribute('href');
  // @relation(RF-SWT-FLOOR-121, scope=range_start, role=Test)
  const markOnOpen = page.waitForRequest(request => request.method() === 'POST' &&
    new URL(request.url()).pathname === `/api/pi-sessions/${detail.split('/').pop()}/read`);
  await row(/Managed conversation/).getByRole('link').click();
  await page.waitForFunction(pathname => location.pathname === pathname, detail);
  await markOnOpen;
  assert.equal(new URL(page.url()).pathname, detail);
  await page.getByText('Latest reply', { exact: true }).waitFor();
  // @relation(RF-SWT-FLOOR-121, scope=range_end)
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
  // @relation(RF-SWT-FLOOR-119, scope=range_start, role=Test)
  const stats = page.getByRole('region', { name: 'Session Statistics' });
  const headline = stats.locator('#statistics-headline');
  await headline.getByText('Reported cost · 1 of 57 records').waitFor();
  assert.deepEqual(await headline.locator('dt').allTextContents(), ['Recorded Span', 'Total Cost', 'OpenRouter Baseline']);
  const baselineCard = headline.locator('.statistics-kpi').filter({ hasText: 'OpenRouter Baseline' });
  await baselineCard.getByText('$0.01', { exact: true }).waitFor();
  await baselineCard.getByText('Estimated price if run on OpenRouter', { exact: true }).waitFor();
  assert.match(await baselineCard.getAttribute('title'), /Partial · 1 of 57 saved usage records priced/);
  const activityChart = stats.getByRole('img', { name: /^Saved activity per/ });
  await activityChart.waitFor();
  // @relation(RF-SWT-FLOOR-118, scope=line, role=Test)
  assert.match(await activityChart.locator('g title').first().textContent(), /Assistant Responses: 57.*Tool Errors: 1/);
  // @relation(RF-SWT-FLOOR-118, scope=line, role=Test)
  assert.equal(await activityChart.locator('.statistics-rose').count(), 1);
  const tokenMix = stats.getByRole('figure', { name: 'Tokens' });
  assert.equal(await tokenMix.locator('circle.statistics-stroke').count(), 3);
  assert.deepEqual(await tokenMix.locator('.statistics-mix-legend .statistics-key').allTextContents(), ['Uncached Input', 'Output', 'Reasoning']);
  assert.equal(await tokenMix.getByText('The donut shows uncached input only', { exact: false }).count(), 0);
  await tokenMix.getByText(/4,297 ·/).waitFor();
  await tokenMix.getByText('Total Input Tokens', { exact: true }).waitFor();
  await tokenMix.getByText('22,317 · partial', { exact: true }).waitFor();
  await tokenMix.getByText(/540 ·/).waitFor();
  await tokenMix.getByText(/370 ·/).waitFor();
  await tokenMix.getByText('Input Token Cache Rate', { exact: true }).waitFor();
  await tokenMix.getByText('80.9% · 1 of 57 records', { exact: true }).waitFor();
  assert.ok(await stats.evaluate(node => node.compareDocumentPosition(document.querySelector('.transcript-controls')) & Node.DOCUMENT_POSITION_FOLLOWING));
  await stats.getByRole('heading', { name: 'Activity Over Time', exact: true }).waitFor();
  await stats.getByText('Exact Figures and Breakdowns', { exact: true }).click();
  await stats.getByText('By Provider and Model', { exact: true }).click();
  await stats.getByRole('heading', { name: 'fixture / test-model' }).waitFor();
  await stats.getByText('By Tool', { exact: true }).click();
  await stats.getByText('fixture_tool', { exact: true }).waitFor();
  await stats.getByText('Exact Figures and Breakdowns', { exact: true }).click();
  // @relation(RF-SWT-FLOOR-119, scope=range_end)
  const timeline = page.getByRole('region', { name: 'Transcript', exact: true });
  const tier = page.getByRole('combobox', { name: 'Detail tier' });
  const order = page.getByRole('combobox', { name: 'Order' });
  const alwaysErrors = page.getByRole('checkbox', { name: 'Always show errors' });
  const alwaysUsage = page.getByRole('checkbox', { name: 'Always show usage' });
  const more = page.getByRole('button', { name: 'Load more entries' });
  const mixedGroup = timeline.locator('.transcript-scope').filter({ hasText: 'Formatted reply' });
  const kinds = group => group.locator(':scope > *').evaluateAll(nodes => nodes.map(node =>
    node.classList.contains('transcript-scope-messages') ? Array.from(node.children, card => card.dataset.kind) : node.dataset.kind));
  const usageCards = timeline.locator('[data-kind="usage"]');
  await timeline.locator('strong', { hasText: 'Formatted reply' }).waitFor();
  // The reply is addressed on its own: at tier 2 it carries no usage card, so it is
  // not wrapped in a usage group.
  const longReply = timeline.locator('article[data-kind="answer"]').filter({ hasText: 'Formatted reply' });
  const preview = longReply.locator('.transcript-preview');
  // @relation(RF-SWT-FLOOR-111, scope=range_start, role=Test)
  const expand = longReply.getByRole('button', { name: 'Show more', exact: true });
  const collapse = longReply.getByRole('button', { name: 'Show less', exact: true });
  await expand.waitFor();
  assert.equal(await expand.getAttribute('aria-controls'), await preview.getAttribute('id'));
  assert.equal(await expand.getAttribute('aria-expanded'), 'false');
  const compactHeight = (await preview.boundingBox()).height;
  assert.equal(compactHeight, await page.evaluate(() => 10 * parseFloat(getComputedStyle(document.documentElement).fontSize)));
  assert.equal(await timeline.locator('article').filter({ hasText: 'Latest reply' }).getByRole('button').count(), 0);
  await expand.press('Space');
  assert.equal(await collapse.getAttribute('aria-expanded'), 'true');
  assert.ok((await preview.boundingBox()).height > compactHeight);
  await collapse.click();
  assert.equal((await preview.boundingBox()).height, compactHeight);
  await longReply.getByRole('link', { name: 'End of reply' }).focus();
  assert.equal(await collapse.getAttribute('aria-expanded'), 'true');
  // @relation(RF-SWT-FLOOR-111, scope=range_end)
  // @relation(RF-SWT-FLOOR-111, scope=range_start, role=Test)
  assert.equal(await alwaysUsage.isChecked(), false);
  // Model usage is tier 3 information: the conversation tier shows the reply alone,
  // with no usage card and therefore no usage group around it.
  assert.equal(await usageCards.count(), 0);
  assert.equal(await timeline.locator('.transcript-scope').count(), 0);
  const usageHasRoundedOutline = cards => cards.evaluateAll(nodes => nodes.every(node => {
    const style = getComputedStyle(node);
    return ['Top', 'Right', 'Bottom', 'Left'].every(side =>
      style[`border${side}Color`] === 'rgb(64, 89, 111)' && style[`border${side}Style`] === 'solid') &&
      ['TopLeft', 'TopRight', 'BottomLeft', 'BottomRight'].every(corner => parseFloat(style[`border${corner}Radius`]) > 0);
  }));
  await longReply.getByRole('table').getByRole('columnheader', { name: 'Result' }).waitFor();
  // @relation(RF-SWT-FLOOR-111, scope=range_end)
  const pastedTable = timeline.locator('table.transcript-box-table');
  await pastedTable.getByRole('columnheader', { name: 'Record' }).waitFor();
  const wrappedCell = pastedTable.getByRole('cell', { name: /literal/ });
  // @relation(RF-SWT-FLOOR-111, scope=line, role=Test)
  assert.equal(await wrappedCell.textContent(), 'Ready\n<b>literal</b>');
  assert.equal(await wrappedCell.evaluate(cell => getComputedStyle(cell).whiteSpace), 'pre-line');
  assert.deepEqual(external, []);
  assert.equal(await timeline.getByRole('link', { name: 'App link' }).count(), 0);
  assert.equal(await timeline.getByText('Activity arguments', { exact: false }).count(), 0);
  // @relation(RF-SWT-FLOOR-114, scope=range_start, role=Test)
  const existingCard = await longReply.elementHandle();
  await appendFile(f.managed, jsonl(message('assistant', 'live-reply', 'page-49', 'Saved live reply')));
  const liveTail = page.getByRole('region', { name: 'Live entries after unloaded history' });
  await liveTail.getByText('Saved live reply', { exact: true }).waitFor();
  // @relation(RF-SWT-FLOOR-120, scope=line, role=Test)
  await headline.getByText('Reported cost · 1 of 58 records').waitFor();
  assert.match(await activityChart.locator('g title').first().textContent(), /Assistant Responses: 58/);
  await page.getByRole('button', { name: 'New messages' }).waitFor();
  // @relation(RF-SWT-FLOOR-115, scope=line, role=Test)
  assert.equal(await existingCard.evaluate(node => node.isConnected), true);
  assert.equal(await collapse.getAttribute('aria-expanded'), 'true');
  await more.click();
  await timeline.getByText('Page reply 49', { exact: true }).waitFor();
  await timeline.getByText('Saved live reply', { exact: true }).waitFor();
  assert.equal(await liveTail.isVisible(), false);
  assert.equal(await timeline.getByText('Saved live reply', { exact: true }).count(), 1);

  const filtered = page.waitForResponse(r => new URL(r.url()).searchParams.get('tier') === '1' && r.url().includes('/api/pi-sessions/'));
  // @relation(RF-SWT-FLOOR-114, scope=range_end)
  await tier.selectOption('1');
  assert.doesNotMatch(await (await filtered).text(), /Formatted reply|Thinking with|Activity arguments/);
  await timeline.getByText('Report was rejected').waitFor();
  // @relation(RF-SWT-FLOOR-113, scope=range_start, role=Test)
  assert.equal(await timeline.getByText('Formatted reply').count(), 0);
  await alwaysErrors.uncheck();
  await page.getByRole('status').getByText('2 entries shown').waitFor();
  assert.equal(await timeline.getByText('Report was rejected').count(), 0);
  assert.equal(await more.isVisible(), false);
  await alwaysUsage.check();
  // @relation(RF-SWT-FLOOR-113, scope=range_end)
  await page.getByRole('status').getByText('4 entries shown').waitFor();
  assert.equal(await usageCards.count(), 2);
  assert.equal(await timeline.locator('.transcript-scope').count(), 0);
  assert.ok(await usageHasRoundedOutline(usageCards));
  assert.equal(await timeline.getByText('Only thinking').count(), 0);
  assert.equal(await timeline.getByText('Report was rejected').count(), 0);
  await alwaysUsage.uncheck();
  await page.getByRole('status').getByText('2 entries shown').waitFor();
  await tier.selectOption('3');
  await timeline.getByText(/Keep me verbatim/).waitFor();
  const toolOutput = timeline.locator('[data-kind="result"]').filter({ hasText: 'Successful tool output' });
  // @relation(RF-SWT-FLOOR-111, scope=line, role=Test)
  await toolOutput.getByRole('button', { name: 'Show more', exact: true }).click();
  assert.ok((await toolOutput.locator('pre').boundingBox()).height > 2 * compactHeight);
  assert.equal(await toolOutput.locator('pre').evaluate(node => node.scrollHeight <= node.clientHeight), true);
  assert.equal(await timeline.locator('[data-kind="thinking"]').count(), 0);
  // The reply's model usage reaches tier 3, where the reply also shows its tool call.
  assert.equal(await usageCards.count(), 1);
  assert.deepEqual(await kinds(mixedGroup), [['answer', 'call'], 'usage']);
  assert.ok(await usageHasRoundedOutline(usageCards));
  await mixedGroup.getByText('2 linked cards', { exact: true }).waitFor();
  assert.equal(await mixedGroup.locator('article [data-kind="usage"]').count(), 0);
  await mixedGroup.getByText('Reported cost').waitFor();
  await mixedGroup.getByText('2.75 s').waitFor();
  await mixedGroup.getByText('Breakdown', { exact: true }).click();
  assert.equal(await mixedGroup.getByText('Reasoning (in output)').isVisible(), true);
  await tier.selectOption('4');
  // @relation(RF-SWT-FLOOR-111, scope=range_start, role=Test)
  await timeline.locator('em', { hasText: 'emphasis' }).waitFor();
  assert.equal(await usageCards.count(), 2);
  assert.deepEqual(await kinds(mixedGroup), [['thinking', 'answer', 'call', 'thinking'], 'usage']);
  await mixedGroup.getByText('4 linked cards', { exact: true }).waitFor();
  const linkedSources = await mixedGroup.locator('article .transcript-source').allTextContents();
  assert.ok(linkedSources.every(source => source === linkedSources[0] && /^#\d+$/.test(source)));
  assert.ok((await mixedGroup.locator('.transcript-usage .transcript-source').textContent()).endsWith(linkedSources[0]));
  assert.equal(await timeline.locator('script').count(), 0);

  // @relation(RF-SWT-FLOOR-111, scope=range_end)
  await alwaysUsage.check();
  // @relation(RF-SWT-FLOOR-112, scope=range_start, role=Test)
  await order.selectOption('desc');
  await timeline.locator('article').first().getByText('Saved live reply').waitFor();
  await page.reload();
  await timeline.locator('article').first().getByText('Saved live reply').waitFor();
  const latestCard = await timeline.locator('article').first().elementHandle();
  // @relation(RF-SWT-FLOOR-114, scope=range_start, role=Test)
  await appendFile(f.managed, jsonl(message('assistant', 'live-newest', 'live-reply', 'Newest saved reply')));
  await timeline.locator('article').first().getByText('Newest saved reply').waitFor();
  assert.equal(await latestCard.evaluate(node => node.isConnected), true);
  assert.equal(await tier.inputValue(), '4');
  // @relation(RF-SWT-FLOOR-114, scope=range_end)
  assert.equal(await order.inputValue(), 'desc');
  assert.equal(await alwaysErrors.isChecked(), false);
  assert.equal(await alwaysUsage.isChecked(), true);
  // @relation(RF-SWT-FLOOR-115, scope=range_start, role=Test)
  const heldCard = await timeline.locator('article').nth(3).elementHandle();
  await page.evaluate(() => {
    const selection = getSelection();
    selection.removeAllRanges();
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('#session-entries > article:nth-child(4) h2'));
    selection.addRange(range);
  });
  await heldCard.evaluate(node => window.scrollBy(0, node.getBoundingClientRect().top - 120));
  assert.equal(await page.evaluate(() => document.querySelector('#session-entries > article').getBoundingClientRect().top < 0), true);
  const heldTop = await heldCard.evaluate(node => node.getBoundingClientRect().top);
  const scrollBefore = await page.evaluate(() => window.scrollY);
  await appendFile(f.managed, jsonl(message('assistant', 'desc-held', 'live-newest', 'Held newest reply')));
  await timeline.locator('article').first().getByText('Held newest reply', { exact: true }).waitFor();
  const inserted = await page.evaluate(() => document.querySelector('#session-entries > *').getBoundingClientRect().height);
  const heldAfter = await heldCard.evaluate(node => node.getBoundingClientRect().top);
  const scrolled = await page.evaluate(() => window.scrollY) - scrollBefore;
  // Without compensation the reader would drop by the whole inserted card.
  assert.ok(Math.abs(heldAfter - heldTop) < inserted / 2, `reading position moved ${heldAfter - heldTop}px for a ${inserted}px card`);
  assert.ok(scrolled > inserted / 2, `scroll did not compensate (${scrolled}px for a ${inserted}px card)`);
  const held = page.getByRole('button', { name: 'New messages' });
  assert.equal(await held.isVisible(), true);
  await page.evaluate(() => getSelection().removeAllRanges());
  await held.click();
  assert.equal(await held.isVisible(), false);
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.includes('Held newest reply')), true);
  // @relation(RF-SWT-FLOOR-115, scope=range_end)
  const olderShown = await timeline.evaluate(node => node.children.length);
  await more.focus();
  await more.click();
  // @relation(RF-SWT-FLOOR-112, scope=range_end)
  // @relation(RF-SWT-FLOOR-113, scope=range_start, role=Test)
  await timeline.getByRole('heading', { name: 'Submitted goal' }).waitFor();
  assert.equal(await timeline.evaluate((node, shown) => node.children[shown] === document.activeElement, olderShown), true);
  assert.deepEqual(await kinds(mixedGroup), ['usage', ['thinking', 'answer', 'call', 'thinking']]);
  const branch = page.getByRole('combobox', { name: 'Branch' });
  // @relation(RF-SWT-FLOOR-113, scope=range_end)
  // @relation(RF-SWT-FLOOR-112, scope=range_start, role=Test)
  await branch.selectOption({ label: await branch.locator('option').filter({ hasText: '· old ·' }).textContent() });
  await page.getByText('Alternative reply', { exact: true }).waitFor();
  // @relation(RF-SWT-FLOOR-120, scope=line, role=Test)
  await headline.getByText('Reported cost · 1 of 60 records').waitFor();
  assert.equal(await page.getByText('Latest reply', { exact: true }).count(), 0);
  await tier.selectOption('2');
  // @relation(RF-SWT-FLOOR-112, scope=range_end)
  await timeline.getByText('Alternative reply', { exact: true }).waitFor();
  assert.equal(await timeline.getByText('Latest reply', { exact: true }).count(), 0);
  await appendFile(f.managed, jsonl(entry('session_info', 'new-title', 'live-newest', { name: 'Live rename' })));
  // @relation(RF-SWT-FLOOR-114, scope=line, role=Test)
  await page.getByRole('heading', { name: 'Live rename' }).waitFor();
  assert.equal(await timeline.getByText('Alternative reply').count(), 1);
  assert.equal(await timeline.getByText('Newest saved reply').count(), 0);
  // Manual refresh still follows latest and marks the viewed revision read.
  // @relation(RF-SWT-FLOOR-121, scope=range_start, role=Test)
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await timeline.getByText('Newest saved reply').waitFor();
  // @relation(RF-SWT-FLOOR-115, scope=line, role=Test)
  assert.equal(await page.getByRole('button', { name: 'New messages' }).isVisible(), false);
  await page.locator('#session-header .session-unread').waitFor({ state: 'detached' });
  // @relation(RF-SWT-FLOOR-121, scope=range_end)
  await page.goBack();
  await page.getByRole('heading', { name: 'Pi sessions', exact: true }).waitFor();
  await page.getByRole('button', { name: 'All', exact: true }).click();
  // Opening the managed session marked it read; the desktop one is still new.
  await row(/Live rename/).locator('.session-unread').waitFor({ state: 'detached' });
  await row(/Desktop conversation/).locator('.session-unread').waitFor();
  await page.getByRole('searchbox').fill('desktop');
  await list.getByText('Desktop conversation').waitFor();
  assert.equal(await list.getByRole('link').count(), 1);
  // @relation(RF-SWT-FLOOR-131, scope=line, role=Test)
  await list.getByRole('button', { name: 'Mark Desktop conversation as read' }).click();
  await row(/Desktop conversation/).locator('.session-unread').waitFor({ state: 'detached' });
  assert.equal(await row(/Desktop conversation/).getByRole('button').count(), 0);
  await page.waitForFunction(() => !document.querySelector('.session-unread'));
  await page.getByRole('searchbox').fill('');
  const managedLink = row(/Live rename/).getByRole('link');
  const originalLink = await managedLink.elementHandle();
  await managedLink.focus();
  await appendFile(f.desktop, jsonl(message('assistant', 'newer-reply', 'ask', 'A newer desktop reply')));
  await row(/Desktop conversation/).locator('.session-unread').waitFor();
  assert.equal(await originalLink.evaluate(node => node === document.activeElement), true);
  // @relation(RF-SWT-FLOOR-131, scope=line, role=Test)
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
  // @relation(RF-SWT-FLOOR-116, scope=line, role=Test)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.goto(`${origin}/sessions/${'0'.repeat(64)}`);
  await page.getByRole('status').getByText('Session not found.').waitFor();
  await page.getByRole('link', { name: '← All sessions' }).click();
  await list.getByRole('link', { name: /Live rename/ }).waitFor();
  // @relation(RF-SWT-FLOOR-116, scope=line, role=Test)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const desktopLink = row(/Desktop conversation/).getByRole('link');
  const desktopURL = await desktopLink.getAttribute('href');
  await desktopLink.click();
  // @relation(RF-SWT-FLOOR-110, scope=range_start, role=Test)
  const composer = page.locator('#session-followup');
  const prompt = page.getByRole('textbox', { name: 'Send a follow-up' });
  const send = composer.getByRole('button', { name: 'Submit Reply', exact: true });
  await prompt.waitFor();
  assert.equal(await send.isDisabled(), true);
  const precedes = (a, b) => page.evaluate(([a, b]) => !!(document.querySelector(a).compareDocumentPosition(document.querySelector(b)) &
    Node.DOCUMENT_POSITION_FOLLOWING), [a, b]);
  await order.selectOption('asc');
  assert.ok(await precedes('#session-live-entries', '#session-followup'));
  const draft = '@literal\nSecond line.';
  await prompt.fill(draft);
  await order.selectOption('desc');
  assert.ok(await precedes('#session-followup', '#session-entries'));
  assert.equal(await prompt.inputValue(), draft);
  assert.equal(await send.isEnabled(), true);
  // @relation(RF-SWT-FLOOR-110, scope=range_end)
  let attempts = 0;
  let releaseSend;
  const sendHeld = new Promise(resolve => { releaseSend = resolve; });
  await page.route(`**/api/pi-sessions/${desktopURL.split('/').pop()}/prompt`, async route => {
    assert.deepEqual(route.request().postDataJSON(), { prompt: draft });
    if (++attempts === 1) {
      await sendHeld;
      await route.fulfill({ status: 503, json: { error: 'Fixture failed to start.' } });
    } else await route.fulfill({ status: 202, json: { accepted: true } });
  });
  // @relation(RF-SWT-FLOOR-116, scope=range_start, role=Test)
  // Measure both in the same frame; the filter refresh can move the whole form.
  const [promptBox, sendBox] = await composer.evaluate(form =>
    ['#followup-prompt', '#followup-send'].map(selector => form.querySelector(selector).getBoundingClientRect().toJSON()));
  assert.ok(promptBox.x + promptBox.width <= sendBox.x);
  assert.equal(promptBox.y, sendBox.y);
  assert.equal(promptBox.height, sendBox.height);
  assert.deepEqual(await buttonStyle(send), goalButtonStyle);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  // @relation(RF-SWT-FLOOR-116, scope=range_end)
  // @relation(RF-SWT-FLOOR-110, scope=range_start, role=Test)
  const firstSend = send.click();
  await composer.getByText('Sending…').waitFor();
  assert.equal(await send.isDisabled(), true);
  releaseSend();
  await firstSend;
  await composer.getByText('Fixture failed to start.').waitFor();
  assert.equal(await prompt.inputValue(), draft);
  await send.click();
  await page.waitForFunction(() => document.querySelector('#followup-prompt').value === '');
  await appendFile(f.desktop, jsonl(message('assistant', 'composer-reply', 'newer-reply', 'Saved composer reply')));
  await timeline.getByText('Saved composer reply').waitFor();
  // @relation(RF-SWT-FLOOR-110, scope=range_end)
  // @relation(RF-SWT-FLOOR-110, scope=range_start, role=Test)
  await page.goto(`${origin}${desktopURL}?tip=3`);
  await timeline.getByText('Desktop conversation', { exact: true }).waitFor();
  assert.equal(await composer.isVisible(), false);
  assert.equal(await page.evaluate(() => document.querySelector('#branch-tip').value), '3');
  assert.equal(await composer.evaluate(form => form.hidden), true);
  await page.goto(`${origin}${detail}`);
  await timeline.getByText('Formatted reply').waitFor();
  assert.equal(await composer.isVisible(), false);
  // @relation(RF-SWT-FLOOR-110, scope=range_end)
  // Exercise lifecycle signals explicitly: headless tabs don't necessarily
  // hide when another tab is opened. Observe the actual server-side SSE close.
  // @relation(RF-SWT-FLOOR-134, scope=range_start, role=Test)
  let eventResponse;
  const eventPath = '/api/pi-sessions/events';
  server.prependListener('request', (request, response) => {
    if (new URL(request.url, origin).pathname === eventPath) eventResponse = response;
  });
  const nextStream = () => page.waitForResponse(response => new URL(response.url()).pathname === eventPath);
  const setHidden = hidden => page.evaluate(hidden => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

  let opening = nextStream();
  await page.goto(origin);
  await opening;
  let closing = once(eventResponse, 'close');
  await setHidden(true);
  await closing;
  await appendFile(f.desktop, jsonl(entry('session_info', 'hidden-name', 'composer-reply', { name: 'Renamed while hidden' })));
  assert.equal(await list.getByText('Renamed while hidden').count(), 0);
  opening = nextStream();
  await setHidden(false);
  await opening;
  await list.getByText('Renamed while hidden').waitFor();

  opening = nextStream();
  await page.goto(`${origin}${desktopURL}`);
  await opening;
  await timeline.getByText('Saved composer reply').waitFor();
  closing = once(eventResponse, 'close');
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await closing;
  await appendFile(f.desktop, jsonl(message('assistant', 'hidden-reply', 'composer-reply', 'Saved while away')));
  assert.equal(await timeline.getByText('Saved while away').count(), 0);
  opening = nextStream();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await opening;
  await timeline.getByText('Saved while away').waitFor();
  // @relation(RF-SWT-FLOOR-134, scope=range_end)
  assert.equal(await page.getByLabel('Statistics Scope').isVisible(), false);

  const rollup = await delegationFixture(f.directory);
  workflow = rollup.workflow;
  const { sessions } = await fetch(`${origin}/api/pi-sessions`).then(r => r.json());
  const rootKey = sessions.find(session => session.sessionId === 'rollup-root').key;
  const childKey = sessions.find(session => session.sessionId === 'rollup-child').key;
  const childrenFetched = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === `/api/pi-sessions/${childKey}`) childrenFetched.push(request.url());
  });
  rollup.workflow.agents[0].result = { status: 'complete', report: '## **Indexed** the saved sessions.' };
  await page.goto(origin);
  const scopeButton = name => page.getByRole('button', { name, exact: true });
  const goal = row(/Investigate the session index/);
  await scopeButton('Managed runs').click();
  await goal.getByText('Outcome: Indexed the saved sessions.').waitFor();
  await goal.getByText('0/3 subagents completed · 3 active').waitFor();
  assert.equal(await list.getByRole('link', { name: 'Inspect the index' }).count(), 0);
  const find = page.getByRole('searchbox');
  await find.fill('Inspect the index');
  await list.getByRole('link', { name: 'Inspect the index' }).waitFor();
  assert.equal(await goal.count(), 1);
  await goal.getByText('0/3 subagents completed · 3 active').waitFor();
  await find.fill('');
  await goal.getByRole('button', { name: 'Show transcripts' }).click();
  await find.fill('indexed the saved');
  await goal.waitFor();
  await find.fill('');
  await list.getByRole('link', { name: 'Check a fixture' }).waitFor();
  await goal.getByRole('button', { name: 'Hide transcripts' }).click();
  rollup.workflow.status = 'completed';
  rollup.workflow.agents.slice(1).forEach(agent => { agent.result = { status: 'complete', report: 'Done.' }; });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await goal.getByText('3/3 subagents completed').waitFor();
  await goal.getByText('8h 56m from submission').waitFor();
  await goal.getByText('Completed', { exact: true }).waitFor();
  await page.setViewportSize({ width: 1280, height: 820 });
  await goal.scrollIntoViewIfNeeded();
  if (process.env.REFAINERY_SCREENSHOTS) await page.screenshot({ path: join(process.env.REFAINERY_SCREENSHOTS, 'floor-desktop.png') });
  await page.setViewportSize({ width: 375, height: 820 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
  if (process.env.REFAINERY_SCREENSHOTS) await page.screenshot({ path: join(process.env.REFAINERY_SCREENSHOTS, 'floor-mobile.png') });
  await page.setViewportSize({ width: 1280, height: 720 });
  await scopeButton('Pi sessions').click();
  await list.getByText('Latest answer: Saved while away').waitFor();
  await page.reload();
  assert.equal(await scopeButton('Pi sessions').getAttribute('aria-pressed'), 'true');
  await list.getByText('Latest answer: Saved while away').waitFor();
  assert.equal(await goal.count(), 0);
  rollup.workflow.status = 'running';
  rollup.workflow.agents.forEach(agent => { delete agent.result; });
  await page.goto(`${origin}/sessions/${rootKey}`);
  const scope = page.getByLabel('Statistics Scope');
  const total = value => stats.locator('#statistics-headline').getByText(String(value), { exact: true });
  // @relation(RF-SWT-FLOOR-119, scope=range_start, role=Test)
  await total('$0.087').waitFor();
  await headline.getByText(/^Estimated real cost/).waitFor();
  await baselineCard.getByText('—', { exact: true }).waitFor();
  assert.match(await baselineCard.getAttribute('title'), /^No saved usage could be priced/);
  // @relation(RF-SWT-FLOOR-119, scope=range_end)
  const subagents = stats.getByRole('img', { name: /^Subagents:/ });
  await subagents.waitFor();
  // @relation(RF-SWT-FLOOR-118, scope=line, role=Test)
  assert.equal(await subagents.locator('g').count(), 3);
  // @relation(RF-SWT-FLOOR-118, scope=line, role=Test)
  assert.equal(await subagents.locator('line:not(.statistics-spawn-tick)').count(), 1);
  const returnDot = subagents.locator('path.statistics-return-dot');
  // @relation(RF-SWT-FLOOR-118, scope=line, role=Test)
  assert.equal(await returnDot.count(), 1);
  assert.deepEqual(await returnDot.evaluate(node => {
    const style = getComputedStyle(node);
    return [style.vectorEffect, style.strokeLinecap, style.strokeWidth];
  }), ['non-scaling-stroke', 'round', '6px']);
  const spawnTicks = await subagents.locator('line.statistics-spawn-tick').evaluateAll(nodes => nodes.map(node => ({
    x1: node.getAttribute('x1'), x2: node.getAttribute('x2'), y1: node.getAttribute('y1'),
  })));
  // @relation(RF-SWT-FLOOR-118, scope=line, role=Test)
  assert.equal(spawnTicks.length, 3);
  assert.ok(spawnTicks.every(({ x1, x2 }) => x1 === x2));
  assert.equal(new Set(spawnTicks.map(({ y1 }) => y1)).size, 3);
  // @relation(RF-SWT-FLOOR-120, scope=range_start, role=Test)
  assert.equal(await scope.inputValue(), 'tree');
  await stats.getByText('By Agent', { exact: true }).click();
  await stats.getByRole('row').filter({ hasText: 'Inspect the index' }).getByRole('link').waitFor();
  await scope.selectOption('session');
  await total('$0.03').waitFor();
  assert.equal(await subagents.locator('g').count(), 2);
  await scope.selectOption('tree');
  await total('$0.087').waitFor();
  // @relation(RF-SWT-FLOOR-120, scope=range_end)

  // @relation(RF-SWT-FLOOR-117, scope=range_start, role=Test)
  const childCard = timeline.locator('[data-delegation="agent-002"]');
  await childCard.getByText('Child reply 0', { exact: true }).waitFor();
  assert.equal(await childCard.locator(':scope > details').count(), 0);
  assert.equal(childrenFetched.length, 1);
  assert.equal(await childCard.getByText('Child reply 51', { exact: true }).count(), 0);
  const panel = childCard.locator(':scope > .transcript-delegation-panel');
  const actions = panel.locator(':scope > .transcript-delegation-actions');
  assert.match(await actions.getByRole('link', { name: 'Open full session' }).getAttribute('href'), new RegExp(`/sessions/${childKey}\\?`));
  const moreChild = panel.locator(':scope > button').and(panel.getByRole('button', { name: 'Load more child entries' }));
  await appendFile(rollup.childPath, jsonl(fixtureResponse('live-child', 'reply-51', 'Child-only live reply', 8, 14)));
  await total('$0.095').waitFor();
  await childCard.getByText('Child-only live reply', { exact: true }).waitFor();
  await moreChild.click();
  await childCard.getByText('Child reply 48', { exact: true }).waitFor();
  assert.equal(await panel.evaluate(node => node.querySelector('.transcript-child-timeline').contains(document.activeElement)), true);
  // Model usage is tier 3 information, so the child timeline carries one card per
  // reply and this single page reaches the end of the saved replies.
  await childCard.getByText('Child reply 51', { exact: true }).waitFor();
  const nested = childCard.locator('[data-delegation="agent-003"]');
  await nested.getByText('Grandchild reply', { exact: true }).waitFor();
  const childTimeline = panel.locator(':scope > .transcript-child-timeline').first();
  await childTimeline.locator(':scope > :last-child').getByText('Child-only live reply', { exact: true }).waitFor();
  assert.equal(await childCard.getByText('Child-only live reply', { exact: true }).count(), 1);
  await appendFile(rollup.grandchildPath, jsonl(fixtureResponse('live-grandchild', 'end', 'Grandchild-only live reply')));
  await nested.getByText('Grandchild-only live reply', { exact: true }).waitFor();

  await page.goto(`${origin}/sessions/${rootKey}?order=desc`);
  await childCard.getByText('Child-only live reply', { exact: true }).waitFor();
  assert.equal(await childCard.getByText('Child reply 0', { exact: true }).count(), 0);
  await appendFile(rollup.childPath, jsonl(fixtureResponse('live-newest', 'live-child', 'Newest live child reply')));
  await childTimeline.locator(':scope > :first-child').getByText('Newest live child reply', { exact: true }).waitFor();
  for (let i = 0; i < 3 && await moreChild.isVisible(); i++) {
    await moreChild.click();
    await panel.locator(':scope > .transcript-child-timeline[aria-busy="false"]').first().waitFor();
  }
  await childCard.getByText('Child reply 0', { exact: true }).waitFor();
  assert.equal(await childCard.getByText('Child-only live reply', { exact: true }).count(), 1, 'older pages do not duplicate live entries');

  const alternate = page.getByRole('combobox', { name: 'Branch' });
  await alternate.selectOption({ index: 1 });
  await timeline.locator('[data-delegation="agent-004"]').getByText('No saved child transcript available.').waitFor();
  assert.equal(await childCard.count(), 0);
  // @relation(RF-SWT-FLOOR-117, scope=range_end)
  // @relation(RF-SWT-FLOOR-120, scope=line, role=Test)
  await total('$0.095').waitFor();
  assert.deepEqual(errors, []);
  console.log('Browser session checks passed.');
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
