// Assembled deployment: the real headless FLOOR entry point against the real NOC
// hub from the sibling refAInery-noc checkout. Proves both entry points speak the
// same contract end to end, and that losing NOC does not disturb a running FLOOR
// (RF-SYS-044, RF-SYS-046, RF-SYS-050). Offline: a fake Pi answers discovery and no
// provider is ever contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { access, appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { writeCatalog } from './helpers/catalog.mjs';
import { entry, jsonl, message, piSessionsFixture, transcriptEntries } from './helpers/pi-sessions.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const nocRoot = join(repoRoot, '..', 'refAInery-noc');
const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const skip = await access(join(nocRoot, 'source/floor-hub.js')).then(() => false,
  () => 'refAInery-noc is not checked out beside this repository');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const poll = async (describe, check, attempts = 200) => {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`timed out waiting for ${describe}`);
};

/** A Pi that answers discovery only, so no run and no provider request is possible. */
async function fakePi(t) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-noc-pi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'pi.mjs');
  const model = { provider: 'loopback', id: 'fixture', contextWindow: 65536, maxTokens: 2048,
    reasoning: false, input: ['text'] };
  await writeFile(executable, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
if (process.env.REFAINERY_PROBE_FILE) {
  const { socket } = JSON.parse(readFileSync(process.env.REFAINERY_PROBE_FILE));
  const client = createConnection(socket, () => client.write(JSON.stringify({ type: 'catalog',
    tools: [{ name: 'fixture_tool', description: 'Offline fixture', parameters: { type: 'object' } }], commands: [] }) + '\\n'));
  client.resume();
}
const argv = process.argv.slice(2);
if (argv.includes('--version') && !argv.includes('rpc')) { console.log('1.7.3'); process.exit(0); }
if (argv[0] !== '--mode' || argv[1] !== 'rpc') process.exit(1);
const model = ${JSON.stringify(model)};
createInterface({ input: process.stdin }).on('line', line => {
  const record = JSON.parse(line);
  // Hold worker startup (and therefore its seat) without contacting any model.
  if (argv.includes('--session-id')) return;
  const data = record.type === 'get_available_models' ? { models: [model] }
    : record.type === 'get_state' ? { model } : undefined;
  process.stdout.write(JSON.stringify({ type: 'response', id: record.id, success: true, data }) + '\\n');
});
`, { mode: 0o755 });
  await chmod(executable, 0o755);
  return executable;
}

/** A disposable FLOOR checkout: catalog, host policy, state, and an offline Pi profile. */
async function floorSandbox(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-noc-floor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  await mkdir(config, { recursive: true });
  await mkdir(join(root, 'tmp'));
  await writeCatalog(config);
  await writeFile(join(config, 'agents.json'), JSON.stringify({ schemaVersion: 3,
    agents: ['orchestrator', 'worker'], rootAgent: 'orchestrator', rootAgents: ['orchestrator'] }));
  await writeFile(join(config, 'host.json'), JSON.stringify({ schemaVersion: 1,
    defaultWorkingDirectory: root, defaultModel: { provider: 'loopback', model: 'fixture' },
    capacity: { loopback: 1 } }));
  return { root, config, pi: await fakePi(t) };
}

/** Start the real headless entry point and wait for it to report readiness. */
function startFloor(t, sandbox, keyFile, port) {
  const child = spawn(process.execPath, [join(repoRoot, 'source/floor-main.ts')], {
    cwd: repoRoot,
    env: { ...process.env, HOME: sandbox.root, PATH: '/usr/bin:/bin', TMPDIR: join(sandbox.root, 'tmp'),
      REFAINERY_CONFIG_DIR: sandbox.config, REFAINERY_STATE_DIR: join(sandbox.root, 'state'),
      REFAINERY_CACHE_DIR: join(sandbox.root, 'cache'), PI_CODING_AGENT_DIR: join(sandbox.root, 'pi'),
      PI_CODING_AGENT_SESSION_DIR: join(sandbox.root, 'sessions'),
      REFAINERY_PI_BIN: sandbox.pi, REFAINERY_FLOOR_MODULE_KEY_FILE: keyFile,
      REFAINERY_NOC_MODULE_PORT: String(port), PI_OFFLINE: '1', XDG_RUNTIME_DIR: join(sandbox.root, 'run') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  };
  t.after(stop);
  const logging = { output: '' };
  child.stdout.on('data', chunk => { logging.output += chunk; });
  child.stderr.on('data', chunk => { logging.output += chunk; });
  const state = () => child.exitCode === null && child.signalCode === null ? 'running'
    : `exited ${child.exitCode ?? child.signalCode}`;
  return { state, stop,
    ready: () => poll('FLOOR headless startup', () => {
      if (/headless mode/.test(logging.output)) return true;
      if (state() !== 'running') throw new Error(`FLOOR ${state()}: ${logging.output}`);
      return false;
    }) };
}

test('the real headless FLOOR serves readiness through the real NOC hub', { skip }, async t => {
  const { listenForFloor } = await import(join(nocRoot, 'source/floor-hub.js'));
  const sandbox = await floorSandbox(t);
  const keyFile = join(sandbox.root, 'module.key');
  await writeFile(keyFile, `${key}\n`, { mode: 0o600 });

  const hub = await listenForFloor({ port: 0, key, heartbeat: 200 });
  t.after(() => hub.close());
  assert.deepEqual(await hub.status(), { available: false }, 'FLOOR is not connected yet');

  const floor = startFloor(t, sandbox, keyFile, hub.port);
  await floor.ready();
  assert.equal(floor.state(), 'running');
  await poll('the hub to read FLOOR readiness', async () => (await hub.status()).available);
  assert.deepEqual(await hub.status(), { available: true, enabled: true, busy: false, halted: false });

  // NOC goes away. Accepted FLOOR work is unaffected, and a hub that comes back on
  // the same address reads the coordinator's current state instead of an empty one.
  const { port } = hub;
  await hub.close();
  await delay(300);
  assert.equal(floor.state(), 'running', 'losing NOC does not stop FLOOR');
  const replacement = await listenForFloor({ port, key, heartbeat: 200 });
  t.after(() => replacement.close());
  const status = await poll('FLOOR to reconnect', async () => {
    const value = await replacement.status();
    return value.available ? value : false;
  });
  assert.equal(status.enabled, true, 'the reconnected view is live coordinator state');
});

async function deployment(t) {
  const { listenForFloor } = await import(join(nocRoot, 'source/floor-hub.js'));
  const sandbox = await floorSandbox(t);
  const keyFile = join(sandbox.root, 'module.key');
  await writeFile(keyFile, `${key}\n`, { mode: 0o600 });
  const hub = await listenForFloor({ port: 0, key });
  t.after(hub.close);
  return { hub, sandbox, keyFile };
}

async function clients(t, sandbox, hub) {
  const { createPatStore } = await import(join(nocRoot, 'source/pats.js'));
  const { listenForWeb } = await import(join(nocRoot, 'source/web.js'));
  const { listenForControl } = await import(join(nocRoot, 'source/control.js'));
  const pat = `rfn_${'a'.repeat(64)}`;
  const pats = createPatStore(() => [pat]);
  t.after(pats.close);
  await pats.refresh();
  const web = await listenForWeb({ hub, pats, port: 0 });
  t.after(web.close);
  const path = join(sandbox.root, 'noc', 'control.sock');
  const control = await listenForControl({ hub, pats, path });
  t.after(() => control.close());
  const cli = (type, params) => new Promise((resolve, reject) => {
    const socket = connect(path, () => socket.write(`${JSON.stringify({ type, pat, ...params })}\n`));
    socket.setEncoding('utf8').setTimeout(3000, () => socket.destroy(new Error('Timeout')));
    let reply = '';
    socket.on('data', chunk => { reply += chunk; }).on('error', reject).on('end', () => resolve(JSON.parse(reply)));
  });
  const base = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: `Bearer ${pat}` };
  const read = resource => fetch(`${base}${resource}`, { headers });
  const post = (resource, type, params) => fetch(`${base}${resource}`, { method: 'POST', body: JSON.stringify(params),
    headers: { ...headers, Origin: base, 'X-refAInery-Request': type, 'Content-Type': 'application/json' } });
  const submit = params => post('/api/requests', 'submit', params);
  const cancel = (id, operationId) => post(`/api/requests/${id}/cancel`, 'cancel', { operationId });
  return { base, pat, read, post, submit, cancel, cli };
}

test('NOC serves filtered transcripts, inline media, configuration, and durable read receipts through FLOOR', { skip, timeout: 20000 }, async t => {
  const { hub, sandbox, keyFile } = await deployment(t);
  const files = await piSessionsFixture(sandbox.root);
  const [mixed] = transcriptEntries();
  const image = { type: 'image', mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' };
  await appendFile(files.managed, jsonl(mixed, entry('message', 'media', 'mixed', { message: { role: 'user', content: [image] } })));
  await appendFile(files.desktop, jsonl(message('assistant', 'desktop-answer', 'ask', '## Summary\n\n**Saved** reply.')));
  let floor = startFloor(t, sandbox, keyFile, hub.port);
  const connected = () => poll('FLOOR readiness', async () => (await hub.status()).enabled);
  await connected();
  const { read, post, base, pat } = await clients(t, sandbox, hub);
  const list = async () => (await (await read('/api/pi-sessions')).json()).sessions;
  const sessions = await list();
  assert.equal(sessions.length, 2);
  assert(sessions.every(session => session.unread && !('revision' in session)));
  const managed = sessions.find(session => session.managed), ordinary = sessions.find(session => !session.managed);
  const path = `/api/pi-sessions/${managed.key}`;
  assert.match(await (await read('/sessions')).text(), /Pi sessions/);
  assert.equal((await read(`/sessions/${managed.key}`)).status, 200);
  assert.match((await read(`/sessions/${managed.key}`)).headers.get('content-security-policy'), /img-src 'self' data:/);
  assert.equal((await read('/assets/bootstrap.min.css')).status, 200);
  const basic = await (await read(`${path}?tier=2&errors=0`)).json(), deep = await (await read(`${path}?tier=4`)).json();
  assert.match(JSON.stringify(basic.entries), /Formatted reply/);
  assert(basic.entries.some(item => item.body.some(block => block.format === 'image' && block.data === image.data)));
  assert.doesNotMatch(JSON.stringify(basic), /Activity arguments|do-not-display-redacted-text/);
  assert.match(JSON.stringify(deep.entries), /Activity arguments/);
  assert.equal((await read(`${path}?after=wrong`)).status, 400);
  assert.equal((await read(`${path}/statistics/responses?offset=0`)).status, 200);
  assert.equal((await post(`${path}/prompt`, 'submit', { prompt: 'managed cannot resume' })).status, 409);
  const config = await (await read('/api/config?refresh=1')).json();
  assert.equal(config.rootAgent, 'orchestrator');
  assert.equal(config.pi.version, '1.7.3');
  assert.equal(config.tools[0].name, 'fixture_tool');
  assert.equal((await post(`${path}/read`, 'wrong')).status, 403);
  assert.equal((await post(`${path}/read`, 'read')).status, 200);
  assert.equal((await list()).find(s => s.key === ordinary.key).unread, true);
  assert.equal((await post('/api/pi-sessions/read', 'read')).status, 200);
  assert((await list()).every(s => !s.unread));

  await floor.stop();
  assert.equal((await read(path)).status, 503);
  await rm(join(sandbox.root, 'cache'), { recursive: true });
  floor = startFloor(t, sandbox, keyFile, hub.port);
  await connected();
  assert((await list()).every(s => !s.unread));
  const live = await read(`/api/pi-sessions/events?key=${managed.key}`);
  const reader = live.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));
  assert.match((await reader.read()).value, /event: session/);
  await appendFile(files.managed, jsonl(message('assistant', 'later', 'media', 'Saved during the live stream')));
  let frame = '';
  while (!frame.includes('event: session')) {
    const next = await reader.read();
    assert(!next.done, 'live detail stream ended before the saved update');
    frame += next.value;
  }
  await reader.cancel();
  assert.deepEqual((await list()).filter(s => s.unread).map(s => s.key), [managed.key]);

  if (process.env.REFAINERY_TEST_CHROMIUM) {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ executablePath: process.env.REFAINERY_TEST_CHROMIUM, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
    const errors = [], external = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.url().startsWith('https://example.org/')) external.push(request.url()); });
    await page.goto(base);
    await page.getByLabel('Personal access token').fill(pat);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('heading', { name: 'Pi sessions' }).waitFor();
    await page.waitForFunction(() => !!getComputedStyle(document.body).getPropertyValue('--bs-body-font-family'));
    const list = page.locator('#sessions');
    await list.getByRole('link', { name: 'Managed conversation' }).waitFor();
    assert.equal(await list.getByText('Desktop conversation').count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
    if (process.env.REFAINERY_SCREENSHOTS) await page.screenshot({ path: join(process.env.REFAINERY_SCREENSHOTS, 'noc-mobile.png') });
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.getByRole('button', { name: 'All', exact: true }).click();
    await list.getByText('Latest answer: Summary Saved reply.').waitFor();
    if (process.env.REFAINERY_SCREENSHOTS) await page.screenshot({ path: join(process.env.REFAINERY_SCREENSHOTS, 'noc-desktop.png') });
    await page.setViewportSize({ width: 375, height: 820 });
    await page.getByRole('link', { name: 'Goal Desk' }).click();
    await page.getByRole('heading', { name: 'Goal Desk' }).waitFor();
    await page.getByRole('link', { name: 'Pi sessions' }).click();
    await page.getByRole('button', { name: 'Active configuration' }).click();
    await page.getByRole('dialog').getByText('orchestrator', { exact: true }).first().waitFor();
    await page.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('link', { name: /Managed conversation/ }).click();
    await page.getByRole('heading', { name: 'Managed conversation' }).waitFor();
    await page.getByText('Formatted reply', { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('#session-entries img')?.naturalWidth === 1);
    assert.equal(await page.evaluate(() => !!window.pwned), false);
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);

    const events = (status, response) => response.url().includes('/api/pi-sessions/events?key=') && response.status() === status;
    const unavailable = page.waitForResponse(response => events(503, response), { timeout: 8000 });
    await floor.stop();
    await unavailable;
    const reconnected = page.waitForResponse(response => events(200, response), { timeout: 8000 });
    floor = startFloor(t, sandbox, keyFile, hub.port);
    await connected();
    await reconnected;
    await appendFile(files.managed, jsonl(message('assistant', 'reconnected', 'later', 'Saved after browser reconnected')));
    await page.getByText('Saved after browser reconnected', { exact: true }).waitFor({ timeout: 5000 });
    await floor.stop();
    await poll('FLOOR disconnect', () => !hub.floorConnected());
    await page.getByRole('link', { name: '← All sessions' }).click();
    await page.getByText(/No headless FLOOR is connected to NOC/).waitFor({ timeout: 5000 });
    assert.equal(await page.getByText('No saved Pi sessions.').count(), 0);
  }
});

test('NOC web and CLI submit to the same real headless FLOOR with no available provider seat', { skip }, async t => {
  const { hub, sandbox, keyFile } = await deployment(t);
  const floor = startFloor(t, sandbox, keyFile, hub.port);
  await floor.ready();
  await poll('FLOOR registration', async () => (await hub.status()).enabled);
  const { read, submit, cli } = await clients(t, sandbox, hub);
  assert.deepEqual(await (await read('/api/roots')).json(), { defaultRoot: 'orchestrator', roots: ['orchestrator'] });
  const goal = '  Multiline 目標\n  ' + 'a'.repeat(180) + ' PRIVATE_SUFFIX  ';
  const cliGoal = `${goal} cli  `;
  const body = { goal, root: 'orchestrator', priority: 'background' };
  assert.equal((await submit({ ...body, root: 'worker', operationId: 'excluded' })).status, 400);
  assert.equal((await cli('submit', { ...body, root: 'worker', operationId: 'excluded' })).status, 400);
  assert.deepEqual(await (await read('/api/requests')).json(), []);
  const holding = await (await submit({ ...body, operationId: 'occupy' })).json();
  await poll('the fixture to occupy its only provider seat', async () => (await (await read(`/api/requests/${holding.requestId}`)).json()).status === 'running');
  const webReply = await submit({ ...body, operationId: 'web' });
  assert.equal(webReply.status, 202);
  const fromWeb = await webReply.json();
  const cliReply = await cli('submit', { ...body, goal: cliGoal, operationId: 'cli' });
  assert.equal(cliReply.status, 202);
  assert.notEqual(fromWeb.requestId, cliReply.body.requestId);
  assert.equal(fromWeb.runId, null);
  assert.equal(cliReply.body.runId, null);
  const list = await (await read('/api/requests')).json();
  for (const requestId of [fromWeb.requestId, cliReply.body.requestId]) {
    const row = list.find(row => row.id === requestId);
    assert.equal(row.status, 'queued');
    assert.equal(row.title.length, 180);
    assert.equal(row.title.includes('PRIVATE_SUFFIX'), false);
    assert.equal('goal' in row || 'prompt' in row, false);
  }
  const db = new DatabaseSync(join(sandbox.root, 'state', 'coordinator.sqlite'), { readOnly: true });
  try {
    const get = db.prepare('SELECT prompt, root_agent, priority, source FROM requests WHERE id = ?');
    for (const [id, prompt, source] of [[fromWeb.requestId, goal, 'web'], [cliReply.body.requestId, cliGoal, 'cli']]) {
      assert.deepEqual({ ...get.get(id) }, { prompt, root_agent: body.root, priority: body.priority, source });
    }
  } finally { db.close(); }
  const boundary = '🎯'.repeat(32768);
  for (const [n, goal] of [undefined, 42, ' \n ', `${boundary}x`].entries()) {
    const params = { ...body, goal, operationId: `invalid-${n}` };
    assert.equal((await submit(params)).status, 400);
    assert.equal((await cli('submit', params)).status, 400);
  }
  const boundaryBody = { ...body, goal: boundary, operationId: 'boundary' };
  assert.equal((await submit(boundaryBody)).status, 202);
  const same = await cli('submit', boundaryBody);
  assert.equal(same.status, 202);
  assert.deepEqual(same.body, await (await submit(boundaryBody)).json(), 'switching clients does not create a second operation');
});

// Forward real RPC frames except for one selected command or its application reply.
async function faultLink(t, hub) {
  const proxy = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(proxy, 'listening');
  let fault, dropped;
  proxy.on('connection', floor => {
    const upstream = new WebSocket(`ws://127.0.0.1:${hub.port}/modules/floor`, floor.protocol,
      { headers: { Authorization: `Bearer ${key}` } });
    const disconnect = () => { floor.terminate(); upstream.terminate(); };
    for (const ws of [floor, upstream]) ws.on('error', disconnect).on('close', disconnect);
    const backlog = [];
    floor.on('message', raw => {
      const msg = JSON.parse(raw);
      if (fault?.reply === msg.id && fault?.reply !== undefined) {
        dropped = msg.result;
        fault = undefined;
        disconnect();
      } else if (upstream.readyState === WebSocket.OPEN) upstream.send(raw.toString());
      else backlog.push(raw.toString());
    });
    upstream.on('open', () => { for (const frame of backlog.splice(0)) upstream.send(frame); });
    upstream.on('message', raw => {
      const msg = JSON.parse(raw);
      if (fault && msg.method === fault.method) {
        if (fault.before) { fault = undefined; disconnect(); return; }
        fault.reply = msg.id;
      }
      floor.send(raw.toString());
    });
  });
  t.after(() => new Promise(resolve => {
    for (const ws of proxy.clients) ws.terminate();
    proxy.close(resolve);
  }));
  return { port: proxy.address().port, drop(method, before = false) { fault = { method, before }; dropped = undefined; },
    dropped: () => dropped };
}

