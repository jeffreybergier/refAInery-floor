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
import { appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { writeCatalog } from './helpers/catalog.mjs';
import { siblingGate } from './helpers/sibling.mjs';
import { entry, jsonl, message, piSessionsFixture, transcriptEntries } from './helpers/pi-sessions.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const nocRoot = join(repoRoot, '..', 'refAInery-noc');
const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const skip = await siblingGate(nocRoot, 'source/floor-hub.js');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const poll = async (describe, check, attempts = 200) => {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`timed out waiting for ${describe}`);
};

/** A Unix domain address carries 107 path bytes (Linux `sun_path`). FLOOR binds its worker
 * and catalog probe sockets inside a `mkdtemp` directory of the TMPDIR it is handed, and
 * this suite binds its own NOC control socket inside the sandbox, so a layout that outgrows
 * that budget surfaces as an opaque EINVAL from listen() and a job that is silently recorded
 * as interrupted. The harness runs every suite against a `.test-env` directory inside the
 * checkout, which is what makes the budget tight here, so the fixture checks it up front and
 * names the cause. `xxxxxx` stands for mkdtemp's six random bytes. */
const maxSocketPath = 107;
const socketBudget = root => [join(tmpdir(), 'refainery-pi-xxxxxx', 'worker.sock'),
  join(tmpdir(), 'refainery-probe-xxxxxx', 'probe.sock'), join(root, 'noc', 'control.sock')];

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
  for (const path of socketBudget(root)) {
    assert.ok(path.length <= maxSocketPath,
      `${path} is ${path.length} bytes and a Unix socket address holds ${maxSocketPath};
       the FLOOR sandbox would bind no worker or catalog probe socket`);
  }
  const config = join(root, 'config');
  await mkdir(config, { recursive: true });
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
    // The entry point's own temp roots stay at the harness TMPDIR: nesting them under the
    // sandbox would push every worker and probe socket past the 107-byte address limit.
    env: { ...process.env, HOME: sandbox.root, PATH: '/usr/bin:/bin', TMPDIR: tmpdir(),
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
    // The entry point owns its own shutdown, so a real signal is the only way to end it.
    kill: signal => child.kill(signal),
    exited: () => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, 'exit'),
    logs: () => logging.output,
    ready: () => poll('FLOOR headless startup', () => {
      if (/headless mode/.test(logging.output)) return true;
      if (state() !== 'running') throw new Error(`FLOOR ${state()}: ${logging.output}`);
      return false;
    }) };
}

// @relation(RF-SWT-FLOOR-080, scope=range_start, role=Test)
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
// @relation(RF-SWT-FLOOR-080, scope=range_end)

/** floor.roots carries the agent catalog (model, thinking levels, delegation edges)
 * beside the root list; the offline fixture Pi offers no probed levels. */
// @relation(RF-SWT-FLOOR-155, scope=range_start, role=Test)
const fixtureCatalog = rootAgent => ({ defaultRoot: rootAgent, roots: [rootAgent], agents: [
  { id: 'orchestrator', name: 'Orchestrator', model: { provider: 'loopback', model: 'fixture' },
    thinkingLevel: null, thinkingLevels: [], defaultThinkingLevel: null, allowedAgents: ['worker'] },
  { id: 'worker', name: 'Worker', model: { provider: 'loopback', model: 'fixture' },
    thinkingLevel: null, thinkingLevels: [], defaultThinkingLevel: null, allowedAgents: [] },
] });
// @relation(RF-SWT-FLOOR-155, scope=range_end)

async function deployment(t) {
  const { listenForFloor } = await import(join(nocRoot, 'source/floor-hub.js'));
  const sandbox = await floorSandbox(t);
  const keyFile = join(sandbox.root, 'module.key');
  await writeFile(keyFile, `${key}\n`, { mode: 0o600 });
  const hub = await listenForFloor({ port: 0, key });
  t.after(hub.close);
  return { hub, sandbox, keyFile };
}

