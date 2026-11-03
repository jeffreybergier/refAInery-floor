// Real published JSONL and disposable indexes; only offline faux model calls.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { createAppServer } from '../source/server.ts';
import { loadTimeline } from '../source/backend/timeline.ts';
import { timelineFixture } from './helpers/timeline-fixture.mjs';
import { assistant } from './helpers/jsonl.mjs';
import { currentJsonlFixture } from './helpers/current-run.mjs';
import { runOnce } from '../source/backend/runner.ts';
import { modelConfiguration } from '../source/environment.ts';

const directory = await mkdtemp(join(tmpdir(), 'refainery-browser-timeline-'));
let browser, server;
try {
  const config = '/app/tests/fixtures/config', model = await modelConfiguration(config);
  const submittedReport = 'Verified report submitted through update_goal. <script>window.fixturePwned=true</script>';
  const submitted = await runOnce({ config, storage: directory, prompt: 'Test explicit report presentation', apiKey: '',
    selectedModel: model.model, contextWindow: model.contextWindow, compactionReserveTokens: model.compactionReserveTokens,
    registryURL: join(config, model.registry), scenario: { prompt: 'Test explicit report presentation', rootAgent: 'tester', responses: [
      { agent: 'tester', tool: 'update_goal', arguments: { status: 'complete', report: submittedReport } },
    ] } });
  const handoffTask = 'Build Quad-Fat macOS and iOS binaries.\n' + 'Exact requirement. '.repeat(180) + '\nEND ASSIGNMENT <script>window.fixturePwned=true</script>';
  const handoffRun = await runOnce({ config, storage: directory, prompt: 'Original handoff request', apiKey: '',
    selectedModel: model.model, contextWindow: model.contextWindow, compactionReserveTokens: model.compactionReserveTokens,
    registryURL: join(config, model.registry), scenario: { prompt: 'Original handoff request', rootAgent: 'orchestrator', responses: [
      { agent: 'orchestrator', tool: 'spawn_agent', arguments: { agent: 'tester', title: 'Verify targets', task: handoffTask } },
      { agent: 'tester', tool: 'update_goal', arguments: { status: 'blocked', report: 'Exact blocked child report <script>window.fixturePwned=true</script>' } },
      { agent: 'orchestrator', tool: 'update_goal', arguments: { status: 'complete', report: 'Parent assessed child evidence.' } },
    ] } });
  const { store, flow } = await timelineFixture(directory, { padding: 240 });
  const interrupted = await timelineFixture(directory, { interrupted: true });
  const live = await currentJsonlFixture(directory, 'Live completed-response fixture');
  const expected = await loadTimeline(store, flow.state.runId);
  const all = expected.groups.flatMap(group => group.items);
  const mixed = all.find(item => item.blocks.some(block => block.callId === 'fixture-command'));
  const toolOnly = all.find(item => item.blocks.length === 1 && item.blocks[0].callId === 'session-local-call');
  let dispatches = 0;
  server = createAppServer(undefined, store, 'test', { enabled: () => false, busy: () => false, submit: () => { dispatches++; } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const requests = [], errors = [], violations = [];
  page.on('request', request => requests.push(request));
  page.on('pageerror', error => errors.push(error.message));
  page.on('popup', popup => { errors.push('Unexpected popup'); void popup.close(); });
  await page.exposeFunction('cspViolation', directive => violations.push(directive));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', event => window.cspViolation(event.effectiveDirective)));
  const base = `${origin}/jobs/${flow.state.runId}`;
  const ready = async (target = page) => target.waitForFunction(() => document.querySelector('#timeline')?.getAttribute('aria-busy') === 'false');
  const visit = async (url = base) => { await page.goto(url); await ready(); };
  const apply = async () => { await page.getByRole('button', { name: 'Apply filters' }).click(); await ready(); };
  const toolErrors = page.getByRole('checkbox', { name: 'Always Show Tool Errors', exact: true });
  const setToolErrors = async enabled => {
    await toolErrors.setChecked(enabled);
    await page.waitForURL(url => url.searchParams.get('toolErrors') === (enabled ? '1' : '0'));
    await ready();
  };
  const detailReads = () => requests.filter(request => /\/api\/jobs\/[^/]+\/records\//.test(request.url()));
  const timelineReads = () => requests.filter(request => /\/api\/jobs\/[^/]+\/timeline\?/.test(request.url()));
  const openItem = async item => {
    await visit(`${base}?limit=25#${item.id}`);
    const card = page.locator(`#${item.id}`);
    await card.locator('.record-body').waitFor(); return card;
  };

  // Initial work is bounded: one page, no hidden payloads, details or image data.
  await page.goto(origin);
  await page.locator(`a[href="/jobs/${flow.state.runId}"]`).click(); await ready();
  assert.equal(await page.locator('#timeline-level').inputValue(), '2');
  assert.equal(await toolErrors.isChecked(), true, 'tool error override defaults on');
  assert.equal(await page.locator('#timeline-order').inputValue(), 'asc');
  assert.equal(await page.locator('.timeline-item').count(), 100);
  assert.equal(timelineReads().length, 1); assert.equal(detailReads().length, 0);
  assert.equal(await page.locator('.record-body, .json-payload, .item-attachment, #agent-tree pre').count(), 0);
  assert.match(await page.locator('#item-count').textContent(), /100 shown.*matching/);
  assert.equal(await page.locator('#agent-roster .roster-entry').count(), 7);
  assert.equal(new Set(await page.locator('#agent-roster .agent-number').allTextContents()).size, 7);
  assert(await page.locator('.item-user.message-card').first().isVisible());
  assert.equal(await page.locator('html').evaluate(e => getComputedStyle(e).scrollBehavior), 'auto');
  const initialNodes = await page.locator('#timeline *').count();
  assert(initialNodes < 3500, `bounded initial DOM: ${initialNodes}`);
  await page.setViewportSize({ width: 375, height: 1000 });
  await page.locator('#job-request > details > summary').click();
  await page.locator('#job-request pre').waitFor();
  assert.equal(await page.locator('#job-request pre').textContent(), expected.request.prompt,
    'wrapped requests remain fully accessible even below the character limit');
  assert.equal(detailReads().length, 0, 'short original requests expand from the captured preview');
  await page.locator('#job-request > details > summary').click();
  await page.setViewportSize({ width: 1280, height: 1000 });
  const quiet = requests.length; await page.waitForTimeout(1200);
  assert.equal(requests.length, quiet, 'manual mode has no background requests');
  const firstIds = await page.locator('.timeline-item').evaluateAll(items => items.map(i => i.id));
  await page.getByRole('link', { name: 'Next page →', exact: true }).first().click(); await ready();
  assert.equal(await page.locator('.timeline-item').count(), 100);
  assert(new URL(page.url()).searchParams.has('cursor'));
  const secondIds = await page.locator('.timeline-item').evaluateAll(items => items.map(i => i.id));
  assert(secondIds.every(id => !firstIds.includes(id)));
  await page.getByRole('link', { name: '← Previous page', exact: true }).first().click(); await ready();
  assert.deepEqual(await page.locator('.timeline-item').evaluateAll(items => items.map(i => i.id)), firstIds);
  await page.goBack(); await ready();
  assert.deepEqual(await page.locator('.timeline-item').evaluateAll(items => items.map(i => i.id)), secondIds);

  // Native GET filters have durable URLs, no SPA or per-operation endpoints.
  await page.locator('#timeline-level').selectOption('1'); await apply();
  assert.equal(new URL(page.url()).searchParams.get('level'), '1');
  assert.equal(new URL(page.url()).searchParams.has('cursor'), false);
  assert.equal(await page.locator('.item-tool-result:not(.item-error)').count(), 0);
  assert(await page.locator('.item-error').count() > 0);
  assert(await page.locator('.item-handoff').count() > 0);
  const failedTool = all.find(item => item.kind === 'tool-result' && item.isError);
  const failedCall = all.find(item => item.blocks.some(block => block.callId === 'call-record-error'));
  const failedShell = all.find(item => item.kind === 'shell' && item.isError);
  const providerError = all.find(item => item.blocks.some(block => block.text === 'Synthetic provider error.'));
  const failureIds = [failedTool, failedCall, failedShell].map(item => item.id);
  for (const id of failureIds) assert(await page.locator(`#${id}`).isVisible());
  assert.match(await page.locator(`#${failedTool.id} .record-preview`).textContent(), /file not found/);
  assert.equal(await page.locator(`#${failedCall.id} .block-reasoning`).count(), 0);
  await setToolErrors(false);
  assert.deepEqual(new URL(page.url()).searchParams.getAll('toolErrors'), ['0']);
  await page.evaluate(() => {
    // A cached outgoing document may retain the checkbox's next submitted value.
    document.querySelector('#always-tool-errors').checked = true;
    document.querySelector('[name="toolErrors"]').value = '1';
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  assert.equal(await toolErrors.isChecked(), false, 'BFCache restoration matches the rendered revision/filter');
  assert.equal(await page.locator('[name="toolErrors"]').inputValue(), '0');
  for (const id of failureIds) assert.equal(await page.locator(`#${id}`).count(), 0);
  assert(await page.locator(`#${providerError.id}`).isVisible(), 'non-tool failures are not hidden');
  await setToolErrors(true);
  for (const id of failureIds) assert(await page.locator(`#${id}`).isVisible());
  await page.goBack(); await ready(); assert.equal(await toolErrors.isChecked(), false);
  assert.equal(await page.locator(`#${failedTool.id}`).count(), 0);
  await page.goForward(); await ready(); assert.equal(await toolErrors.isChecked(), true);

  // Source links can reveal a hidden error without changing the saved override.
  // Changing the checkbox from an anchored page must not force tier 4 again.
  await visit(`${base}?level=1&toolErrors=0#${failedTool.id}`);
  assert.equal(await toolErrors.isChecked(), false);
  assert.equal(await page.locator('#timeline-level').inputValue(), '4');
  assert(await page.locator(`#${failedTool.id} .record-body`).isVisible());
  await page.locator('#timeline-level').selectOption('1');
  await toolErrors.focus(); await page.keyboard.press('Space');
  await page.waitForURL(url => url.searchParams.get('toolErrors') === '1' && !url.hash); await ready();
  assert.equal(await page.locator('#timeline-level').inputValue(), '1');
  assert.equal(await page.locator('.record-body').count(), 0);
  await setToolErrors(false);
  await page.locator('#timeline-level').selectOption('2'); await apply();
  assert.equal(await toolErrors.isChecked(), false);
  for (const id of failureIds) assert.equal(await page.locator(`#${id}`).count(), 0);
  await page.getByRole('link', { name: 'Next page →', exact: true }).first().click(); await ready();
  assert.equal(new URL(page.url()).searchParams.get('toolErrors'), '0');
  assert.equal(await toolErrors.isChecked(), false);
  await page.getByRole('link', { name: '← Previous page', exact: true }).first().click(); await ready();
  await page.locator('#refresh-activity').click(); await ready();
  assert.equal(new URL(page.url()).searchParams.get('toolErrors'), '0');
  assert.equal(await toolErrors.isChecked(), false);
  await page.locator('#timeline-level').selectOption('3'); await apply();
  for (const id of failureIds) assert(await page.locator(`#${id}`).isVisible(), 'tier 3 includes errors with the override off');
  await page.locator('#timeline-level').selectOption('4');
  await page.locator('#timeline-order').selectOption('desc');
  await page.locator('#page-size').selectOption('25'); await apply();
  assert.deepEqual(await page.locator('.timeline-item').evaluateAll(items => items.map(i => i.id)), all.slice(-25).reverse().map(i => i.id));
  assert.equal(await page.locator('#timeline-order-note').textContent(), 'Newest first.');
  await page.locator('#timeline-search').fill('Example file contents'); await apply();
  assert.equal(await page.locator('.timeline-item').count(), 1);
  assert.equal(await page.locator('.item-tool-result').count(), 1);
  assert.equal(await page.locator('.record-body').count(), 0, 'search examines full text without transferring the full record');
  await page.locator('#timeline-search').fill("' OR 1=1 -- %_"); await apply();
  assert.equal(await page.locator('.timeline-item').count(), 0);
  assert.match(await page.locator('#load-status').textContent(), /No saved records match/);
  await page.locator('#clear-filters').click(); await ready();
  assert.equal(await page.locator('#timeline-level').inputValue(), '2');
  assert.equal(await toolErrors.isChecked(), true, 'clearing restores the default override');

  // A group link seeks directly into a bounded page, including old #group-N URLs.
  const group = expected.groups.find(group => group.agentId === 'agent-006');
  await page.locator('#agent-roster [data-agent-id="agent-006"] a').click(); await ready();
  assert(page.url().endsWith(`#${group.id}`));
  assert((await page.locator('.timeline-item').count()) <= 100);
  assert.equal(await page.locator('.record-body').count(), 0);
  const deep = page.locator(`#${group.id}`);
  assert.equal(await deep.evaluate(e => getComputedStyle(e).marginLeft), '64px');
  assert.match(await deep.locator('.agent-path').textContent(), /Orchestrator.*Implementer.*Tester.*Specialist/);
  assert.equal(await deep.locator('.group-session').textContent(), 'Conversation 1');
  assert.match(await deep.locator('.group-instance').textContent(), /agent-006.*Delegated by/);
  await page.waitForFunction(() => document.querySelector('#agent-roster [data-agent-id="agent-006"] a')?.getAttribute('aria-current') === 'location');
  assert.equal(await page.locator('#agent-roster [aria-current]').count(), 1);
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await deep.evaluate(e => getComputedStyle(e).marginLeft), '24px');
  }
  await page.setViewportSize({ width: 1280, height: 1000 });

  // Keyboard opening fetches one record once, preserves payloads, and reuses DOM.
  await visit(`${base}?level=3&q=Session-scoped%20result%20for%20agent-001&limit=25`);
  const resultCard = page.locator('.item-tool-result').first();
  const beforeDetail = detailReads().length;
  await resultCard.locator(':scope > details > summary').focus(); await page.keyboard.press('Enter');
  await resultCard.locator('.record-body').waitFor();
  assert.equal(detailReads().length, beforeDetail + 1);
  const built = await resultCard.locator('*').count();
  await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
  assert.equal(await resultCard.locator('*').count(), built); assert.equal(detailReads().length, beforeDetail + 1);
  await resultCard.getByRole('link', { name: 'Jump to Call', exact: true }).click(); await ready();
  assert(page.url().endsWith(`#${toolOnly.id}-block-0`));
  assert(await page.locator(`#${toolOnly.id}-block-0 .block-body`).isVisible());
  assert.equal(await page.locator('.record-body').count(), 1, 'off-page links do not expand unrelated records');

  const mixedCard = await openItem(mixed);
  assert.deepEqual(await mixedCard.locator('.record-block').evaluateAll(blocks => blocks.map(b => b.dataset.kind)),
    ['reasoning', 'text', 'reasoning', 'tool-call', 'text', 'tool-call']);
  assert.deepEqual(await mixedCard.locator('.record-block').evaluateAll(blocks => blocks.map(b => b.dataset.contentIndex)), ['0', '1', '2', '3', '4', '5']);
  assert.equal(await mixedCard.locator('.block-reasoning .block-body').count(), 0);
  assert.equal(await mixedCard.locator('.json-payload pre').count(), 0);
  const mixedReads = detailReads().length;
  await mixedCard.locator('.record-block.block-reasoning').first().locator('summary').click();
  await mixedCard.locator('.block-reasoning .preview-text').first().waitFor();
  assert.match(await mixedCard.locator('.block-reasoning .preview-text').first().textContent(), /Synthetic visible reasoning/);
  const call = mixedCard.locator(`#${mixed.id}-block-3`);
  await call.locator('summary').click(); await call.locator('.structured-table').waitFor();
  assert.deepEqual(await call.locator('thead th').allTextContents(), ['Field', 'Value']);
  assert.match(await call.locator('.structured-host').textContent(), /path.*example\.txt/);
  const reference = await call.locator('.tool-ref').textContent();
  await call.getByRole('link', { name: 'Jump to Result', exact: true }).click();
  const result = page.locator(`#${mixed.blocks[3].relatedItemId}`);
  await result.locator('.record-body').waitFor();
  assert.equal(await result.locator(':scope > details .tool-ref').first().textContent(), reference);
  await result.getByRole('link', { name: 'Jump to Call', exact: true }).click();
  assert(await call.locator('.block-body').isVisible());
  assert.equal(detailReads().length, mixedReads + 1, 'local reopened call uses its captured detail');
  await mixedCard.locator('.json-payload > summary').click();
  await mixedCard.locator('.json-payload pre').waitFor();
  assert.deepEqual(JSON.parse(await mixedCard.locator('.json-payload pre').textContent()), mixed.payload);
  assert.match(await mixedCard.locator('.item-source').textContent(), /sessions\/.*Journal #/);
  assert.equal(await mixedCard.locator('.json-payload .structured-preview').count(), 0);
  const download = await page.request.get(origin + await mixedCard.getByRole('link', { name: 'Download source record' }).getAttribute('href'));
  assert.deepEqual(JSON.parse((await download.text()).trimEnd()), mixed.payload);
  assert.equal(await page.evaluate(() => window.fixturePwned), undefined);
  assert.equal(await page.locator('#timeline script, #timeline iframe, #timeline object').count(), 0);
  const image = result.locator('.item-attachment'); await image.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll('.item-attachment')].some(image => image.complete && image.naturalWidth > 0));
  assert((await image.getAttribute('src')).startsWith('data:image/png;base64,'));

  // Frozen instructions are a separate on-demand use of the same detail route.
  await page.locator('#agent-directory > summary').click();
  assert.equal(await page.locator('#agent-tree pre').count(), 0);
  await page.locator('#agent-tree details > summary').first().click(); await page.locator('#agent-tree pre').waitFor();
  assert.equal(await page.locator('#agent-tree pre').textContent(), expected.agents[0].instructions);

  // Structured detail rendering keeps safe nested tables, bounded collections and
  // pure-text fallbacks for values a JSON round trip would alter.
  const toolsItem = all.find(i => i.blocks.some(b => b.title === 'Tools Added'));
  const toolsCard = await openItem(toolsItem);
  const tools = toolsCard.locator('.record-block').filter({ has: page.getByRole('heading', { name: 'Tools Added', exact: true }) });
  await tools.locator('summary').click(); await tools.locator('.structured-table').first().waitFor();
  const rootTable = tools.locator('.structured-host > .structured-collection > .structured-table-wrap > table');
  const rows = rootTable.locator(':scope > tbody > tr'), toggle = tools.locator('.structured-preview > button');
  assert.equal(await rows.count(), 5);
  assert.deepEqual(await rootTable.locator(':scope > thead th').allTextContents(), ['name', 'description', 'parameters']);
  assert.equal(await tools.locator('.structured-host button, .structured-host summary').count(), 0);
  await toggle.focus(); await page.keyboard.press('Enter');
  assert.equal(await rows.count(), 6);
  assert.deepEqual(await rootTable.locator(':scope > thead th').allTextContents(), ['name', 'description', 'parameters', 'availability']);
  const nested = rows.first().locator('.structured-nested').first(); await nested.locator('summary').click();
  await nested.locator('table').waitFor();
  assert.match(await nested.textContent(), /string/);
  assert.equal(await tools.locator('img, script, a, iframe, [contenteditable]').count(), 0);
  assert.equal(await page.evaluate(() => window.fixturePwned), undefined);
  for (const width of [1280, 375, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.setViewportSize({ width: 1280, height: 1000 });
  assert.deepEqual(await page.evaluate(async () => {
    const { structuredValue, structuredPreview } = await import('/assets/json-preview.js');
    const view = value => structuredPreview(value, JSON.stringify(value), 'shape-test');
    const headings = element => [...element.querySelector('thead').querySelectorAll('th')].map(e => e.textContent);
    let deep = { leaf: 'deep value' }; for (let i = 0; i < 1000; i++) deep = { child: deep };
    const deepView = view(deep); deepView.querySelector(':scope > button').click();
    const records = view(JSON.parse('[{"__proto__":"safe","x":null},{"constructor":"safe too","x":false}]'));
    return { invalid: structuredValue('{broken JSON') === null,
      preserved: ['{"id":9007199254740993}', '{"x":1,"x":2}', '{"2":0,"1":1}', '{"x":-0}'].every(t => structuredValue(t) === null),
      mixed: headings(view([1, null, { ok: true }])), matrix: headings(view([[1, 2], [3]])), records: headings(records),
      empty: [view({}), view([])].map(e => e.querySelector('.structured-host').textContent),
      deepTables: deepView.querySelectorAll('table').length, deepDisclosure: deepView.querySelectorAll('details').length,
      unsafe: records.querySelectorAll('script, a, input, iframe').length };
  }), { invalid: true, preserved: true, mixed: ['Index', 'Value'], matrix: ['0', '1'], records: ['__proto__', 'x', 'constructor'],
    empty: ['Empty object', 'Empty array'], deepTables: 3, deepDisclosure: 1, unsafe: 0 });
  await page.evaluate(async () => {
    const { structuredPreview } = await import('/assets/json-preview.js');
    const sample = structuredPreview({ preamble: 'line\n'.repeat(120), other: 'short' }, '', 'height-sample');
    sample.id = 'height-regression'; document.querySelector('#timeline').append(sample);
  });
  for (const viewport of [{ width: 1280, height: 1000 }, { width: 375, height: 600 }]) {
    await page.setViewportSize(viewport);
    const host = page.locator('#height-regression .structured-host'), toggle = page.locator('#height-regression > button');
    assert.equal(await host.evaluate(e => e.clientHeight), Math.min(240, viewport.height * .3));
    assert.equal(await host.evaluate(e => getComputedStyle(e).overflowY), 'hidden');
    await toggle.click(); assert(await host.evaluate(e => e.clientHeight > 240));
    await toggle.click(); assert.equal(await host.locator('button, summary').count(), 0);
  }
  await page.setViewportSize({ width: 1280, height: 1000 });
  const long = all.find(i => i.blocks.some(b => b.text.startsWith('Long agent response example.')));
  const longCard = await openItem(long);
  const text = longCard.locator('.record-body .preview-text'), more = longCard.locator('.record-body .preview-toggle');
  assert.equal(Array.from(await text.textContent()).length, 1600);
  await more.focus(); await page.keyboard.press('Enter'); assert((await text.textContent()).length > 1600);
  assert.equal(await more.getAttribute('aria-expanded'), 'true'); await more.click();
  const padded = all.find(i => i.blocks.some(b => b.text.startsWith('Whitespace padding preview.')));
  const paddedCard = await openItem(padded);
  assert.equal(await paddedCard.locator('.record-body .preview-text').textContent(), 'Whitespace padding preview.');
  assert.equal(await paddedCard.locator('.record-body .preview-toggle').isVisible(), false);
  await paddedCard.locator('.json-payload > summary').click(); await paddedCard.locator('.json-payload pre').waitFor();
  assert.deepEqual(JSON.parse(await paddedCard.locator('.json-payload pre').textContent()), padded.payload);

  // Exact per-response tokens/cost/timing are visible without expanding payloads.
  const intent = { schemaVersion: 2, id: 'call-browser', runId: live.flow.state.runId, sessionId: live.session.sessionId,
    agentId: 'orchestrator', agentInstanceId: live.flow.state.rootAgentId, revision: 1, startedAt: new Date().toISOString(), endedAt: null, status: 'started',
    provider: 'openrouter', requestedModel: 'fixture', actualModel: null, actualModelSource: null, providerResponseId: null,
    registrySnapshotId: null, registryFreshness: 'unavailable', providerUsage: null, reportedCost: null, normalizedUsage: null };
  await live.flow.recordInference(intent);
  live.manager.appendMessage({ ...assistant('Completed response with accounting.'), provider: 'openrouter', responseId: 'browser-response', durationMs: 1250 });
  await live.publish();
  await live.flow.recordInference({ ...intent, revision: 2, endedAt: new Date().toISOString(), status: 'stop', providerResponseId: 'browser-response',
    reportedCost: { amount: '0.001', currency: 'USD', source: 'provider-stream.usage.cost' } });
  const liveBase = `${origin}/jobs/${live.flow.state.runId}`;
  await visit(`${liveBase}?order=desc&toolErrors=0`);
  assert.match(await page.locator('.response-stats').first().textContent(), /Round 1.*1\.25s.*\$0\.001.*provider-reported/);
  assert.match(await page.locator('#accounting-note').textContent(), /Cost coverage 1\/1/);
  assert.equal(await page.locator('.record-body').count(), 0);

  // Optional completed-activity refresh: no overlap/streaming, hidden-tab pause,
  // auto reload of newest pages, and no disruption while a record is being read.
  await page.locator('#check-updates').check(); await ready();
  assert.equal(new URL(page.url()).searchParams.get('updates'), '1');
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
  const probes = () => requests.filter(request => request.url().includes('/revision?')).length;
  const beforeHidden = probes();
  live.manager.appendMessage(assistant('New activity after the hidden tab.')); await live.publish();
  await page.waitForTimeout(5300); assert.equal(probes(), beforeHidden);
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: false }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForFunction(() => document.querySelector('#timeline')?.textContent.includes('New activity after the hidden tab.'), null, { timeout: 15000 });
  await ready(); assert(probes() > beforeHidden);
  assert.equal(new URL(page.url()).searchParams.get('toolErrors'), '0');
  assert.equal(await toolErrors.isChecked(), false, 'auto-refresh preserves the filter');
  await page.locator('.record-disclosure > summary').first().click();
  await page.locator('.record-body').waitFor();
  live.manager.appendMessage(assistant('Update while reading details.')); await live.publish();
  await page.waitForFunction(() => document.querySelector('#updates-status').textContent.includes('New activity is available'), null, { timeout: 15000 });
  assert(!(await page.locator('#timeline').textContent()).includes('Update while reading details.'));
  assert.equal(await page.locator('.record-body').count(), 1);
  await page.locator('#check-updates').uncheck();
  const stopped = probes(); await page.waitForTimeout(5300); assert.equal(probes(), stopped);
  // A new detail request from the old revision must fail explicitly, not mix data.
  await page.locator('.record-disclosure > summary').nth(1).click();
  await page.locator('.detail-status').waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('.detail-status')].some(e => e.textContent.includes('Saved progress changed')));
  assert(await page.getByRole('link', { name: 'Refresh activity', exact: true }).isVisible());

  await visit(`${origin}/jobs/${handoffRun.runId}?level=2&toolErrors=0&limit=200`);
  const assignment = page.locator('.item-agent.handoff-assignment');
  assert.equal(await assignment.count(), 1);
  assert.match(await assignment.textContent(), /Assigned work.*Agent Message/s);
  assert((await assignment.textContent()).includes('Build Quad-Fat macOS and iOS binaries.'));
  const readsBeforeHandoff = detailReads().length;
  const fullAssignment = assignment.locator('.handoff-disclosure').filter({ hasText: 'Show full exact assignment' });
  await fullAssignment.locator('summary').click();
  await fullAssignment.locator('.handoff-full-text').waitFor();
  assert.equal(await fullAssignment.locator('.handoff-full-text').textContent(), handoffTask);
  assert.equal(detailReads().length, readsBeforeHandoff + 1);
  await fullAssignment.locator('summary').click();
  await fullAssignment.locator('summary').click();
  assert.equal(detailReads().length, readsBeforeHandoff + 1, 'handoff details are reused');
  assert(await page.locator('.item-tool-result.handoff-context').count() >= 2);
  const childReturn = page.locator('.timeline-item').filter({ hasText: 'Child report received · Harness event' });
  assert.equal(await childReturn.count(), 1);
  assert((await childReturn.textContent()).includes('Exact blocked child report'));
  assert((await childReturn.textContent()).includes('agent-002'));
  assert(await page.locator('.item-agent.handoff-result').count() >= 2);
  assert.equal(await page.evaluate(() => window.fixturePwned), undefined);
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.setViewportSize({ width: 1280, height: 1000 });
  await visit(`${origin}/jobs/${handoffRun.runId}?level=1&toolErrors=0&limit=200`);
  assert.equal(await page.locator('.item-agent.handoff-assignment').count(), 0);
  assert.equal(await page.locator('.item-tool-result.handoff-result').count(), 2, 'accepted reports stay Workflow-visible');

  await visit(`${origin}/jobs/${submitted.runId}?level=1&toolErrors=0`);
  const reportCard = page.locator('.item-tool-result').filter({ hasText: 'Submitted Goal Report' });
  assert.equal(await reportCard.count(), 1);
  assert((await reportCard.locator('.record-preview').textContent()).includes(submittedReport));
  await reportCard.locator('.record-disclosure > summary').click();
  await reportCard.locator('.record-body').waitFor();
  assert.equal(await reportCard.locator('.record-body .block-text .preview-text').textContent(), submittedReport);
  assert.equal(await reportCard.locator('.record-body .block-text pre').count(), 0, 'report is narrative, not a collapsed tool JSON blob');
  assert.equal(await page.evaluate(() => window.fixturePwned), undefined);

  await visit(`${origin}/jobs/${interrupted.flow.state.runId}?toolErrors=0`);
  assert.match(await page.locator('#job-status').textContent(), /Archived.*Interrupted/);
  assert(await page.locator('.item-error').count() > 0);
  assert(await page.locator('#check-updates').isDisabled());
  await visit(`${origin}/jobs/run-missing`);
  assert.match(await page.locator('#load-status').textContent(), /unavailable|invalid/);
  assert.equal(await page.locator('.timeline-item').count(), 0);
  const failed = requests.length; await page.waitForTimeout(500); assert.equal(requests.length, failed);
  await visit(base + '?sql=select'); assert.match(await page.locator('#load-status').textContent(), /Unknown/);
  const noJS = await browser.newPage({ javaScriptEnabled: false });
  await noJS.goto(base); assert.match(await noJS.locator('noscript').textContent(), /never executes a job/); await noJS.close();
  assert.equal(dispatches, 0);
  assert(requests.every(request => request.method() === 'GET'));
  assert(requests.every(request => request.url().startsWith(origin) || request.url().startsWith('data:')));
  assert.deepEqual(errors, []); assert.deepEqual(violations, []);
  console.log(`Indexed timeline browser passed: bounded DOM (${initialNodes} nodes/100 rows), URL tiers/tool-error override/search/order/paging, deep links, lazy exact details, safe structured data/CSP, mobile/keyboard, accounting, optional completed-activity refresh/hidden-tab pause and revision conflicts.`);
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await rm(directory, { recursive: true, force: true });
}
