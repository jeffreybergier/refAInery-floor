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
  assert.equal(await page.locator('html').evaluate(e => getComputedStyle(e).scrollBehavior), 'auto',
    'agent jumps do not animate through hundreds of saved records');
  assert.equal(await page.locator('.timeline-item').count(), expected.totalItems);
  assert.equal(await page.locator('#load-more').count(), 0);
  assert.match(await page.locator('#item-count').textContent(), /Complete snapshot/);
  const viewOrder = page.getByRole('combobox', { name: 'View order' });
  assert(await viewOrder.isEnabled());
  assert.equal(await viewOrder.inputValue(), 'chronological');
  assert.deepEqual(await viewOrder.locator('option').allTextContents(), ['Chronological', 'Reverse-Chronological']);
  assert.equal(await page.locator('#timeline-order-note').textContent(), 'Oldest first.');
  const jobRequests = () => requests.filter(request => request.url().includes('/api/jobs/'));
  assert.equal(jobRequests().length, 1, 'the entire job comes from one request');
  assert.equal(jobRequests()[0].url(), `${origin}/api/jobs/${flow.state.runId}/snapshot`);
  const before = requests.length;
  await page.waitForTimeout(1200);
  assert.equal(requests.length, before, 'no paging, polling or refresh');
  assert.equal(await page.locator('#agent-roster .roster-entry').count(), 7);
  assert.equal(new Set(await page.locator('#agent-roster .agent-number').allTextContents()).size, 7);
  assert.equal(await page.locator('#agent-roster .roster-link[aria-disabled="true"]').count(), 0,
    'all published agent activity is immediately navigable');
  assert.match(await page.locator('#job-stats').textContent(), /7Agent instances/);
  assert(await page.locator('.item-user.message-card').first().isVisible(), 'harness inputs are prominent');
  assert(await page.locator('.compact-record .record-disclosure:not([open])').count() > 0);
  assert.equal(await page.locator('.compact-record .record-disclosure[open]').count(), 0);
  assert.equal(await page.locator('.compact-record .record-body').count(), 0,
    'collapsed records have no hidden preview/table/image/payload DOM');
  assert.equal(await page.locator('.message-card .support-disclosure:not([open]) .block-body').count(), 0,
    'mixed-message reasoning and tool bodies are also deferred');
  assert.equal(await page.locator('#agent-tree pre, .item-source, .json-payload pre').count(), 0,
    'frozen instructions and source provenance are lazy too');
  assert(await page.locator('.item-error .block-body').count() > 0, 'errors build their visible diagnostics immediately');
  const compact = page.locator('.compact-record').first();
  assert.equal(await compact.locator('.record-body').count(), 0);
  await compact.locator(':scope > details > summary').focus(); await page.keyboard.press('Enter');
  await compact.locator('.record-body').waitFor();
  const compactElements = await compact.locator('*').count();
  assert(await compact.locator('.record-body').isVisible(), 'supporting records are keyboard-expandable');
  await page.keyboard.press('Enter');
  assert.equal(await compact.locator('.record-body').isVisible(), false);
  await page.keyboard.press('Enter');
  assert.equal(await compact.locator('.record-body').count(), 1);
  assert.equal(await compact.locator('*').count(), compactElements, 'reopening reuses the built content');
  await page.keyboard.press('Enter');
  assert.equal(requests.length, before, 'disclosures are local, not storage reads');
  const count = await page.locator('.timeline-item').count();
  assert.equal(count, expected.totalItems);
  assert.equal(new Set(await page.locator('.timeline-item').evaluateAll(items => items.map(i => i.id))).size, count);
  assert.deepEqual(await page.locator('.timeline-item').evaluateAll(items => items.map(i => i.id)),
    expected.groups.flatMap(group => group.items.map(item => item.id)), 'pair decoration never reorders native records');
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
  assert.equal(await page.locator('.timeline-item:not(.workflow-annotation) .item-actor').count(), 0,
    'agent ownership comes from the section, not repeated sender labels');
  assert.equal(await mixed.locator('.item-title').textContent(), 'Agent Message');
  assert.equal(await page.locator('.item-user .item-title').first().textContent(), 'Harness Message');
  assert(await deep.getAttribute('aria-labelledby'), 'sections expose their agent identity to assistive technology');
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
  await page.waitForFunction(() => document.querySelector('#agent-roster [data-agent-id="agent-006"] a').getAttribute('aria-current') === 'location');
  assert.equal(await page.locator('#agent-roster [aria-current]').count(), 1);
  assert.match(await roster.textContent(), /Reading this section/);
  // Use a middle resumption: a short final group cannot reach the top reading
  // position when the viewport is already clamped to the end of the document.
  const resumedRoot = page.locator('#timeline [data-agent-id="agent-001"]').nth(1);
  await resumedRoot.evaluate(element => element.scrollIntoView({ block: 'start' }));
  await page.waitForFunction(id => {
    const rect = document.getElementById(id).getBoundingClientRect();
    return rect.top <= 160 && rect.bottom > 160;
  }, await resumedRoot.getAttribute('id'));
  await page.waitForFunction(() => document.querySelector('#agent-roster [data-agent-id="agent-001"] a').getAttribute('aria-current') === 'location');
  assert.equal(await page.locator('#agent-roster [aria-current]').count(), 1);

  // Call/result links open their exact target even inside collapsed records.
  const linkedCall = mixed.locator('.block-tool-call').first();
  await linkedCall.locator(':scope > details > summary').click();
  await linkedCall.locator('.related-item').click();
  const linkedResult = page.locator(`#${expectedMixed.blocks[3].relatedItemId}`);
  assert(await linkedResult.locator('.record-body').isVisible());
  await linkedResult.locator('.record-body > .related-item').click();
  assert(page.url().endsWith(`#${expectedMixed.id}-block-3`));
  assert(await linkedCall.locator('.block-body').isVisible());
  assert.equal(await linkedCall.locator('.tool-ref').textContent(), await linkedResult.locator('.tool-ref').textContent());
  assert.equal(await linkedCall.locator('.tool-direction').textContent(), '↗Call');
  assert.equal(await linkedResult.locator('.tool-direction').textContent(), '↙Result');
  const rowStyle = element => {
    const row = getComputedStyle(element), surface = getComputedStyle(element.parentElement);
    const name = getComputedStyle(element.querySelector('.tool-name'));
    return { padding: row.padding, minHeight: row.minHeight, gap: row.gap,
      color: name.color, fontSize: name.fontSize, fontWeight: name.fontWeight,
      background: surface.backgroundColor, border: surface.border, radius: surface.borderRadius };
  };
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.deepEqual(await linkedCall.locator('.tool-row').evaluate(rowStyle),
      await linkedResult.locator('.tool-row').evaluate(rowStyle), 'calls and results share styling even inside mixed messages');
    assert.equal(await linkedCall.locator('.tool-row').evaluate(e => e.getBoundingClientRect().height),
      await linkedResult.locator('.tool-row').evaluate(e => e.getBoundingClientRect().height));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.setViewportSize({ width: 1280, height: 1000 });

  // A result link can construct a tool-only call record whose block does not yet
  // exist in the DOM. It reveals only the target, not every supporting record.
  const toolOnly = expected.groups.flatMap(group => group.items).find(item =>
    item.blocks.length === 1 && item.blocks[0].callId === 'session-local-call');
  const toolOnlyResult = page.locator(`#${toolOnly.blocks[0].relatedItemId}`);
  const toolOnlyCall = page.locator(`#${toolOnly.id}`);
  assert.equal(await toolOnlyCall.locator('.record-body').count(), 0);
  assert.equal(await toolOnlyCall.locator('.tool-ref').textContent(), await toolOnlyResult.locator('.tool-ref').textContent());
  assert(await toolOnlyCall.evaluate(e => e.classList.contains('tool-pair-start')));
  assert(await toolOnlyResult.evaluate(e => e.classList.contains('tool-pair-end')));
  assert.deepEqual(await toolOnlyCall.locator('.tool-row').evaluate(rowStyle), await toolOnlyResult.locator('.tool-row').evaluate(rowStyle));
  await toolOnlyResult.locator(':scope > details > summary').click();
  await toolOnlyResult.locator('.record-body > .related-item').click();
  assert(await toolOnlyCall.locator('.record-body').isVisible());
  assert(page.url().endsWith(`#${toolOnly.id}-block-0`));
  assert(await page.locator('.compact-record:not(:has(.record-body))').count() > 0);

  // References follow exact call-block links, not reused raw call IDs. No false
  // pairs across branches, sessions, intervening messages or multiple-call records.
  const allItems = expected.groups.flatMap(group => group.items);
  const repeated = allItems.filter(item => item.blocks.some(block => block.callId === 'session-local-call'));
  const repeatedRefs = [];
  for (const item of repeated) repeatedRefs.push(await page.locator(`#${item.id} .tool-row .tool-ref`).textContent());
  assert.equal(new Set(repeatedRefs).size, repeated.length);
  for (const item of allItems.filter(item => item.kind === 'tool-result' && !item.relatedItemId)) {
    assert.equal(await page.locator(`#${item.id} .tool-ref`).textContent(), 'Unpaired');
    assert.equal(await page.locator(`#${item.id}.tool-pair-end`).count(), 0);
  }
  for (const group of expected.groups) for (const [index, item] of group.items.entries()) {
    if (await page.locator(`#${item.id}.tool-pair-end`).count()) {
      assert(item.relatedItemId.startsWith(`${group.items[index - 1].id}-block-`));
      assert.equal(await page.locator(`#${group.items[index - 1].id}.tool-pair-start`).count(), 1);
    }
  }
  const batchItem = allItems.find(item => item.blocks.some(block => block.callId === 'batch-read'));
  const batch = page.locator(`#${batchItem.id}`);
  assert.equal(await batch.locator('.tool-row').count(), 2, 'every call in a tool-only batch has its own equal-weight row');
  assert.deepEqual(await batch.locator('.record-block').evaluateAll(blocks => blocks.map(b => b.dataset.kind)), ['tool-call', 'reasoning', 'tool-call']);
  assert.equal(await batch.locator('.block-body').count(), 0, 'batch shells are lightweight; all their detail bodies stay lazy');
  for (const [index, block] of batchItem.blocks.entries()) if (block.kind === 'tool-call') {
    assert.equal(await page.locator(`#${batchItem.id}-block-${index} .tool-ref`).textContent(),
      await page.locator(`#${block.relatedItemId} .tool-ref`).textContent());
  }
  assert.equal(await page.locator('.tool-record.item-error > details:not([open])').count(), 0);
  const errorDirections = await page.locator('.tool-record.item-error .tool-row').evaluateAll(rows => rows.map(row => row.dataset.direction));
  assert(errorDirections.includes('call') && errorDirections.includes('result'));
  assert.equal(jobRequests().length, 1);

  // Reverse the entire native-record sequence, not just agent groups or CSS
  // paint order. Headers, IDs, message-block order and lazy/open state survive.
  const chronologicalIds = allItems.map(item => item.id);
  const chronologicalGroups = expected.groups.map(group => group.id);
  const rosterIdentity = await page.locator('.roster-entry').evaluateAll(entries =>
    entries.map(entry => [entry.dataset.agentId, entry.querySelector('.agent-number').textContent]));
  const retained = await page.evaluateHandle(() => ({
    nodes: [...document.querySelectorAll('#timeline *')],
    details: [...document.querySelectorAll('#timeline details')].map(e => [e, e.open]),
    references: [...document.querySelectorAll('.tool-ref')].map(e => [e, e.textContent]),
    blocks: [...document.querySelectorAll('.record-blocks')].map(e => [e, [...e.children]]),
  }));
  const orderRequests = requests.filter(request => request.url().startsWith(origin)).length;
  await viewOrder.focus(); await page.keyboard.press('ArrowDown');
  assert.equal(await viewOrder.inputValue(), 'reverse', 'the native order control works from the keyboard');
  for (const direction of ['reverse', 'chronological', 'reverse', 'chronological']) {
    await viewOrder.selectOption(direction);
    const reversed = direction === 'reverse';
    assert.equal(await viewOrder.inputValue(), direction);
    assert.equal(await page.locator('#timeline-order-note').textContent(), reversed ? 'Newest first.' : 'Oldest first.');
    assert.deepEqual(await page.locator('.timeline-item').evaluateAll(items => items.map(item => item.id)),
      reversed ? [...chronologicalIds].reverse() : chronologicalIds);
    assert.deepEqual(await page.locator('#timeline > .activity-group').evaluateAll(items => items.map(item => item.id)),
      reversed ? [...chronologicalGroups].reverse() : chronologicalGroups);
    assert.deepEqual(await page.locator('.roster-entry').evaluateAll(entries =>
      entries.map(entry => [entry.dataset.agentId, entry.querySelector('.agent-number').textContent])),
      reversed ? [...rosterIdentity].reverse() : rosterIdentity, 'agent numbers stay attached to their instances');
    assert(await retained.evaluate(({ nodes, details, references, blocks }) =>
      nodes.every(node => node.isConnected) && nodes.length === document.querySelectorAll('#timeline *').length &&
      details.every(([element, open]) => element.open === open) &&
      references.every(([element, text]) => element.textContent === text) &&
      blocks.every(([element, children]) => children.every((child, index) => element.children[index] === child))),
    'reordering reuses every node, retains open state and references, and constructs no hidden detail bodies');
    for (const agent of expected.agents) {
      const visibleGroups = reversed ? [...expected.groups].reverse() : expected.groups;
      const firstGroup = visibleGroups.find(group => group.agentId === agent.id);
      assert.equal(await page.locator(`#agent-roster [data-agent-id="${agent.id}"] a`).getAttribute('href'), `#${firstGroup.id}`);
    }
    const upper = reversed ? toolOnlyResult : toolOnlyCall;
    const lower = reversed ? toolOnlyCall : toolOnlyResult;
    assert(await upper.evaluate(e => e.classList.contains('tool-pair-start')));
    assert(await lower.evaluate(e => e.classList.contains('tool-pair-end')));
    assert.equal(await upper.evaluate(e => e.nextElementSibling.id), await lower.getAttribute('id'));
    assert.equal(await upper.evaluate(e => getComputedStyle(e, '::after').borderTopWidth), '1px');
    assert.equal(await lower.evaluate(e => getComputedStyle(e, '::after').borderBottomWidth), '1px');
    if (reversed) {
      await roster.click();
      await page.waitForFunction(() => document.querySelector('#agent-roster [data-agent-id="agent-006"] a').getAttribute('aria-current') === 'location');
      const rootLink = page.locator('#agent-roster [data-agent-id="agent-001"] a');
      await rootLink.click();
      assert(page.url().endsWith(`#${expected.groups.findLast(group => group.agentId === 'agent-001').id}`));
      await page.waitForFunction(() => document.querySelector('#agent-roster [data-agent-id="agent-001"] a').getAttribute('aria-current') === 'location');
    }
  }
  await retained.dispose();
  assert.equal(requests.filter(request => request.url().startsWith(origin)).length, orderRequests,
    'changing order and navigation make no network reads');

  // Bulk expansion builds all supporting details locally, but not JSON payloads.
  // Collapse preserves attention-worthy diagnostics and reuses already-built DOM.
  const localRequests = requests.length;
  await page.locator('#technical-toggle').click();
  assert.equal(await page.locator('#technical-toggle').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.support-disclosure:not([open])').count(), 0);
  assert.equal(await page.locator('.json-payload[open]').count(), 0);
  const expandedElements = await page.locator('#timeline *').count();
  await page.locator('#technical-toggle').click();
  assert.equal(await page.locator('.support-disclosure[open]:not([data-keep-open])').count(), 0);
  assert(await page.locator('.item-error.message-card').count() >= 3);
  assert.equal(requests.length, localRequests);
  await page.locator('#technical-toggle').click();
  assert.equal(await page.locator('#timeline *').count(), expandedElements);
  const kinds = new Set(await page.locator('.timeline-item, .record-block').evaluateAll(items => items.map(i => i.dataset.kind)));
  for (const kind of ['user', 'system', 'developer', 'agent', 'reasoning', 'tool-call', 'tool-result', 'nested-tool',
    'image', 'shell', 'extension', 'notice', 'unknown', 'usage', 'context', 'session', 'handoff', 'return', 'rollover', 'lifecycle']) assert(kinds.has(kind), kind);

  // The assistant record is one card, with ordered, labeled native content blocks.
  assert.equal(await mixed.locator('.json-payload').count(), 1);
  assert.equal(await page.locator('h1').textContent(), 'Job Activity');
  assert.equal(await page.locator('#agent-directory > summary').textContent(), 'Agents and Frozen Instructions');
  assert.equal(await page.locator('#session-downloads > summary').textContent(), 'Source JSONL Downloads');
  assert.equal(await mixed.locator('.item-title').textContent(), 'Agent Message');
  assert.equal(await mixed.locator('.json-payload > summary').textContent(), 'JSON Payload');
  assert.deepEqual(await mixed.locator('.block-title').allTextContents(),
    ['Reasoning · Recorded', 'Text', 'Reasoning · Redacted', 'read', 'Text', 'bash']);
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
  const padded = blockWith('Whitespace padding preview.');
  assert.equal(await padded.locator('.preview-text').textContent(), 'Whitespace padding preview.');
  assert.equal(await padded.locator('.preview-toggle').isVisible(), false, 'trailing narrative padding is not more content');
  const paddedItem = allItems.find(item => item.blocks.some(block => block.text.startsWith('Whitespace padding preview.')));
  const paddedCard = page.locator(`#${paddedItem.id}`);
  await paddedCard.locator('.json-payload > summary').click();
  await paddedCard.locator('.json-payload pre').waitFor();
  assert.deepEqual(JSON.parse(await paddedCard.locator('.json-payload pre').textContent()), paddedItem.payload,
    'narrative whitespace is still exact in the original source');
  await paddedCard.locator('.json-payload > summary').click();
  const batchOutput = allItems.find(item => item.kind === 'tool-result' && item.callId === 'batch-bash');
  assert.equal(await page.locator(`#${batchOutput.id} .preview-text`).textContent(), 'batch result\n\n',
    'formatted tool output never loses its whitespace');
  const responsive = blockWith('Responsive wrapping example.');
  assert.equal(await responsive.locator('.preview-toggle').isVisible(), false);
  const image = page.locator('.item-attachment').first();
  await image.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll('.item-attachment')].some(img => img.complete && img.naturalWidth > 0));
  assert((await page.locator('.item-attachment').evaluateAll(images => images.map(i => i.src))).every(src => src.startsWith('data:image/png;base64,')));
  await page.locator('#agent-directory > summary').click();
  assert.equal(await page.locator('.agent-directory-row').count(), 7);
  assert.equal(await page.locator('#agent-tree pre').count(), 0);
  await page.locator('.agent-directory-row details > summary').first().click();
  await page.locator('#agent-tree pre').waitFor();
  assert.equal(await page.locator('#agent-tree pre').count(), 1);
  assert.equal(await page.locator('#agent-tree pre').textContent(), expected.agents[0].instructions);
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

  // Expanded source/table/preview state also survives reversal, including on
  // phones. Reciprocal links and bulk collapse/expansion work in either order.
  await mixed.locator('.json-payload > summary').click();
  const expandedState = await page.evaluateHandle(() => ({
    raw: document.querySelector('.json-payload[open] pre'),
    nested: [...document.querySelectorAll('.structured-nested[open]')],
  }));
  for (const width of [1280, 375, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await viewOrder.selectOption('reverse');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert(await expandedState.evaluate(({ raw, nested }) => raw.isConnected && raw.closest('details').open &&
      nested.length > 0 && nested.every(element => element.isConnected && element.open)));
    assert.deepEqual(JSON.parse(await mixed.locator('.json-payload pre').textContent()), expectedMixed.payload);
    await linkedCall.locator('.related-item').click();
    assert(page.url().endsWith(`#${expectedMixed.blocks[3].relatedItemId}`));
    await linkedResult.locator('.record-body > .related-item').click();
    assert(page.url().endsWith(`#${expectedMixed.id}-block-3`));
    assert(await linkedCall.locator('.block-body').isVisible());
    await page.locator('#technical-toggle').click();
    assert.equal(await page.locator('.support-disclosure[open]:not([data-keep-open])').count(), 0);
    assert.equal(await page.locator('.tool-record.item-error > details:not([open])').count(), 0);
    await page.locator('#technical-toggle').click();
    await viewOrder.selectOption('chronological');
  }
  await expandedState.dispose();
  await mixed.locator('.json-payload > summary').click();
  await page.setViewportSize({ width: 1280, height: 1000 });
  assert.equal(jobRequests().length, 1);

  // Fresh fragment navigation reaches records beyond the old first page, and
  // even blocks inside unbuilt compact records, using just one snapshot request.
  const lateResult = expected.groups.flatMap(group => group.items).slice(100).find(item => item.kind === 'tool-result' && !item.isError);
  assert(lateResult);
  for (const target of [lateResult.id, `${toolOnly.id}-block-0`, `${expectedMixed.id}-block-3`, `${batchItem.id}-block-2`]) {
    const fresh = await browser.newPage();
    let reads = 0;
    fresh.on('request', request => { if (request.url().includes('/api/jobs/')) reads++; });
    await fresh.goto(`${origin}/jobs/${flow.state.runId}#${target}`);
    await fresh.locator('.timeline-item').first().waitFor();
    assert.equal(await fresh.locator('.timeline-item').count(), expected.totalItems);
    assert(await fresh.locator(`#${target}`).isVisible());
    assert.equal(await fresh.locator('.json-payload[open], .json-payload pre').count(), 0);
    assert.equal(await fresh.locator('.compact-record .record-body').count(),
      target === lateResult.id || target.startsWith(`${toolOnly.id}-`) ? 1 : 0);
    await fresh.getByRole('combobox', { name: 'View order' }).selectOption('reverse');
    await fresh.evaluate(id => {
      history.replaceState(null, '', location.pathname);
      location.hash = id;
    }, target);
    await fresh.waitForFunction(id => {
      const rect = document.getElementById(id)?.getBoundingClientRect();
      return rect && rect.top >= 0 && rect.top < innerHeight;
    }, target);
    assert(await fresh.locator(`#${target}`).isVisible());
    assert.equal(await fresh.locator('.json-payload[open], .json-payload pre').count(), 0);
    assert.equal(reads, 1);
    await fresh.close();
  }

  // A later storage checkpoint cannot change details expanded from this page's
  // captured data. Only an explicit reload requests another complete snapshot.
  const savedNote = await page.locator('#snapshot-note').textContent();
  const oldReads = jobRequests().length;
  await flow.save();
  await page.locator('#technical-toggle').click();
  await page.locator('#technical-toggle').click();
  await page.waitForTimeout(350);
  assert.equal(await page.locator('#snapshot-note').textContent(), savedNote);
  assert.equal(jobRequests().length, oldReads);
  await viewOrder.selectOption('reverse');
  assert.equal(jobRequests().length, oldReads, 'order changes keep using the captured revision');
  await page.evaluate(() => history.replaceState(null, '', location.pathname));
  const nextSnapshot = page.waitForResponse(response => response.url().endsWith('/snapshot'));
  await page.reload(); await page.locator('.timeline-item').first().waitFor();
  assert.notEqual((await (await nextSnapshot).json()).revision, expected.revision);
  assert.equal(jobRequests().length, oldReads + 1);
  assert.equal(await page.locator('.timeline-item').count(), expected.totalItems);
  assert.equal(await page.locator('.compact-record .record-body').count(), 0, 'reload starts with deferred details again');
  assert.equal(await viewOrder.inputValue(), 'chronological', 'each visit defaults to recorded order');
  assert.deepEqual(await page.locator('.timeline-item').evaluateAll(items => items.map(item => item.id)), chronologicalIds);
  await page.goto(`${origin}/jobs/${interrupted.flow.state.runId}`);
  await page.locator('.timeline-item').first().waitFor();
  assert.match(await page.locator('#job-status').textContent(), /Archived.*Interrupted/);
  await page.locator('#technical-toggle').click();
  assert.match(await page.locator('#timeline').textContent(), /No matching result in this saved snapshot/);
  await page.goto(`${origin}/jobs/run-missing`);
  await page.waitForFunction(() => document.querySelector('#load-status').textContent.includes('unavailable'));
  assert.equal(await page.locator('.timeline-item').count(), 0);
  assert(await page.locator('#timeline-order').isDisabled());
  const failedReads = jobRequests().length;
  await page.waitForTimeout(350);
  assert.equal(jobRequests().length, failedReads, 'unavailable snapshots never retry automatically');
  const noJS = await browser.newPage({ javaScriptEnabled: false });
  await noJS.goto(`${origin}/jobs/${flow.state.runId}`);
  assert.match(await noJS.locator('noscript').textContent(), /never executes a job/);
  await noJS.close();
  assert.deepEqual(errors, []);
  console.log('Timeline browser passed: reversible full-view ordering, retained DOM/state and keyboard control, agent-owned sections and reading indicator, equal call/result rows, scoped tool references and adjacent pairs, atomic/lazy records, exact payloads, deep links, safe content/CSP, mobile layout and one static snapshot request.');
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await rm(directory, { recursive: true, force: true });
}