// @relation(RF-SYST-045, scope=range_start, role=Test)
test('headless FLOOR serves NOC without a discoverable Gufo endpoint', { skip }, async t => {
  const { hub, sandbox, keyFile } = await deployment(t);
  await writeFile(join(sandbox.config, 'host.json'), JSON.stringify({ schemaVersion: 1,
    defaultModel: { provider: 'gufo' }, capacity: { gufo: 'auto' } }));
  const floor = startFloor(t, sandbox, keyFile, hub.port);
  await floor.ready();
  await poll('FLOOR registration', async () => (await hub.status()).enabled);
  assert.deepEqual((await hub.call('floor.roots')).result.roots, ['orchestrator']);
  const result = await hub.call('floor.submit', { goal: 'Needs Gufo', root: 'orchestrator',
    priority: 'background', source: 'web', operationId: 'offline-gufo' });
  assert.equal(result.status, 503);
  assert.deepEqual((await hub.call('floor.requests')).result, []);
  assert.deepEqual(await hub.status(), { available: true, enabled: true, busy: false, halted: false });
});
// @relation(RF-SYST-045, scope=range_end)

// @relation(RF-SWT-FLOOR-081, scope=range_start, role=Test)
test('the headless entry point wires the coordinator to the NOC module channel', { skip, timeout: 60000 }, async t => {
  const { hub, sandbox, keyFile } = await deployment(t);
  const files = await piSessionsFixture(sandbox.root);
  const floor = startFloor(t, sandbox, keyFile, hub.port);
  await floor.ready();
  await poll('FLOOR registration', async () => (await hub.status()).enabled);

  // Roots and active goals come from the coordinator's own configuration and queue.
  // @relation(RF-SWT-FLOOR-155, scope=line, role=Test)
  assert.deepEqual((await hub.call('floor.roots')).result, fixtureCatalog('orchestrator'));
  // @relation(RF-SWT-FLOOR-155, scope=line, role=Test)
  const submitted = (await hub.call('floor.submit', { goal: '  Prove   the wiring  ', root: 'orchestrator',
    priority: 'background', source: 'web', operationId: 'headless-wiring' })).result;
  // @relation(RF-SWT-FLOOR-122, scope=line, role=Test)
  assert.deepEqual(submitted, { requestId: submitted.requestId, runId: null, status: 'queued', timeBound: '8h' });
  const started = await poll('the request to leave the queue', async () => {
    const state = (await hub.call('floor.requestState', { id: submitted.requestId })).result;
    return state && state.status !== 'queued' ? state : false;
  });
  assert.equal(started.cancelRequested, false);
  const active = (await hub.call('floor.requests')).result;
  assert.deepEqual(active.map(row => row.id), [submitted.requestId]);
  assert.equal(active[0].title, 'Prove the wiring');
  assert.equal(active[0].root, 'orchestrator');
  assert.deepEqual(await hub.call('floor.requestState', { id: 'bogus' }), { status: 400 },
    'a malformed request id is refused before the queue is read');
  assert.deepEqual(await hub.call('floor.requestState', { id: 'request-never-queued' }), { status: 404 },
    'an unknown request is a definite not-found');
  assert.deepEqual(await hub.call('floor.requests', { id: 'request-never-queued' }), { status: 404 },
    'an unknown active-goal id is a definite not-found');

  const cancelled = await hub.call('floor.cancel',
    { requestId: submitted.requestId, operationId: 'headless-cancel' });
  assert.deepEqual(cancelled.result, { requestId: submitted.requestId, cancellationAccepted: true });
  await poll('the cancellation to be recorded', async () =>
    (await hub.call('floor.requestState', { id: submitted.requestId })).result.cancelRequested);

  // The entry point, not NOC, is what validates what reaches the dispatcher.
  for (const params of [undefined, null, {}, { goal: '   ', operationId: 'x1', source: 'web' },
    { goal: '', root: 'orchestrator', operationId: 'x1', source: 'web' },
    { goal: 'x', root: 'not/allowed', operationId: 'x1', source: 'web' },
    { goal: 'x', root: 'orchestrator', priority: 'urgent', operationId: 'x1', source: 'web' },
    { goal: 'x', root: 'orchestrator', operationId: 'x1' },
    { goal: 'x', root: 'orchestrator', operationId: 'x1', source: 'telegram' },
    { goal: 'x'.repeat(65537), root: 'orchestrator', operationId: 'x1', source: 'cli' }]) {
    assert.deepEqual(await hub.call('floor.submit', params), { status: 400 },
      `submission refuses ${JSON.stringify(params)?.slice(0, 40)}`);
  }
  for (const params of [{ requestId: submitted.requestId }, { operationId: 'x1' },
    { requestId: 'nope', operationId: 'x1' }]) {
    assert.deepEqual(await hub.call('floor.cancel', params), { status: 400 },
      `cancellation refuses ${JSON.stringify(params)}`);
  }
  assert.deepEqual(await hub.call('floor.cancel', { requestId: 'request-nope', operationId: 'x1' }),
    { status: 404 }, 'cancelling an unknown request is a definite not-found');
  assert.deepEqual(await hub.call('floor.sessionMonitor', 'yes'), { status: 400 },
    'monitoring is a boolean, not a truthy value');

  // Sessions are read from the coordinator's Pi history, never from NOC.
  const snapshot = await hub.call('floor.sessionSnapshot');
  assert.deepEqual(snapshot.result.rows.map(row => row.session.sessionId).sort(), ['desktop', 'managed']);
  assert(snapshot.result.rows.every(row => row.session.unread));
  const managed = snapshot.result.rows.find(row => row.session.managed).session.key;
  const html = (await hub.call('floor.sessionOperation', { op: 'detail', key: managed, query: 'tier=2' })).result;
  assert.match(JSON.stringify(html.entries), /Latest reply/);
  const text = (await hub.call('floor.sessionOperation',
    { op: 'detail', key: managed, query: 'tier=2&format=text' })).result;
  assert(text.entries.some(row => row.body.some(part => part.format === 'plain' && part.text.includes('Latest reply'))));
  assert(!text.entries.some(row => row.body.some(part => 'html' in part)));
  assert.notEqual(text.cursor, html.cursor);
  assert.equal((await hub.call('floor.sessionOperation',
    { op: 'detail', key: managed, query: 'format=unsafe' })).status, 400);
  assert.deepEqual(await hub.call('floor.sessionOperation', { op: 'detail', key: 'not-a-key' }),
    { status: 400, detail: 'Invalid session operation.' },
    'a malformed session selection is refused at the module boundary');
  assert.deepEqual(await hub.call('floor.sessionOperation', { op: 'detail', key: 'f'.repeat(64) }),
    { status: 404, detail: 'Session not found.' }, 'an unknown session is a definite not-found');
  assert.deepEqual(await hub.call('floor.sessionOperation', {}),
    { status: 400, detail: 'Invalid session operation.' });

  // NOC's monitoring switch reaches FLOOR's file watcher and back over the channel.
  const invalidated = new Promise(resolve => {
    const off = hub.onFloorChange(kind => { if (kind === 'invalidate') { off(); resolve(true); } });
  });
  assert.deepEqual((await hub.setSessionMonitoring(true)).result, { monitoring: true });
  await appendFile(files.desktop, jsonl(message('assistant', 'live-append', 'ask', 'Saved while NOC was watching')));
  assert.equal(await invalidated, true, 'a saved transcript change invalidates NOC through the module channel');

  // SIGTERM shuts the entry point down in order and releases the module channel.
  floor.kill('SIGTERM');
  await floor.exited();
  assert.equal(floor.state(), 'exited 0', floor.logs());
  await poll('NOC to notice the disconnect', async () => !hub.floorConnected());
  assert.deepEqual(await hub.status(), { available: false }, 'a stopped FLOOR is unavailable, never an empty view');
});
// @relation(RF-SWT-FLOOR-081, scope=range_end)

