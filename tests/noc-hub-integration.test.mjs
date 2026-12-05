// Assembled deployment: the real headless FLOOR entry point against the real NOC
// hub from the sibling refAInery-noc checkout. Proves both entry points speak the
// same contract end to end, and that losing NOC does not disturb a running FLOOR
// (RF-SYS-044, RF-SYS-046, RF-SYS-050). Offline: a fake Pi answers discovery and no
// provider is ever contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { writeCatalog } from './helpers/catalog.mjs';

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
const argv = process.argv.slice(2);
if (argv.includes('--version') && !argv.includes('rpc')) { console.log('1.7.3'); process.exit(0); }
if (argv[0] !== '--mode' || argv[1] !== 'rpc') process.exit(1);
const model = ${JSON.stringify(model)};
createInterface({ input: process.stdin }).on('line', line => {
  const record = JSON.parse(line);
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
    env: { ...process.env, HOME: sandbox.root, PATH: '/usr/bin:/bin',
      REFAINERY_CONFIG_DIR: sandbox.config, REFAINERY_STATE_DIR: join(sandbox.root, 'state'),
      REFAINERY_CACHE_DIR: join(sandbox.root, 'cache'), PI_CODING_AGENT_DIR: join(sandbox.root, 'pi'),
      REFAINERY_PI_BIN: sandbox.pi, REFAINERY_FLOOR_MODULE_KEY_FILE: keyFile,
      REFAINERY_NOC_MODULE_PORT: String(port), PI_OFFLINE: '1', XDG_RUNTIME_DIR: join(sandbox.root, 'run') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const logging = { output: '' };
  child.stdout.on('data', chunk => { logging.output += chunk; });
  child.stderr.on('data', chunk => { logging.output += chunk; });
  const state = () => child.exitCode === null && child.signalCode === null ? 'running'
    : `exited ${child.exitCode ?? child.signalCode}`;
  return { ...logging, state,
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

test('NOC web and CLI submit to the same real headless FLOOR with no available provider seat', { skip }, async t => {
  const { listenForFloor } = await import(join(nocRoot, 'source/floor-hub.js'));
  const { createPatStore } = await import(join(nocRoot, 'source/pats.js'));
  const { listenForWeb } = await import(join(nocRoot, 'source/web.js'));
  const { listenForControl } = await import(join(nocRoot, 'source/control.js'));
  const sandbox = await floorSandbox(t);
  const keyFile = join(sandbox.root, 'module.key');
  await writeFile(keyFile, `${key}\n`, { mode: 0o600 });
  const hub = await listenForFloor({ port: 0, key });
  t.after(hub.close);
  const floor = startFloor(t, sandbox, keyFile, hub.port);
  await floor.ready();
  await poll('FLOOR registration', async () => (await hub.status()).enabled);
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
  const submit = params => fetch(`${base}/api/requests`, { method: 'POST', body: JSON.stringify(params),
    headers: { ...headers, Origin: base, 'X-refAInery-Request': 'submit', 'Content-Type': 'application/json' } });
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
  assert.equal((await cli('submit', boundaryBody)).status, 202);
});
