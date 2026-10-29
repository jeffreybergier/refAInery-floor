// Real native-session rotation and viewer routing; faux provider only.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { runOnce } from '../source/backend/runner.ts';
import { Store } from '../source/backend/storage.ts';
import { loadProduction } from '../source/backend/workflow.ts';
import { createAppServer } from '../source/server.ts';
import { configRoot, modelConfiguration } from '../source/environment.ts';

if (!process.env.REFAINERY_CHECK_STORAGE) throw new Error('Run through test check');
const storage = join(process.env.REFAINERY_CHECK_STORAGE, 'rotation-browser');
await mkdir(storage);
const model = await modelConfiguration(configRoot), prompt = 'Verify conversation history remains inspectable.';
const handover = 'Continue the saved plan in a fresh conversation; this is not the customer summary.';
await runOnce({ storage, config: configRoot, prompt, selectedModel: model.model,
  registryURL: join(configRoot, model.registry), apiKey: '', contextWindow: 60000,
  compactionReserveTokens: 20000, scenario: { prompt, responses: [
    { agent: 'orchestrator', text: 'Context observations for handoff. '.repeat(6000),
      tool: 'update_plan', arguments: { plan: [{ step: 'Verify history', status: 'in_progress' }] } },
    { agent: 'orchestrator', text: handover },
    { agent: 'orchestrator', tool: 'update_goal', arguments: { status: 'complete' } },
    { agent: 'orchestrator', text: 'Customer summary: history verified.' },
  ] } });
const store = new Store(storage), data = await loadProduction(store), run = data.runs[0];
const conversations = run.checkpoints.at(-1).orchestrator.sessions;
assert.equal(conversations.length, 2);
const server = createAppServer(undefined, store, 'test');
let browser;
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/v1'); await page.waitForSelector('.floor-job-button');
  const inspector = page.locator('.floor-inspector');
  for (const [index, conversation] of conversations.entries()) {
    await page.locator('.floor-job-button').first().click();
    await inspector.getByText('Orchestrator conversations (2)', { exact: true }).click();
    const document = run.sessions.find(saved => saved.sessionId === conversation.sessionId);
    assert.equal(await inspector.getByRole('link', { name: conversation.sessionPath, exact: true }).getAttribute('href'), document.url);
    await inspector.getByRole('button', { name: /^orchestrator:/ }).nth(index).click();
    const href = await inspector.locator('a.transcript-link').getAttribute('href');
    assert(href.startsWith(document.url));
    if (index === 0) {
      assert.match(await inspector.textContent(), /Markdown handover/);
      assert((await inspector.textContent()).includes(handover));
    } else assert.equal(await inspector.getByText(handover, { exact: true }).count(), 0);
    const native = await browser.newPage(); native.on('pageerror', error => errors.push(error.message));
    await native.goto(origin + href); await native.waitForSelector('#session-messages .assistant-message');
    assert((await native.locator('#session-messages').textContent()).includes('get_goal'));
    await native.close();
  }
  assert.equal(errors.length, 0);
  console.log('Orchestrator rotation browser passed: distinct session links, retired handover, both native viewers.');
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