// @relation(RF-SWT-FLOOR-078, scope=range_start, role=Test)
test('the headless entry point refuses an unusable module key and survives a missing hub', { skip, timeout: 40000 }, async t => {
  const { hub, sandbox } = await deployment(t);
  const worldReadable = join(sandbox.root, 'public.key');
  await writeFile(worldReadable, `${key}\n`, { mode: 0o644 });
  const exposed = startFloor(t, sandbox, worldReadable, hub.port);
  await exposed.exited();
  assert.equal(exposed.state(), 'exited 1');
  assert.match(exposed.logs(), /private, owned file containing 64 lowercase hex digits/);

  const missing = startFloor(t, sandbox, join(sandbox.root, 'absent.key'), hub.port);
  await missing.exited();
  assert.equal(missing.state(), 'exited 1');
  assert.match(missing.logs(), /module key/);

  const usable = join(sandbox.root, 'usable.key');
  await writeFile(usable, `${key}\n`, { mode: 0o600 });
  const started = startFloor(t, sandbox, usable, hub.port);
  await started.ready();
  assert.equal(started.state(), 'running');
  started.kill('SIGTERM');
  await started.exited();
});
// @relation(RF-SWT-FLOOR-078, scope=range_end)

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

// @relation(RF-SWT-FLOOR-083, scope=range_start, role=Test)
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
// @relation(RF-SWT-FLOOR-083, scope=range_end)

