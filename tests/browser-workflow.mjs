// Shared backend viewer check against a real Pi run with scripted responses.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { Store } from '../source/backend/storage.ts';
import { createAppServer } from '../source/server.ts';

if (!process.env.REFAINERY_CHECK_STORAGE) throw Error('Run via refinery.py test check');
const server=createAppServer(undefined,new Store(process.env.REFAINERY_CHECK_STORAGE),'test');
let browser;
try {
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin=`http://127.0.0.1:${server.address().port}`;
  browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1280,height:1000}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin+'/v1');await page.waitForSelector('.floor-bar');
  assert.ok(await page.locator('#test-notice').isVisible());
  assert.match(await page.locator('#snapshot-time').textContent(),/TEST saved workflow/);
  assert.match(await page.locator('#outcome-chart').textContent(),/decisions recorded/);
  assert.match(await page.locator('#configuration-models').textContent(),/faux \/ scripted-workflow/);
  const savedModel=(await (await fetch(origin+'/api/v1/preview')).json()).runs[0].checkpoints[0].configuration.models[0];
  assert.ok((await page.locator('#configuration-models').textContent()).includes(
    `Pi context threshold: >${(savedModel.contextWindow-savedModel.compactionReserveTokens).toLocaleString('en-US')}`));
  await page.locator('.floor-job-button').last().click();
  const inspector=page.locator('.floor-inspector');
  assert.match(await inspector.textContent(),/Plan history/);
  assert.match(await inspector.textContent(),/Requested: scripted-workflow/);
  assert.match(await inspector.textContent(),/Actual \(provider-reported\): unknown/);
  await inspector.getByText(/Plan history/).click();
  assert.match(await inspector.textContent(),/000001.md/);assert.match(await inspector.textContent(),/000002.md/);
  // Historical seconds-long bars can overlap at minimum pixel width as the
  // current-time axis grows. Use the real job list, not a forced/hidden click.
  await inspector.getByRole('button',{name:/^subagent:/}).last().click();
  assert.match(await inspector.textContent(),/Decision recorded/);
  assert.match(await inspector.textContent(),/Markdown handover/);
  const link=await inspector.locator('a.transcript-link').getAttribute('href');
  const documents=(await (await fetch(origin+'/api/v1/preview')).json()).runs[0].sessions;
  assert.ok(documents.some(d=>d.url===link));
  assert.ok(documents.some(d=>d.path==='sessions/orchestrator.jsonl'));
  for(const doc of documents) {
    const exported=await browser.newPage();exported.on('pageerror',e=>errors.push(e.message));
    const response=await exported.goto(origin+doc.url);
    assert.match(response.headers()['content-security-policy'],/script-src 'self'/);
    await exported.waitForSelector('#session-messages .assistant-message');
    assert.match(await exported.locator('#session-title').textContent(),/Pi session/);
    assert.match(await exported.locator('#session-messages').textContent(),/scripted/i);
    const tool=exported.locator('summary').filter({hasText:/Tool call:/}).first();
    await tool.click();assert.equal(await tool.evaluate(element=>element.parentElement.open),true);
    const download=exported.waitForEvent('download');
    await exported.getByRole('link',{name:'Download JSONL',exact:true}).click();
    assert.match((await download).suggestedFilename(),/\.jsonl$/);
    const html=exported.waitForEvent('download');
    await exported.getByRole('button',{name:'Download HTML view',exact:true}).click();
    assert.match((await html).suggestedFilename(),/\.html$/);
    await exported.getByLabel('System messages',{exact:true}).check();
    assert.ok(await exported.locator('summary').filter({hasText:'Prompt sections and tool declarations'}).count()>0);
    for(const width of [1280,375]) {
      await exported.setViewportSize({width,height:1000});
      assert.ok(await exported.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    }
    await exported.close();
  }
  await page.locator('#refresh-preview').click();await page.waitForFunction(()=>!document.querySelector('#refresh-preview').disabled);
  assert.equal(await page.locator('.floor-bar[aria-pressed="true"]').count(),1);
  for(const width of [1280,375]) {
    await page.setViewportSize({width,height:1000});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  // A blocked goal shows unfinished work, not a final-completion summary.
  const pausedServer = createAppServer(undefined,
    new Store(process.env.REFAINERY_CHECK_STORAGE + '/blocked-before-dispatch'), 'test');
  await new Promise(resolve => pausedServer.listen(0, '127.0.0.1', resolve));
  try {
    const pausedPage = await browser.newPage();
    pausedPage.on('pageerror', error => errors.push(error.message));
    await pausedPage.goto(`http://127.0.0.1:${pausedServer.address().port}/v1`);
    await pausedPage.waitForSelector('.floor-job-button');
    await pausedPage.locator('.floor-job-button').last().click();
    const pausedInspector = pausedPage.locator('.floor-inspector');
    assert.match(await pausedInspector.textContent(), /waiting-for-user/);
    await pausedInspector.getByText('Unfinished goal summary', { exact: true }).click();
    assert.ok(await pausedInspector.getByText('Which target should be used?', { exact: true }).isVisible());
    assert.equal(await pausedInspector.getByText('Final outcome summary', { exact: true }).count(), 0);
    await pausedPage.close();
  } finally {
    await new Promise(resolve => { pausedServer.close(resolve); pausedServer.closeAllConnections(); });
  }
  assert.deepEqual(errors,[]);
  if(process.env.REFAINERY_SCREENSHOT) await page.screenshot({path:process.env.REFAINERY_SCREENSHOT,fullPage:true});
  console.log('Scripted workflow browser passed: timeline, journal documents, model identities, native JSONL viewers, controls, JSONL/HTML downloads, refresh and mobile layout.');
} finally {
  await browser?.close();await new Promise(r=>{server.close(r);server.closeAllConnections()});
}