test('durable submit and cancel survive a lost reply, FLOOR crash and reconnect without reapplying', { skip }, async t => {
  const { hub, sandbox, keyFile } = await deployment(t);
  const link = await faultLink(t, hub);
  let floor = startFloor(t, sandbox, keyFile, link.port);
  const connected = () => poll('FLOOR registration', async () => (await hub.status()).enabled);
  await floor.ready();
  await connected();
  const { read, submit, cancel, cli } = await clients(t, sandbox, hub);
  const query = (sql, ...params) => {
    const db = new DatabaseSync(join(sandbox.root, 'state', 'coordinator.sqlite'), { readOnly: true });
    try { return db.prepare(sql).get(...params); } finally { db.close(); }
  };
  const saved = id => query('SELECT receipt FROM command_receipts WHERE operation_id = ?', id)?.receipt;
  const request = id => query('SELECT status, cancel_requested, updated_at FROM requests WHERE id = ?', id);
  const unknown = async response => {
    assert.equal(response.status, 504);
    assert.match((await response.json()).error, /outcome unknown/);
  };
  const holding = await (await submit({ goal: 'hold the only seat', operationId: 'hold' })).json();
  await poll('fixture to hold its seat', () => request(holding.requestId)?.status === 'running');

  const beforeSubmit = { goal: 'untouched before delivery', operationId: 'before-submit' };
  link.drop('floor.submit', true);
  await unknown(await submit(beforeSubmit));
  assert.equal(saved(beforeSubmit.operationId), undefined);
  assert.equal(query('SELECT count(*) n FROM requests WHERE source_key = ?', beforeSubmit.operationId).n, 0);
  const unavailable = await read(`/api/request-state/${holding.requestId}`);
  assert.equal(unavailable.status, 503, 'a disconnected FLOOR cannot answer authoritative state');
  await connected();
  const early = await cli('submit', beforeSubmit);
  assert.equal(early.status, 202);
  assert.equal(early.body.status, 'queued');

  link.drop('floor.cancel', true);
  await unknown(await cancel(early.body.requestId, 'before-cancel'));
  assert.equal(saved('before-cancel'), undefined);
  assert.equal(request(early.body.requestId).cancel_requested, 0);
  await connected();
  assert.equal((await cli('cancel', { id: early.body.requestId, operationId: 'before-cancel' })).status, 202);

  const input = { goal: '  first acceptance is immutable  ', root: 'orchestrator', operationId: 'after-submit' };
  link.drop('floor.submit');
  await unknown(await submit(input));
  const accepted = link.dropped();
  assert.deepEqual(accepted, { requestId: accepted.requestId, runId: null, status: 'queued' });
  assert.deepEqual(JSON.parse(saved(input.operationId)), accepted);
  await connected();

  link.drop('floor.cancel');
  await unknown(await cancel(accepted.requestId, 'after-cancel'));
  const cancelled = link.dropped();
  assert.deepEqual(cancelled, { requestId: accepted.requestId, cancellationAccepted: true });
  assert.deepEqual(JSON.parse(saved('after-cancel')), cancelled);
  const settled = request(accepted.requestId);
  assert.equal(settled.status, 'cancelled');
  assert.equal(settled.cancel_requested, 1);

  await floor.stop();
  // Replay must not consult the changed root allowlist or current request status.
  await writeFile(join(sandbox.config, 'agents.json'), JSON.stringify({ schemaVersion: 3,
    agents: ['orchestrator', 'worker'], rootAgent: 'worker', rootAgents: ['worker'] }));
  floor = startFloor(t, sandbox, keyFile, link.port);
  await floor.ready();
  await connected();
  assert.deepEqual(await (await read('/api/roots')).json(), { defaultRoot: 'worker', roots: ['worker'] });
  assert.deepEqual(await cli('submit', input), { status: 202, body: accepted });
  assert.deepEqual(await cli('cancel', { id: accepted.requestId, operationId: 'after-cancel' }), { status: 202, body: cancelled });
  assert.equal((await submit({ ...input, goal: 'different' })).status, 409);
  assert.equal((await cancel(early.body.requestId, 'after-cancel')).status, 409);
  assert.equal((await cancel(accepted.requestId, input.operationId)).status, 409, 'IDs are shared across command methods');
  assert.equal(query('SELECT count(*) n FROM requests WHERE source_key = ?', input.operationId).n, 1);
  assert.deepEqual(request(accepted.requestId), settled, 'replay did not change the stored cancellation');
  assert.equal((await read(`/api/requests/${accepted.requestId}`)).status, 404, 'active-only detail stays active-only');
  assert.deepEqual(await (await read(`/api/request-state/${accepted.requestId}`)).json(),
    { id: accepted.requestId, status: 'cancelled', runId: null, cancelRequested: true });
});