// @relation(RF-SWT-FLOOR-082, scope=range_start, role=Test)
test('NOC web and CLI submit to the same real headless FLOOR with no available provider seat', { skip }, async t => {
  const { hub, sandbox, keyFile } = await deployment(t);
  const floor = startFloor(t, sandbox, keyFile, hub.port);
  await floor.ready();
  await poll('FLOOR registration', async () => (await hub.status()).enabled);
  const { read, submit, cli } = await clients(t, sandbox, hub);
  // @relation(RF-SWT-FLOOR-155, scope=line, role=Test)
  assert.deepEqual(await (await read('/api/roots')).json(), fixtureCatalog('orchestrator'));
  // @relation(RF-SWT-FLOOR-155, scope=line, role=Test)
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
// @relation(RF-SWT-FLOOR-082, scope=range_end)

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

// @relation(RF-SWT-FLOOR-079, scope=range_start, role=Test)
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
  assert.deepEqual(accepted, { requestId: accepted.requestId, runId: null, status: 'queued', timeBound: '8h' });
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
  assert.deepEqual(await (await read('/api/roots')).json(), fixtureCatalog('worker'));
  assert.deepEqual(await cli('submit', input), { status: 202, body: accepted });
  assert.deepEqual(await cli('cancel', { id: accepted.requestId, operationId: 'after-cancel' }), { status: 202, body: cancelled });
  assert.equal((await submit({ ...input, goal: 'different' })).status, 409);
  assert.equal((await cancel(early.body.requestId, 'after-cancel')).status, 409);
  assert.equal((await cancel(accepted.requestId, input.operationId)).status, 409, 'IDs are shared across command methods');
  assert.equal(query('SELECT count(*) n FROM requests WHERE source_key = ?', input.operationId).n, 1);
  assert.deepEqual(request(accepted.requestId), settled, 'replay did not change the stored cancellation');
  assert.equal((await read(`/api/requests/${accepted.requestId}`)).status, 404, 'active-only detail stays active-only');
  // @relation(RF-SWT-FLOOR-122, scope=line, role=Test)
  assert.deepEqual(await (await read(`/api/request-state/${accepted.requestId}`)).json(),
    { id: accepted.requestId, status: 'cancelled', runId: null, cancelRequested: true,
      canSteer: false, canWrapUp: false, steering: [], timeBound: '8h', timeBoundRemainingMs: null,
      timeBoundTriggered: false, timeBoundStage: null, timeBoundCancelRemainingMs: null, cancellationReason: null });
});
// @relation(RF-SWT-FLOOR-079, scope=range_end)
