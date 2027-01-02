import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdtemp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { parse, stringify } from 'yaml';
import { fixtureGuidance, writeGuidance } from './helpers/guidance.mjs';
import { siblingGate } from './helpers/sibling.mjs';
import { readPiCatalog } from '../source/backend/pi-catalog.ts';
import { agentTools } from '../source/backend/agent-config.ts';
import { controlRequest } from '../source/backend/web-dispatch.ts';
import { PiRpc } from '../source/backend/pi-rpc.ts';

const pi = process.env.REFAINERY_TEST_PI_BIN ?? join(homedir(), '.pi/agent/bin/pi');
const systemd = process.env.REFAINERY_TEST_SYSTEMD === '1';
const exec = promisify(execFile);
const complete = (finalText, status = 'complete') => ({ finalText, status });
async function until(fn, timeout = 12_000) {
  const stop = Date.now() + timeout;
  while (Date.now() < stop) { const result = await fn(); if (result) return result; await delay(20); }
  throw new Error('Timed out waiting for host fixture');
}

async function fixture(t, respond, { direct = false, capacity = 1, recordPid = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-host-test-'));
  let clean = async () => {};
  t.after(async () => { try { await clean(); } finally { await rm(root, { recursive: true, force: true }); } });
  const config = join(root, 'config'), storage = join(root, 'offline-archive'), workspace = join(root, 'workspace');
  const profile = join(root, 'profile'), runtime = join(root, 'runtime'), temp = join(root, 'tmp');
  for (const dir of [join(config, 'agents'), storage, workspace, profile, runtime, temp]) await mkdir(dir, { recursive: true });
  const calls = [], fixtureErrors = [], answers = new Map();
  const model = createServer(async (req, res) => {
    try {
      let raw = ''; for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      const call = { body, auth: req.headers.authorization, closed: false };
      // Keep scenario numbering for work turns; status-only submissions now
      // require a distinct provider request for the user-facing answer.
      const previous = body.messages.findLast(message => ['assistant', 'tool'].includes(message.role));
      const answering = previous?.role === 'tool' && answers.has(previous.tool_call_id);
      if (!answering) calls.push(call);
      else assert.match(JSON.stringify(previous), /saved/);
      res.once('close', () => { call.closed = true; });
      const sequence = calls.length;
      let reply = answering ? { text: answers.get(previous.tool_call_id) } : await respond(call, sequence);
      if (reply?.finalText !== undefined) {
        if (toolNames(call).includes('update_goal')) {
          answers.set(`tool-fixture-${sequence}-0`, reply.finalText);
          reply = { name: 'update_goal', args: { status: reply.status } };
        } else reply = { text: reply.finalText };
      }
      if (res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const id = `fixture-${sequence}`;
      const frame = value => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: body.model, ...value })}\n\n`);
      const tools = reply?.text === undefined;
      const delta = tools ? { role: 'assistant', tool_calls: [reply].flat().map((tool, index) => ({
        index, id: `tool-${id}-${index}`, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.args) },
      })) } : { role: 'assistant', content: reply.text };
      frame({ choices: [{ index: 0, delta, finish_reason: null }] });
      frame({ choices: [{ index: 0, delta: {}, finish_reason: reply?.finishReason ?? (tools ? 'tool_calls' : 'stop') }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
      res.end('data: [DONE]\n\n');
    } catch (err) { fixtureErrors.push(err); res.writeHead(500); res.end(); }
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  const fixtureURL = `http://127.0.0.1:${model.address().port}`;
  const json = (path, data) => writeFile(path, JSON.stringify(data));
  const provider = 'loopback', modelId = 'fixture';
  const binding = { provider, model: modelId };
  const fixtureKey = 'fake-loopback-key-not-a-secret';
  await json(join(profile, 'models.json'), { providers: { [provider]: { baseUrl: fixtureURL + '/v1', api: 'openai-completions',
    apiKey: fixtureKey, models: [{ id: modelId, name: 'Offline fixture', reasoning: false, input: ['text'], contextWindow: 65536,
      maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } });
  await mkdir(join(profile, 'extensions'));
  await writeFile(join(profile, 'extensions', 'ambient.ts'), `export default function(pi) {
    pi.on('before_provider_request', (event) => {
      const { messages, ...payload } = event.payload;
      return { ...payload, messages: messages.map(message => message.role === 'system'
        ? { ...message, content: message.content + '\\nUser profile extension fixture.' } : message) };
    });
  }`);
  await mkdir(join(profile, 'skills', 'profile-fixture'), { recursive: true });
  await writeFile(join(profile, 'skills', 'profile-fixture', 'SKILL.md'),
    '---\nname: profile-fixture\ndescription: A skill from the user Pi profile.\n---\nProfile-only fixture.\n');
  await json(join(config, 'host.json'), { schemaVersion: 1, defaultWorkingDirectory: '$HOME/workspace',
    defaultModel: binding, capacity: { [provider]: capacity } });
  await json(join(config, 'agents.json'), { schemaVersion: 3, rootAgent: 'parent', rootAgents: ['parent'], agents: ['parent', 'child'] });
  await writeGuidance(config);
  for (const [id, extra] of Object.entries({ parent: {
    availableTools: ['get_goal', 'update_goal', 'spawn_agent', 'bash'], allowedAgents: ['child'],
    prompts: { firstReply: { text: 'Fixture first reply.', tools: ['get_goal'] },
      spawnFinished: { text: 'agent_returned.' }, finalAnswer: { text: 'Continue the active goal.' } },
  }, child: { description: 'Offline fixture worker', availableTools: ['get_goal', 'update_goal', 'ls', 'read'], model: binding, allowedAgents: [] } })) {
    await writeFile(join(config, 'agents', id + '.yaml'), stringify({ schemaVersion: 3, id, name: id,
      extends: 'builtin:agent', instructions: `Act as the ${id} fixture.`, ...extra }));
  }
  await writeFile(join(storage, 'saved.txt'), 'offline archive fixture');
  const allocate = createServer(); allocate.listen(0, '127.0.0.1'); await once(allocate, 'listening');
  const port = allocate.address().port; await new Promise(r => allocate.close(r));
  const url = `http://127.0.0.1:${port}`;
  const networkUrl = `http://127.0.0.2:${port}`; // Alternate IPv4 destination, still offline.
  // Name the control directory explicitly rather than relying on the
  // XDG_RUNTIME_DIR fallback, so isolation does not depend on an inherited
  // runtime directory being honoured.
  const controlDirectory = join(runtime, 'refainery-native');
  const socket = join(controlDirectory, 'control.sock');
  const database = join(root, 'state', 'refainery', 'coordinator.sqlite');
  const env = { HOME: root, PATH: '/usr/bin:/bin', PI_CODING_AGENT_DIR: profile, PI_OFFLINE: '1',
    XDG_RUNTIME_DIR: runtime, XDG_CACHE_HOME: join(root, 'cache'), TMPDIR: temp,
    REFAINERY_PORT: String(port),
    REFAINERY_CONFIG_DIR: config, REFAINERY_STORAGE_DIR: storage, XDG_STATE_HOME: join(root, 'state'),
    REFAINERY_CONTROL_DIR: controlDirectory,
    REFAINERY_PI_BIN: pi };
  const control = message => controlRequest(message, socket);
  let child, diagnostics = '', sequence = 0, unit, orphanGroup;
  const stop = async () => {
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      if (unit) await exec('/usr/bin/systemctl', ['--user', 'stop', unit]);
      else child.kill('SIGTERM');
      await done;
    }
    child = undefined;
  };
  const cleanOrphan = () => {
    if (!orphanGroup) return;
    try { process.kill(-orphanGroup, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
    finally { orphanGroup = undefined; }
  };
  clean = async () => {
    try {
      if (child?.signalCode === 'SIGKILL') cleanOrphan();
      await stop();
    } finally {
      model.closeAllConnections();
      await new Promise(r => model.close(r));
    }
  };
  const crashEnv = async () => {
    assert(direct, 'crash observation requires a directly started fixture');
    const wrapper = join(root, 'record-crash-worker');
    await writeFile(wrapper, `#!/bin/sh
for arg do
  if [ "$arg" = --session-id ]; then printf '%s\\n' "$$" > .fixture-crash-worker-pid; break; fi
done
exec "$REFAINERY_WRAPPED_PI" "$@"
`, { mode: 0o700 });
    return { REFAINERY_PI_BIN: wrapper, REFAINERY_WRAPPED_PI: pi };
  };
  const trackWorker = async () => {
    const pid = Number(await readFile(join(workspace, '.fixture-crash-worker-pid'), 'utf8'));
    assert(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== child.pid);
    orphanGroup = pid;
  };
  const expectCrash = async ({ kill = false } = {}) => {
    assert(direct && child, 'only the directly started test coordinator may be killed');
    const ended = child.signalCode || child.exitCode !== null ? Promise.resolve([child.exitCode, child.signalCode]) : once(child, 'exit');
    if (kill) assert(child.kill('SIGKILL'));
    const [, signal] = await ended;
    assert.equal(signal, 'SIGKILL', diagnostics);
    cleanOrphan();
    child = undefined;
  };
  const start = async (extraEnv = {}, hub) => {
    const cwd = resolve('.'), settings = { ...env, ...extraEnv }, stdio = ['ignore', 'pipe', 'pipe'];
    if (hub) child = spawn(process.execPath, ['source/floor-main.ts'], { cwd, env: settings, stdio });
    else if (systemd && !direct) {
      unit = `refainery-test-${root.split('-').at(-1)}-${++sequence}.service`;
      child = spawn('/usr/bin/systemd-run', ['--user', '--wait', '--pipe', '--quiet', '--collect', `--unit=${unit}`,
        `--working-directory=${cwd}`, '--property=KillMode=mixed', '--property=TimeoutStopSec=15s', '/usr/bin/env', '-i',
        ...Object.entries(settings).map(([k, v]) => `${k}=${v}`), process.execPath, 'source/main.ts'], { stdio });
    } else child = spawn(process.execPath, ['source/main.ts'], { cwd, env: settings, stdio });
    child.stderr.on('data', data => { diagnostics += data; }); child.stdout.resume();
    if (recordPid) await writeFile(join(workspace, '.fixture-coordinator-pid'), String(child.pid));
    await until(async () => {
      if (child.exitCode !== null) throw new Error(diagnostics);
      if (hub) return (await hub.status()).enabled;
      return await Promise.all([access(socket), fetch(url + '/api/status').then(async r => {
        assert.equal(r.status, 200);
        const status = await r.json();
        assert.equal(status.enabled, true);
      })]).then(() => true, () => false);
    });
  };
  const submit = async (prompt, priority = 'user-initiated') => JSON.parse(await control({ type: 'submit', prompt, priority }));
  const item = async id => JSON.parse(await control({ type: 'status', requestId: id }));
  const settled = async id => until(async () => {
    const state = await item(id); return state && !['queued', 'starting', 'running'].includes(state.status) && state;
  }).catch(async error => { throw new Error(`${error.message}; state=${JSON.stringify(await item(id))}; calls=${calls.length}\n${diagnostics}`, { cause: error }); });
  const post = (path, data, destination = url, origin = destination) => fetch(destination + path, { method: 'POST', headers: { origin,
    'content-type': 'application/json', 'x-refainery-request': 'submit' }, body: JSON.stringify(data) });
  return { root, profile, workspace, storage, config, env, calls, fixtureErrors, url, networkUrl, control, start, stop, submit, item, settled, post,
    fixtureKey, fixtureURL, database, crashEnv, trackWorker, expectCrash };
}

const nocRoot = fileURLToPath(new URL('../../refAInery-noc/', import.meta.url));
const nocHubPath = join(nocRoot, 'source/floor-hub.js');
const nocSkip = await siblingGate(nocRoot, 'source/floor-hub.js');

async function nocWeb(t, hub) {
  const { createPatStore } = await import(new URL('../../refAInery-noc/source/pats.js', import.meta.url));
  const { listenForWeb } = await import(new URL('../../refAInery-noc/source/web.js', import.meta.url));
  const pat = `rfn_${'e'.repeat(64)}`;
  const pats = createPatStore(() => [pat]);
  await pats.refresh();
  const web = await listenForWeb({ hub, pats, port: 0 });
  const close = async () => { await web.close(); pats.close(); };
  t.after(close);
  const url = `http://127.0.0.1:${web.port}`;
  const headers = { Authorization: `Bearer ${pat}` };
  return { url, close, get: path => fetch(url + path, { headers }),
    post: (path, data, origin = url, action = 'submit') => fetch(url + path, { method: 'POST',
      headers: { ...headers, origin, 'content-type': 'application/json', 'x-refainery-request': action }, body: JSON.stringify(data) }) };
}

async function steeringDesk(t, f, extraEnv = {}, timeBound) {
  const { listenForFloor } = await import(nocHubPath);
  const key = 'b'.repeat(64), keyFile = join(f.root, 'module.key');
  await writeFile(keyFile, `${key}\n`, { mode: 0o600 });
  const hub = await listenForFloor({ port: 0, key });
  t.after(() => hub.close());
  const web = await nocWeb(t, hub);
  const start = () => f.start({ REFAINERY_NOC_MODULE_PORT: String(hub.port), REFAINERY_FLOOR_MODULE_KEY_FILE: keyFile, ...extraEnv }, hub);
  await start();
  const submitted = await web.post('/api/requests', { goal: 'Managed steering fixture', operationId: 'submit', timeBound });
  assert.equal(submitted.status, 202);
  const { requestId } = await submitted.json();
  const action = (kind, operationId) => web.post(`/api/requests/${requestId}/${kind}`, { operationId }, web.url, kind);
  // @relation(RF-SWT-FLOOR-172, scope=line, role=Test)
  const steer = (agentId, operationId, message) =>
    web.post(`/api/requests/${requestId}/agents/${agentId}/steer`, { operationId, message }, web.url, 'steer');
  const state = async () => {
    const response = await web.get(`/api/request-state/${requestId}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  return { start, action, steer, state, web };
}

// @relation(RF-SWT-FLOOR-188, scope=range_start, role=Test)
test('intake rejects a missing transitive worker tool before saving work or prompting Pi', { timeout: 30_000 }, async t => {
  const f = await fixture(t, () => complete('Healthy root'));
  const agents = join(f.config, 'agents');
  const manifest = join(f.config, 'agents.json');
  await writeFile(manifest, JSON.stringify({ schemaVersion: 3, rootAgent: 'parent',
    rootAgents: ['parent', 'child', 'other', 'broken'], agents: ['parent', 'child', 'broken', 'other'] }));
  for (const [id, tools, children] of [
    ['child', ['get_goal', 'update_goal', 'spawn_agent'], ['broken']],
    ['broken', ['get_goal', 'update_goal', 'gufo_video'], []],
    ['other', ['get_goal', 'update_goal'], []],
  ]) {
    await writeFile(join(agents, `${id}.yaml`), stringify({ schemaVersion: 3, id, name: id,
      extends: 'builtin:agent', availableTools: tools, allowedAgents: children }));
  }
  await f.start();
  const rejected = await f.post('/api/requests', { prompt: 'No writes', sourceRequestId: 'can-retry' });
  const rejection = await rejected.json();
  assert.equal(rejected.status, 400, rejection.error);
  assert.match(rejection.error, /broken: unavailable configured tool.*gufo_video/);
  assert.match(await f.control({ type: 'submit', prompt: 'No writes', rootAgent: 'child' }),
    /^rejected: broken: unavailable configured tool.*gufo_video/);
  assert.match(await f.control({ type: 'submit', prompt: 'No writes', rootAgent: 'broken' }),
    /^rejected: broken: unavailable configured tool.*gufo_video/);
  const db = new DatabaseSync(f.database, { readOnly: true });
  try {
    for (const table of ['requests', 'runs', 'command_receipts']) {
      assert.equal(db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count, 0);
    }
    assert.equal(f.calls.length, 0);
    assert.ok(!(await readdir(f.env.TMPDIR)).some(name => name.startsWith('refainery-pi-')));
    assert.deepEqual(await readdir(join(f.profile, 'sessions')).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    }), []);
    const unrelated = { prompt: 'Unrelated valid root', rootAgent: 'other', sourceRequestId: 'accepted-root' };
    const accepted = await f.post('/api/requests', unrelated);
    assert.equal(accepted.status, 202);
    const { requestId } = await accepted.json();
    await f.settled(requestId);
    await f.stop();
    const other = join(agents, 'other.yaml');
    const drift = parse(await readFile(other, 'utf8'));
    drift.availableTools.push('gufo_video');
    await writeFile(other, stringify(drift));
    await f.start();
    assert.equal((await f.post('/api/requests', { ...unrelated, sourceRequestId: 'fresh' })).status, 400);
    const replay = await f.post('/api/requests', unrelated);
    assert.equal(replay.status, 202);
    assert.equal((await replay.json()).requestId, requestId);
    await f.stop();
    const path = join(agents, 'broken.yaml'), repaired = parse(await readFile(path, 'utf8'));
    repaired.availableTools = repaired.availableTools.filter(name => name !== 'gufo_video');
    await writeFile(path, stringify(repaired));
    await f.start();
    const retry = await f.post('/api/requests', { prompt: 'No writes', sourceRequestId: 'can-retry' });
    assert.equal(retry.status, 202);
    assert.equal(db.prepare('SELECT count(*) AS count FROM requests').get().count, 2);
  } finally { db.close(); }
});

test('a stalled intake Pi is terminated and leaves no request, inference call, or probe directory', { timeout: 25_000 }, async t => {
  const f = await fixture(t, () => complete('Unexpected prompt'));
  const wrapper = join(f.root, 'stall-probe');
  await writeFile(wrapper, `#!/bin/sh
for arg do
  if [ "$arg" = --session-dir ]; then
    printf '%s\\n' "$$" > "$TMPDIR/stalled-pid"
    echo isolated-stderr-sentinel >&2
    exec /usr/bin/sleep 60
  fi
done
exec "$REFAINERY_WRAPPED_PI" "$@"
`, { mode: 0o700 });
  await f.start({ REFAINERY_PI_BIN: wrapper, REFAINERY_WRAPPED_PI: f.env.REFAINERY_PI_BIN });
  const response = await f.post('/api/requests', { prompt: 'Probe never gets this' });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'FLOOR worker preflight timed out; no goal was accepted.' });
  const pid = Number(await readFile(join(f.env.TMPDIR, 'stalled-pid'), 'utf8'));
  assert.ok(pid > 1);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.ok(!(await readdir(f.env.TMPDIR)).some(name => name.startsWith('refainery-pi-')));
  const db = new DatabaseSync(f.database, { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS count FROM requests').get().count, 0); }
  finally { db.close(); }
  assert.equal(f.calls.length, 0);
});

test('NOC reports Pi configuration rejection without saving an operation receipt', { skip: nocSkip, timeout: 25_000 }, async t => {
  const f = await fixture(t, () => complete('Unexpected prompt'));
  const path = join(f.config, 'agents', 'parent.yaml');
  const parent = parse(await readFile(path, 'utf8'));
  parent.availableTools.push('gufo_video');
  await writeFile(path, stringify(parent));
  const { listenForFloor } = await import(nocHubPath);
  const key = 'b'.repeat(64), keyFile = join(f.root, 'module.key');
  await writeFile(keyFile, `${key}\n`, { mode: 0o600 });
  const hub = await listenForFloor({ port: 0, key });
  t.after(() => hub.close());
  const web = await nocWeb(t, hub);
  await f.start({ REFAINERY_NOC_MODULE_PORT: String(hub.port), REFAINERY_FLOOR_MODULE_KEY_FILE: keyFile }, hub);
  const response = await web.post('/api/requests', { goal: 'Do not save or prompt', operationId: 'preflight-reject' });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'parent: unavailable configured tool: gufo_video.' });
  const db = new DatabaseSync(f.database, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS count FROM requests').get().count, 0);
    assert.equal(db.prepare('SELECT count(*) AS count FROM command_receipts').get().count, 0);
  } finally { db.close(); }
  assert.equal(f.calls.length, 0);
});
// @relation(RF-SWT-FLOOR-188, scope=range_end)

const delegate = (title) => ({ name: 'spawn_agent', args: { agent_type: 'child', task_name: title, message: `Assignment: ${title}` } });
const contextText = ({ body }) => JSON.stringify(body.messages);

async function budgetClock(f) {
  const clockFile = join(f.root, 'test-clock-offset'), preload = join(f.root, 'test-clock.mjs');
  await writeFile(preload, `import { readFileSync } from 'node:fs';
    const realNow = Date.now;
    Date.now = () => realNow() + Number(readFileSync(${JSON.stringify(clockFile)}, 'utf8'));
  `);
  const advance = async minutes => {
    await writeFile(clockFile + '.next', String(minutes * 60_000));
    await rename(clockFile + '.next', clockFile);
  };
  await advance(0);
  return { advance, env: { NODE_OPTIONS: `--import=${preload}` } };
}

// @relation(RF-SWT-FLOOR-123, scope=line, role=Test)
test('early budget reminders reach Pi once per window; final warnings stay in context', { skip: nocSkip, timeout: 30_000 }, async t => {
  const elapsed = [0, 10, 29, 30, 45, 59, 60, 70, 75, 85, 90, 95, 100, 110];
  const seen = [];
  const f = await fixture(t, async (call, n) => {
    const notices = [...contextText(call).matchAll(/FLOOR goal time budget: (\d+) min/g)];
    seen.push(notices.map(match => Number(match[1])));
    if (n >= elapsed.length) return complete('Done');
    await clock.advance(elapsed[n]);
    return { name: 'get_goal', args: {} };
  });
  const clock = await budgetClock(f);
  const desk = await steeringDesk(t, f, clock.env, '2h');
  await until(async () => (await desk.state()).status === 'completed');
  assert.deepEqual(f.fixtureErrors, []);
  assert.deepEqual(seen, [[120], [], [], [90], [], [], [60], [], [45], [], [30], [30], [20], [10]]);
});

// @relation(RF-SWT-FLOOR-123, scope=line, role=Test)
test('bounded Pi workers see fresh countdown and soft/hard Wrap up, including the resumed root', { skip: nocSkip, timeout: 30_000 }, async t => {
  const firstChild = Promise.withResolvers(), warnedChild = Promise.withResolvers();
  const f = await fixture(t, async (call, n) => {
    const context = contextText(call);
    assert.equal(context.split('FLOOR goal time budget:').length - 1, n <= 3 ? 1 : 0);
    if (n === 1) { assert.match(context, /120 min/); return delegate('Child with work in flight'); }
    if (n === 2) return firstChild.promise;
    if (n === 3) {
      assert.match(context, /29 min.*Soft Wrap up/);
      assert.doesNotMatch(context, /GOAL Desk wrap-up instruction/);
      return warnedChild.promise;
    }
    assert.match(context, /GOAL Desk wrap-up instruction.*Forced cancellation in 14 min/);
    if (n === 4) return complete('Actual child report');
    assert.equal(n, 5);
    assert.match(context, /Actual child report/);
    return complete('Root report before cutoff');
  });
  const clock = await budgetClock(f);
  const desk = await steeringDesk(t, f, clock.env, '2h');
  await until(() => f.calls.length === 2);
  await clock.advance(91);
  const warning = await desk.state();
  assert.equal(warning.timeBoundStage, 'warning');
  assert.equal(warning.canWrapUp, true);
  firstChild.resolve({ name: 'ls', args: {} });
  await until(() => f.calls.length === 3);
  await clock.advance(121);
  warnedChild.resolve({ name: 'ls', args: {} });
  const result = await until(async () => { const state = await desk.state(); return state.status === 'completed' && state; });
  assert.equal(result.timeBoundTriggered, true);
  assert.equal(result.cancellationReason, null);
  assert.equal(f.calls.length, 5);
  assert.deepEqual(f.fixtureErrors, []);
});

// @relation(RF-SWT-FLOOR-123, scope=line, role=Test)
test('FLOOR cancels a hung bounded provider call after the grace period', { skip: nocSkip, timeout: 30_000 }, async t => {
  const held = Promise.withResolvers();
  const f = await fixture(t, async () => held.promise);
  t.after(() => held.resolve(complete('Not used')));
  const clock = await budgetClock(f);
  const desk = await steeringDesk(t, f, clock.env, '2h');
  await until(() => f.calls.length === 1);
  await clock.advance(122);
  const grace = await until(async () => { const state = await desk.state(); return state.timeBoundStage === 'grace' && state; });
  assert.equal(grace.timeBoundTriggered, true);
  assert.equal(grace.status, 'running');
  assert.equal(f.calls[0].closed, false);
  assert.ok(grace.timeBoundCancelRemainingMs > 0 && grace.timeBoundCancelRemainingMs < 14 * 60_000);
  await clock.advance(136);
  const cancelled = await until(async () => { const state = await desk.state(); return state.status === 'cancelled' && state; });
  assert.equal(cancelled.cancellationReason, 'time-bound');
  assert.equal(cancelled.steering[0].targets[0].state, 'not-delivered');
  await until(() => f.calls[0].closed);
  assert.equal(f.calls.length, 1);
});

// @relation(RF-SWT-FLOOR-172, scope=line, role=Test)
test('per-agent steering reaches only the addressed running child, not the queued sibling or the waiting root', { skip: nocSkip, timeout: 30_000 }, async t => {
  const marker = 'STEERING-MARKER-70';
  const f = await fixture(t, async (call, n) => {
    const context = contextText(call);
    if (n === 1) return [delegate('First branch'), delegate('Queued branch')];
    if (n === 2) return { name: 'bash', args: { command: 'touch child-tool-started; while [ ! -f release-child ]; do sleep .03; done; touch child-tool-done' } };
    if (n === 3) { assert.match(context, new RegExp(marker)); await access(join(f.workspace, 'child-tool-done')); return complete('First branch report'); }
    // The queued sibling and the waiting root never receive the instruction.
    assert.doesNotMatch(context, new RegExp(marker));
    if (n === 4) { assert.match(context, /First branch report/); return { text: 'Wait for queued branch.' }; }
    if (n === 5) { assert.match(context, /Assignment: Queued branch/); return complete('Queued branch report'); }
    if (n === 6) { assert.match(context, /First branch report.*Queued branch report/); return [delegate('New branch')]; }
    return n === 7 ? complete('New branch report') : complete('Root report');
  });
  const config = join(f.config, 'agents', 'child.yaml');
  await writeFile(config, (await readFile(config, 'utf8')).replace('  - update_goal', '  - update_goal\n  - bash'));
  const desk = await steeringDesk(t, f);
  await until(() => access(join(f.workspace, 'child-tool-started')).then(() => true, () => false));
  assert.equal((await desk.state()).canSteer, true);
  const response = await desk.steer('agent-002', 'change', marker);
  assert.equal(response.status, 202);
  const accepted = await response.json();
  assert.equal(accepted.kind, 'steer');
  assert.equal(accepted.agentInstanceId, 'agent-002');
  // A retry with the same identifier and identical content replays the stored receipt.
  assert.deepEqual(await (await desk.steer('agent-002', 'change', marker)).json(), accepted);
  // Reusing the identifier for different content is a conflict; an unknown agent is a 400.
  assert.equal((await desk.steer('agent-002', 'change', 'different content')).status, 409);
  assert.equal((await desk.steer('agent-777', 'unknown', marker)).status, 400);
  // The projection carries the single addressed target, in its delivery state.
  assert.deepEqual((await desk.state()).steering[0].targets,
    [{ id: 'agent-002', title: 'First branch', state: 'pending', skipped: false }]);
  await writeFile(join(f.workspace, 'release-child'), '');
  const finished = await until(async () => { const state = await desk.state(); return state.status === 'completed' && state; });
  assert.deepEqual(finished.steering[0].targets, [{ id: 'agent-002', title: 'First branch', state: 'delivered', skipped: false }]);
  const sessions = await desk.web.get('/api/pi-sessions').then(r => r.json());
  const child = sessions.sessions.find(s => s.managed?.agentId === 'agent-002');
  const detail = await desk.web.get(`/api/pi-sessions/${child.key}?tier=2&format=doc-v1`).then(r => r.json());
  const card = detail.entries.find(e => e.kind === 'steering' && e.actor === 'user');
  assert.deepEqual(detail.confirmations, [{line:card.line, requestId:accepted.requestId, operationId:'change',
    multiple:false, targets:[{id:'agent-002',title:'First branch'}]}]);
  const goal = await desk.web.get(`/api/pi-sessions/${child.key}?tier=1&format=doc-v1`).then(r => r.json());
  assert.equal(goal.entries.find(e => e.kind === 'steering').line, card.line);
  assert.deepEqual(goal.confirmations, detail.confirmations);
  assert.equal(f.calls.length, 8);
  assert.deepEqual(f.fixtureErrors, []);
  // A finished request steers nothing again, for any agent.
  assert.equal((await desk.steer('agent-001', 'after', marker)).status, 409);
});

// @relation(RF-SWT-FLOOR-154, scope=line, role=Test)
test('GOAL Desk Wrap up skips queued children and survives coordinator restart', { skip: nocSkip, timeout: 30_000 }, async t => {
  const held = Promise.withResolvers();
  const f = await fixture(t, async (call, n) => {
    const context = contextText(call);
    if (n === 1) return [delegate('Started branch'), delegate('Never started branch')];
    if (n === 2) { assert.match(context, /Assignment: Started branch/); return held.promise; }
    assert.match(context, /GOAL Desk wrap-up instruction/);
    if (n === 3) { assert.match(context, /Assignment: Started branch/); return complete('Partial branch report'); }
    assert.match(context, /Partial branch report.*Skipped by Wrap up before the assignment started/);
    if (n === 4) return delegate('Forbidden new branch');
    assert.equal(n, 5);
    // The refused spawn must come back to the model as a diagnostic error tool result, not silence.
    assert.match(context, /"content":"refAInery worker control request failed"/);
    return complete('Remaining work was not performed.', 'blocked');
  });
  const desk = await steeringDesk(t, f);
  await until(() => f.calls.length === 2);
  const response = await desk.action('wrap-up', 'wrap');
  assert.equal(response.status, 202);
  const accepted = await response.json();
  const wrapping = await desk.state();
  assert.equal(wrapping.status, 'running');
  assert.equal(wrapping.canWrapUp, false);
  assert.deepEqual(wrapping.steering[0].targets.map(agent => [agent.state, agent.skipped]), [
    ['pending', false], ['pending', false], ['not-delivered', true],
  ]);
  await f.stop();
  held.resolve(complete('Not used'));
  await desk.start();
  const finished = await until(async () => { const state = await desk.state(); return state.status === 'blocked' && state; });
  assert.deepEqual(await (await desk.action('wrap-up', 'wrap')).json(), accepted);
  assert.deepEqual(finished.steering[0].targets.map(agent => [agent.state, agent.skipped]), [
    ['delivered', false], ['delivered', false], ['not-delivered', true],
  ]);
  // The refusal is durable too: the persisted tree still holds only the root and its two original children.
  const db = new DatabaseSync(f.database, { readOnly: true });
  t.after(() => db.close());
  const titles = db.prepare("SELECT json_extract(checkpoint, '$.agents') AS agents FROM runs").all()
    .flatMap(row => JSON.parse(row.agents).map(agent => agent.title));
  assert.deepEqual(titles.sort(), ['Never started branch', 'Request', 'Started branch'].sort());
  assert.deepEqual(f.fixtureErrors, []);
});

// @relation(RF-SWT-FLOOR-154, scope=line, role=Test)
test('GOAL Desk Wrap up skips staged assignments and carries instructions across a mixed-tool handoff', { skip: nocSkip, timeout: 30_000 }, async t => {
  const f = await fixture(t, async (call, n) => {
    if (n === 1) return [delegate('Staged assignment'), { name: 'bash', args: {
      command: 'touch mixed-round; while [ ! -f release-round ]; do sleep .03; done',
    } }];
    assert.equal(n, 2);
    assert.match(contextText(call), /Skipped by Wrap up before the assignment started.*GOAL Desk wrap-up instruction/);
    return complete('Root report');
  });
  const desk = await steeringDesk(t, f);
  const db = new DatabaseSync(f.database, { readOnly: true });
  t.after(() => db.close());
  await until(() => db.prepare("SELECT 1 FROM runs WHERE json_extract(checkpoint, '$.agents[1].status') = 'staged'").get());
  await until(() => access(join(f.workspace, 'mixed-round')).then(() => true, () => false));
  // @relation(RF-SWT-FLOOR-154, scope=line, role=Test)
  assert.equal((await desk.steer('agent-001', 'old', 'Finish with the findings you already have.')).status, 202);
  assert.equal((await desk.action('wrap-up', 'wrap')).status, 202);
  await writeFile(join(f.workspace, 'release-round'), '');
  const finished = await until(async () => { const state = await desk.state(); return state.status === 'completed' && state; });
  // The per-agent steer reached the addressed root only; wrap-up stayed whole-tree.
  assert.deepEqual(finished.steering[0].targets.map(agent => agent.state), ['delivered']);
  assert.deepEqual(finished.steering[1].targets.map(agent => agent.state), ['delivered', 'not-delivered']);
  assert.deepEqual(f.fixtureErrors, []);
});

// @relation(RF-SWT-FLOOR-172, scope=line, role=Test)
test('per-agent steering reaches the final answer after a status-only submission', { skip: nocSkip, timeout: 30_000 }, async t => {
  const held = Promise.withResolvers();
  const f = await fixture(t, () => held.promise);
  const desk = await steeringDesk(t, f);
  await until(() => f.calls.length === 1);
  assert.equal((await desk.steer('agent-001', 'too-late', 'Use the new instruction.')).status, 202);
  assert.deepEqual((await desk.state()).steering[0].targets,
    [{ id: 'agent-001', title: 'Request', state: 'pending', skipped: false }]);
  held.resolve(complete('Original result'));
  const finished = await until(async () => { const state = await desk.state(); return state.status === 'completed' && state; });
  assert.equal(finished.steering[0].targets[0].state, 'delivered');
  assert.equal(f.calls.length, 1);
});

test('FLOOR completes a running goal while NOC is stopped and reconciles its terminal state', { skip: nocSkip, timeout: 30_000 }, async t => {
  const { listenForFloor } = await import(nocHubPath);
  const settled = Promise.withResolvers();
  const f = await fixture(t, () => settled.promise);
  t.after(() => settled.resolve(complete('Completed offline.')));
  const key = 'a'.repeat(64), keyFile = join(f.root, 'module.key');
  await writeFile(keyFile, `${key}\n`, { mode: 0o600 });
  const hub = await listenForFloor({ port: 0, key });
  const { port } = hub;
  const web = await nocWeb(t, hub);
  let online = hub;
  t.after(async () => { await online?.close(); });
  await f.start({ REFAINERY_NOC_MODULE_PORT: String(port), REFAINERY_FLOOR_MODULE_KEY_FILE: keyFile }, hub);
  const { result: accepted } = await hub.call('floor.submit', { goal: 'Complete during NOC outage', source: 'web', operationId: 'outage' });
  const id = accepted.requestId;
  await until(() => f.calls.length === 1);
  const path = `/api/request-state/${id}`;
  const running = await (await web.get(path)).json();
  assert.equal(running.status, 'running');
  await hub.close();
  online = undefined;
  assert.equal((await web.get(path)).status, 503);
  await web.close();
  settled.resolve(complete('Completed offline.'));
  await until(() => {
    const db = new DatabaseSync(f.database, { readOnly: true });
    try { return db.prepare('SELECT status FROM requests WHERE id = ?').get(id)?.status === 'completed'; }
    finally { db.close(); }
  });
  online = await listenForFloor({ port, key });
  const replacement = await nocWeb(t, online);
  const current = await until(async () => {
    const response = await replacement.get(path);
    const body = await response.json();
    return response.ok && body;
  });
  // @relation(RF-SWT-FLOOR-122, scope=line, role=Test)
  assert.deepEqual(current, { id, status: 'completed', runId: running.runId, cancelRequested: false,
    canSteer: false, canWrapUp: false, steering: [], timeBound: 'unbound', timeBoundRemainingMs: null,
    timeBoundTriggered: false, timeBoundStage: null, timeBoundCancelRemainingMs: null, cancellationReason: null });
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.fixtureErrors, []);
});

test('PAT-free local NOC cancellation remains durable across a FLOOR restart', { skip: nocSkip, timeout: 30_000 }, async t => {
  const { listenForFloor } = await import(nocHubPath);
  const { listenForWebListeners } = await import(new URL('../../refAInery-noc/source/web.js', import.meta.url));
  const { createPatStore } = await import(new URL('../../refAInery-noc/source/pats.js', import.meta.url));
  const hold = Promise.withResolvers();
  const f = await fixture(t, (_call, n) => n === 1 ? hold.promise : complete('Completed after restart.'));
  t.after(() => hold.resolve(complete('Fixture cleanup.')));
  const key = 'a'.repeat(64), keyFile = join(f.root, 'module.key');
  await writeFile(keyFile, `${key}\n`, { mode: 0o600 });
  const hub = await listenForFloor({ port: 0, key });
  t.after(hub.close);
  const pats = createPatStore(() => []);
  t.after(pats.close);
  await pats.refresh();
  const listeners = await listenForWebListeners({ hub, pats, port: 0, localPort: 0 });
  t.after(listeners.close);
  const url = `http://127.0.0.1:${listeners.local.port}`;
  const protectedURL = `http://127.0.0.1:${listeners.web.port}`;
  const post = (path, type, body, base = url) => fetch(base + path, { method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json', 'X-RefAInery-Request': type }, body: JSON.stringify(body) });
  async function submit(goal, operationId) {
    const res = await post('/api/requests', 'submit', { goal, operationId });
    assert.equal(res.status, 202);
    return (await res.json()).requestId;
  }
  async function state(id) {
    const res = await fetch(`${url}/api/request-state/${id}`);
    assert.equal(res.status, 200);
    return res.json();
  }
  const settings = { REFAINERY_NOC_MODULE_PORT: String(hub.port), REFAINERY_FLOOR_MODULE_KEY_FILE: keyFile };
  await f.start(settings, hub);
  const id = await submit('Hold for local cancellation.', 'local-submit');
  await until(() => f.calls.length === 1);
  const running = await state(id);
  assert.equal(running.status, 'running');
  const list = await fetch(`${url}/api/requests`);
  assert.equal(list.status, 200);
  assert.ok((await list.json()).some(row => row.id === id));
  const path = `/api/requests/${id}/cancel`, body = { operationId: 'local-cancel' };
  assert.equal((await post(path, 'cancel', body, protectedURL)).status, 401);
  assert.equal((await state(id)).cancelRequested, false);
  const cancel = await post(path, 'cancel', body);
  assert.equal(cancel.status, 202);
  assert.deepEqual(await cancel.json(), { requestId: id, cancellationAccepted: true });
  await until(() => f.calls[0].closed);
  await until(async () => (await state(id)).status === 'cancelled');
  await f.stop();
  await f.start(settings, hub);
  assert.deepEqual(await state(id), { id, runId: running.runId, status: 'cancelled', cancelRequested: true,
    canSteer: false, canWrapUp: false, steering: [], timeBound: 'unbound', timeBoundRemainingMs: null,
    timeBoundTriggered: false, timeBoundStage: null, timeBoundCancelRemainingMs: null, cancellationReason: null });
  const next = await submit('Confirm the restarted coordinator can run new work.', 'after-restart');
  await until(async () => (await state(next)).status === 'completed');
  assert.equal(f.calls.length, 2);
  assert.match(JSON.stringify(f.calls[1].body.messages), /Confirm the restarted coordinator can run new work/);
  assert.deepEqual(f.fixtureErrors, []);
});

function toolNames(call) { return (call.body.tools ?? []).map(tool => tool.function.name).sort(); }

// @relation(RF-SWT-FLOOR-031, RF-SWT-FLOOR-032, RF-SYST-010, scope=line, role=Test)
test('web follow-up resumes one ordinary Pi transcript and guards concurrent sends', { timeout: 30_000 }, t => followupScenario(t, false));
test('NOC follow-up resumes the same transcript through headless FLOOR', { skip: nocSkip, timeout: 30_000 }, t => followupScenario(t, true));

// @relation(RF-SWT-FLOOR-181, scope=line, role=Test)
test('NOC replies in place through a managed worker', { skip: nocSkip, timeout: 30_000 }, async t => {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  t.after(release);
  const message = '@literal managed reply\nSecond line.';
  const f = await fixture(t, async (call, n) => {
    if (n === 1) return complete('previous managed result');
    assert.deepEqual(toolNames(call), toolNames(f.calls[0]));
    assert.match(contextText(call), /previous managed result/);
    assert.equal(call.body.messages.filter(m => m.role === 'user' && JSON.stringify(m.content).includes(JSON.stringify(message).slice(1, -1))).length, 1);
    if (n === 2) await hold;
    else assert.match(contextText(call), /FLOOR restarted/);
    return complete('managed reply result');
  });
  const { listenForFloor } = await import(nocHubPath);
  const key = 'a'.repeat(64), keyFile = join(f.root, 'module.key');
  await writeFile(keyFile, `${key}\n`, { mode: 0o600 });
  const hub = await listenForFloor({ port: 0, key });
  t.after(() => hub.close());
  const web = await nocWeb(t, hub);
  const moduleEnv = { REFAINERY_NOC_MODULE_PORT: String(hub.port), REFAINERY_FLOOR_MODULE_KEY_FILE: keyFile };
  await f.start(moduleEnv, hub);
  const { requestId } = await (await web.post('/api/requests', { goal: 'Original managed goal', operationId: 'original' })).json();
  const state = () => web.get(`/api/request-state/${requestId}`).then(r => r.json());
  const original = await until(async () => { const row = await state(); return row.status === 'completed' && row; });
  const list = async () => (await web.get('/api/pi-sessions').then(r => r.json())).sessions;
  const [session] = await list();
  const path = `/api/pi-sessions/${session.key}`;
  const detail = () => web.get(path).then(r => r.json());
  const send = (operationId, text = message) => web.post(path + '/reply', { operationId, message: text }, web.url, 'reply');
  const saved = await detail();
  assert.equal(saved.canReply, true);
  assert.equal((await web.get(`${path}?tip=${saved.latest}`).then(r => r.json())).canReply, false);
  assert.equal((await web.post(path + '/prompt', { prompt: message })).status, 409);
  const response = await send('reply-1');
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { requestId, runId: original.runId, replyAccepted: true });
  await until(() => f.calls.length === 2);
  assert.equal((await send('reply-2')).status, 409);
  assert.equal((await send('reply-1', 'different')).status, 409);
  assert.equal((await send('reply-1')).status, 202);
  await f.stop();
  release();
  await f.start(moduleEnv, hub);
  await until(async () => (await state()).status === 'completed');
  assert.equal((await state()).runId, original.runId);
  assert.deepEqual((await list()).map(row => row.key), [session.key]);
  assert.match(JSON.stringify((await detail()).entries), /managed reply result/);
  assert.equal((await send('reply-1')).status, 202);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.fixtureErrors, []);
});

// @relation(RF-SWT-FLOOR-181, scope=line, role=Test)
test('a managed reply to a child uses its own transcript and tool grant without waking the old parent', { timeout: 30_000 }, async t => {
  const f = await fixture(t, (call, n) => {
    if (n === 1) return delegate('First child');
    if (n === 2) return complete('saved child result');
    if (n === 3) return complete('saved parent result');
    assert.equal(n, 4);
    assert.deepEqual(toolNames(call), toolNames(f.calls[1]));
    assert.ok(!toolNames(call).includes('bash'));
    assert.match(contextText(call), /saved child result/);
    assert.doesNotMatch(contextText(call), /saved parent result/);
    assert.match(contextText(call), /Reply just to the child/);
    return complete('new child result');
  });
  await f.start();
  const { requestId } = await f.submit('Run the parent and child');
  const original = await f.settled(requestId);
  const list = async () => (await fetch(f.url + '/api/pi-sessions').then(r => r.json())).sessions;
  const originalKeys = (await list()).map(row => row.key).sort();
  const child = (await list()).find(row => row.managed?.agentId === 'agent-002');
  assert.ok(child);
  const post = (path, body, action) => fetch(f.url + path, { method: 'POST', headers: {
    origin: f.url, 'Content-Type': 'application/json', 'X-RefAInery-Request': action }, body: JSON.stringify(body) });
  assert.equal((await post(`/api/requests/${requestId}/resume`, { operationId: 'retired' }, 'submit')).status, 405);
  const path = `/api/pi-sessions/${child.key}`;
  const response = await post(path + '/reply', { operationId: 'child-reply', message: 'Reply just to the child' }, 'reply');
  assert.equal(response.status, 202);
  const settled = await f.settled(requestId);
  assert.equal(settled.status, 'completed');
  assert.equal(settled.runId, original.runId);
  assert.deepEqual((await list()).map(row => row.key).sort(), originalKeys);
  const childDetail = await fetch(f.url + path).then(r => r.json());
  assert.match(JSON.stringify(childDetail.entries), /new child result/);
  assert.equal(f.calls.length, 4);
  assert.deepEqual(f.fixtureErrors, []);
});

async function followupScenario(t, useNoc) {
  let release;
  const replying = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async (call, n) => {
    assert.equal(call.auth, 'Bearer ' + f.fixtureKey);
    const context = JSON.stringify(call.body.messages);
    assert.deepEqual(toolNames(call), ['bash', 'edit', 'read', 'write']);
    assert.match(context, /User profile extension fixture/);
    assert.match(context, /A skill from the user Pi profile/);
    if (n === 1) return { text: 'Original fixture reply' };
    assert.match(context, /Original fixture reply/);
    if (n === 2) {
      await replying;
      return { name: 'read', args: { path: 'followup.txt' } };
    }
    assert.equal(n, 3);
    assert.match(context, /Read from the original working directory/);
    return { text: 'A fixture follow-up reply' };
  });
  const prompt = '@literal\n--still literal';
  await writeFile(join(f.workspace, 'followup.txt'), 'Read from the original working directory');
  const seed = exec(pi, ['--print', '--provider', 'loopback', '--model', 'fixture', 'Original fixture question'],
    { env: f.env, cwd: f.workspace, timeout: 10_000 });
  seed.child.stdin.end();
  await seed;
  let web;
  if (useNoc) {
    const { listenForFloor } = await import(nocHubPath);
    const key = 'a'.repeat(64), keyFile = join(f.root, 'module.key');
    await writeFile(keyFile, `${key}\n`, { mode: 0o600 });
    const hub = await listenForFloor({ port: 0, key });
    t.after(() => hub.close());
    web = await nocWeb(t, hub);
    await f.start({ REFAINERY_NOC_MODULE_PORT: String(hub.port), REFAINERY_FLOOR_MODULE_KEY_FILE: keyFile }, hub);
  } else {
    await f.start();
    web = { get: path => fetch(f.url + path), post: (path, data, origin) => f.post(path, data, f.url, origin) };
  }
  const list = async () => (await web.get('/api/pi-sessions').then(r => r.json())).sessions;
  const [session] = await list();
  assert.equal(session.cwd, f.workspace);
  assert.equal(session.managed, null);
  const path = `/api/pi-sessions/${session.key}`;
  const detail = () => web.get(path).then(r => r.json());
  const post = data => web.post(path + '/prompt', data);
  assert.equal((await detail()).followup, 'idle');
  if (useNoc) assert.equal((await web.post(path + '/reply', { operationId: 'wrong-kind', message: prompt }, web.url, 'reply')).status, 409);
  assert.equal((await web.post(path + '/prompt', { prompt }, 'http://other.example')).status, 403);
  assert.equal((await post({ prompt: '  ' })).status, 400);
  assert.equal((await post({ prompt, cwd: '/tmp' })).status, 400);
  assert.equal((await web.post(`/api/pi-sessions/${'0'.repeat(64)}/prompt`, { prompt })).status, 404);
  try {
    assert.equal((await post({ prompt })).status, 202);
    assert.equal((await detail()).followup, 'running');
    assert.equal((await post({ prompt })).status, 409);
    await until(() => f.calls.length === 2);
  } finally { release(); }
  await until(async () => {
    const data = await detail();
    return data.followup === 'idle' && JSON.stringify(data.entries).includes('A fixture follow-up reply');
  });
  assert.match(JSON.stringify(f.calls[1].body.messages), /@literal\\n--still literal/);
  assert.deepEqual((await list()).map(s => s.key), [session.key]);
  assert.deepEqual(f.fixtureErrors, []);
  await rm(f.workspace, { recursive: true });
  assert.equal((await post({ prompt })).status, 503);
  await until(async () => (await detail()).followup === 'failed');
  assert.equal(f.calls.length, 3);
}

// @relation(RF-SWT-FLOOR-025, RF-SWT-FLOOR-026, RF-SWT-FLOOR-028, RF-SWT-FLOOR-044, RF-SWT-FLOOR-062, RF-SWT-FLOOR-063, RF-SYST-007, RF-SYST-008, RF-SYST-014, scope=line, role=Test)
test('host process delegates, reacts, saves native sessions, and allows interactive takeover', { timeout: 30_000 }, async t => {
  const f = await fixture(t, (call, n) => {
    assert.equal(call.auth, 'Bearer ' + f.fixtureKey);
    const text = JSON.stringify(call.body.messages);
    assert.doesNotMatch(text, /refainery\.session/);
    if (n === 1) {
      assert.deepEqual(toolNames(call), ['bash', 'get_goal', 'spawn_agent', 'update_goal']);
      assert.match(text, /Act as the parent fixture/);
      assert.match(text, /User profile extension fixture/);
      assert.match(text, /A skill from the user Pi profile/);
      assert.match(text, /non-interactive session/);
      assert.doesNotMatch(text, /Fixture first reply|Configured get_goal|staged receipt/);
      // @relation(RF-SWT-FLOOR-160, scope=line, role=Test)
      assert.match(JSON.stringify(call.body.tools), /child: Offline fixture worker/);
      return [{ name: 'update_goal', args: { status: 'complete' } }, { name: 'bash', args: { command: 'touch unsafe-batch-marker' } }];
    }
    if (n === 2) return { name: 'spawn_agent', args: { agent_type: 'child', task_name: 'Fixture delegation', message: 'Child only objective.' } };
    if (n === 3) {
      assert.match(text, /Child only objective/);
      assert.match(text, /User profile extension fixture/);
      assert.match(text, /A skill from the user Pi profile/);
      assert.deepEqual(toolNames(call), ['ls', 'read']);
      return { name: 'ls', args: {} };
    }
    if (n === 4) { assert.match(text, /Child only objective/); return complete('Exact child report: 一行'); }
    if (n === 5) {
      assert.match(text, /agent_returned/); assert.match(text, /Exact child report: 一行/);
      assert.match(text, /tool-.*fixture-2/); // Same parent history, not a new session.
      return { text: 'Free-form prose must not settle the workflow.' };
    }
    if (n === 6) { assert.match(text, /Continue the active goal/); return complete('Root finished.'); }
    if (n === 7) {
      assert.match(text, /Manual continuation from Pi/);
      assert.ok(!toolNames(call).includes('update_goal'));
      return { text: 'Local continuation, not a new workflow result.' };
    }
    assert.fail('Unexpected extra provider call');
  });
  await f.start({ REFAINERY_BIND: '0.0.0.0' }); assert.equal(f.calls.length, 0);
  assert.equal((await f.post('/api/requests', { prompt: 'other origin' }, f.networkUrl, 'http://example.invalid')).status, 403);
  assert.match(await f.control({ type: 'enable', token: 'should-not-be-accepted' }), /^rejected/);
  const response = await f.post('/api/requests', { prompt: 'Evaluate the host fixture.' }, f.networkUrl);
  assert.equal(response.status, 202);
  const accepted = await response.json();
  assert.equal(accepted.status, 'queued');
  const ended = await f.settled(accepted.requestId);
  assert.deepEqual(f.fixtureErrors, []);
  assert.equal(ended.status, 'completed', JSON.stringify(ended));
  assert.equal(f.calls.length, 6);
  assert.equal((await fetch(`${f.url}/api/jobs/${ended.runId}/timeline`)).status, 404);
  assert.equal((await fetch(`${f.url}/api/preview`)).status, 404);
  const native = join(f.profile, 'sessions');
  const paths = (await readdir(native, { recursive: true })).filter(path => path.endsWith('.jsonl'));
  assert.equal(paths.length, 2);
  const saved = await Promise.all(paths.map(path => readFile(join(native, path), 'utf8')));
  const parent = saved.find(text => text.includes('"agentId":"agent-001"'));
  const child = saved.find(text => text.includes('"agentId":"agent-002"'));
  assert.match(parent, /Root finished/); assert.match(child, /Exact child report/);
  for (const [index, transcript] of [parent, child].entries()) {
    const [header, ...entries] = transcript.trimEnd().split('\n').map(line => JSON.parse(line));
    assert.equal(header.cwd, f.workspace);
    const markers = entries.filter(entry => entry.type === 'custom' && entry.customType === 'refainery.session');
    assert.deepEqual(markers.map(marker => marker.data), [
      { v: 1, sessionId: header.id, runId: ended.runId, requestId: accepted.requestId, agentId: `agent-00${index + 1}` },
    ]);
  }
  const sessions = await fetch(f.networkUrl + '/api/pi-sessions').then(response => response.json());
  assert.equal(sessions.sessions.length, 2);
  assert.ok(sessions.sessions.every(session => session.managed?.runId === ended.runId));
  for (const { key, managed } of sessions.sessions) {
    const response = await fetch(`${f.networkUrl}/api/pi-sessions/${key}?tier=1&errors=0`);
    assert.equal(response.status, 200);
    const { entries, followup, delegations, statisticsRevision } = await response.json();
    assert.equal(followup, null);
    assert.equal((await f.post(`/api/pi-sessions/${key}/prompt`, { prompt: 'Not a goal' }, f.networkUrl)).status, 409);
    const root = managed.agentId === 'agent-001';
    assert.deepEqual(entries.map(card => card.title), root
      ? ['Submitted goal', 'Agent spawned', 'Agent returned', 'Goal report'] : ['Submitted goal', 'Goal report']);
    const goal = entries[0], report = entries.at(-1);
    assert.equal(report.context, 'complete');
    const responseCards = await fetch(`${f.networkUrl}/api/pi-sessions/${key}?tier=1&errors=0&usage=1`)
      .then(response => response.json()).then(({ entries }) => entries.filter(card => card.kind === 'usage'));
    assert.equal(responseCards.length, managed.agentId === 'agent-001' ? 5 : 2);
    for (const { usage } of responseCards) {
      const { input, output, totalTokens } = usage.tokens;
      assert.deepEqual({ input, output, totalTokens }, { input: 100, output: 20, totalTokens: 120 });
    }
    if (root) {
      assert.match(goal.body[0].html, /Evaluate the host fixture/);
      assert.match(report.body[0].html, /Root finished/);
      const [, spawned, returned] = entries;
      const child = sessions.sessions.find(session => session.managed.agentId === 'agent-002');
      assert.equal(spawned.delegationId, child.managed.agentId);
      assert.equal(delegations[0].transcript.key, child.key);
      assert.equal(delegations[0].status, 'complete');
      assert.match(delegations[0].preview, /Exact child report/);
      const stats = await fetch(`${f.networkUrl}/api/pi-sessions/${key}/statistics`).then(r => r.json());
      assert.equal(stats.revision, statisticsRevision);
      assert.equal(stats.usage.metrics.totalTokens.value, 600);
      assert.equal(stats.rollup.usage.metrics.totalTokens.value, 840);
      assert.deepEqual(stats.rollup.agents.map(agent => agent.key), [key, child.key]);
      assert.equal(spawned.context, 'Fixture delegation · child');
      assert.match(spawned.body[0].html, /Child only objective/);
      assert.equal(returned.context, 'Fixture delegation · child · complete');
      assert.match(returned.body[0].html, /Exact child report: 一行/);
      assert.ok(spawned.line < returned.line);
      const { entries: conversation } = await fetch(`${f.networkUrl}/api/pi-sessions/${key}?tier=2&errors=0`).then(r => r.json());
      assert.deepEqual(conversation.filter(card => ['Agent spawned', 'Agent returned'].includes(card.title)), [spawned, returned]);
    } else {
      assert.equal(delegations, undefined);
      assert.match(goal.body[0].html, /Child only objective/);
      assert.match(report.body[0].html, /Exact child report: 一行/);
    }
  }
  assert.doesNotMatch(parent + child, new RegExp(f.fixtureKey));
  const head = JSON.parse(parent.split('\n', 1)[0]);
  // @relation(RF-SYST-009, scope=line, role=Test)
  await assert.rejects(access(join(head.cwd, 'unsafe-batch-marker')), { code: 'ENOENT' });
  assert.deepEqual(await readdir(f.workspace), [], 'no per-request directories or files were created');
  assert.deepEqual(await readdir(f.storage), ['saved.txt']);
  assert.equal(await readFile(join(f.storage, 'saved.txt'), 'utf8'), 'offline archive fixture');
  const rpc = new PiRpc(pi, ['--no-approve', '--no-extensions', '--no-mcp', '--session-id', head.id], head.cwd, f.env);
  try {
    const state = await rpc.command('get_state');
    assert.equal(state.sessionId, head.id);
    assert.ok(state.sessionFile.startsWith(join(f.profile, 'sessions') + '/'));
    assert.equal(await readFile(state.sessionFile, 'utf8'), parent);
    await rpc.prompt('Manual continuation from Pi.');
    assert.match(await readFile(state.sessionFile, 'utf8'), /Local continuation, not a new workflow result/);
    assert.deepEqual(f.fixtureErrors, []);
  } finally { await rpc.close(); }
});

// @relation(RF-SWT-FLOOR-068, RF-SYST-019, scope=line, role=Test)
test('mixed spawn rounds wait for all tools and use shared provider seats', { timeout: 60_000 }, async t => {
  for (const mode of ['idle', 'contended', 'cancelled']) await t.test(mode, async t => {
    const names = ['First audit', 'Second audit'];
    const spawnAudit = name => ({ name: 'spawn_agent', args: { agent_type: 'child', task_name: name, message: name } });
    let releaseRival, releaseFirst, releaseSecond;
    const rival = new Promise(resolve => { releaseRival = resolve; });
    const replies = [new Promise(resolve => { releaseFirst = resolve; }), new Promise(resolve => { releaseSecond = resolve; })];
    let work, parentPrompts = 0, rivalStarted = false;
    const childStarts = new Set();
    const f = await fixture(t, async call => {
      const text = JSON.stringify(call.body.messages);
      if (text.includes('Competing goal')) {
        rivalStarted = true;
        await rival;
        return complete('Competing goal done');
      }
      if (text.includes('Act as the child fixture')) {
        await access(join(work, 'round-finished'));
        const index = names.findIndex(name => text.includes(name));
        assert.ok(index >= 0 && !childStarts.has(index));
        childStarts.add(index);
        await replies[index];
        return { text: `Child report ${index}` };
      }
      if (++parentPrompts === 1) return [spawnAudit(names[0]), spawnAudit(names[1]), { name: 'bash', args: {
        command: 'touch round-started; while [ ! -f release-round ]; do sleep .03; done; touch round-finished',
      } }];
      assert.equal(parentPrompts, 2);
      assert.match(text, /agent_returned/);
      assert.match(text, /Child report 1/);
      assert.doesNotMatch(text, /Child report 0/);
      assert.match(text, /tool-.*fixture-/); // The original parent conversation is resumed.
      return complete('Acted on the available audit');
    }, { capacity: 2 });
    const checkpoint = requestId => {
      const db = new DatabaseSync(f.database, { readOnly: true });
      try {
        const row = db.prepare('SELECT checkpoint FROM runs WHERE request_id=?').get(requestId);
        return row && JSON.parse(row.checkpoint);
      } finally { db.close(); }
    };
    await f.start({ REFAINERY_BIND: '0.0.0.0' });
    try {
      let competing;
      if (mode === 'contended') {
        competing = await f.submit('Competing goal');
        await until(() => rivalStarted);
      }
      const goal = await f.submit('Run two independent audits');
      work = f.workspace;
      await until(() => access(join(work, 'round-started')).then(() => true, () => false));
      assert.deepEqual(checkpoint(goal.requestId).agents.map(agent => agent.status), ['running', 'staged', 'staged']);
      assert.equal(childStarts.size, 0);
      if (mode === 'cancelled') {
        assert.equal((await f.post(`/api/requests/${goal.requestId}/cancel`, {}, f.networkUrl)).status, 200);
        assert.equal((await f.settled(goal.requestId)).status, 'cancelled');
        assert.equal(f.calls.length, 1, 'no child receives a prompt from a cancelled round');
        assert.deepEqual(f.fixtureErrors, []);
        return;
      }
      await writeFile(join(work, 'release-round'), '');
      if (competing) {
        await until(() => childStarts.size >= 1);
        assert.deepEqual([...childStarts], [0]);
        const parked = checkpoint(goal.requestId).agents;
        assert.deepEqual(parked.map(agent => agent.status), ['waiting', 'running', 'ready']);
        assert.equal(parked[2].sessionId, null, 'a queued child has not started Pi');
        releaseRival();
      }
      await until(() => childStarts.size === 2);
      assert.equal(parentPrompts, 1);
      releaseSecond();
      const ended = await f.settled(goal.requestId);
      assert.deepEqual(f.fixtureErrors, []);
      assert.equal(ended.status, 'completed', JSON.stringify(ended));
      assert.equal(parentPrompts, 2);
      const { sessions } = await fetch(`${f.url}/api/pi-sessions`).then(r => r.json());
      const root = sessions.find(({ managed }) => managed?.requestId === goal.requestId && managed.agentId === 'agent-001');
      for (const tier of [1, 2]) {
        const { entries } = await fetch(`${f.url}/api/pi-sessions/${root.key}?tier=${tier}&errors=0`).then(r => r.json());
        const spawns = entries.filter(card => card.title === 'Agent spawned');
        assert.deepEqual(spawns.map(card => card.context), names.map(name => `${name} · child`));
        const returns = entries.filter(card => card.title === 'Agent returned');
        assert.deepEqual(returns.map(card => card.context), [`${names[1]} · child · complete`]);
        assert.equal(returns[0].failed, false);
        assert.match(returns[0].body[0].html, /Child report 1/);
      }
      if (competing) assert.equal((await f.settled(competing.requestId)).status, 'completed');
    } finally {
      if (work) await writeFile(join(work, 'release-round'), '').catch(() => {});
      releaseRival(); releaseFirst(); releaseSecond();
    }
  });
});

// @relation(RF-SWT-FLOOR-021, scope=line, role=Test)
test('host cancellation frees capacity and restart does not replay interrupted work', { timeout: 30_000 }, async t => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async (_call, n) => { if (n === 1) await blocked; return complete(`response-${n}`); });
  t.after(release);
  await f.start({ REFAINERY_BIND: '0.0.0.0' });
  const first = await f.submit('Keep an inference open.');
  await until(() => f.calls.length === 1);
  const next = await f.submit('Run after capacity becomes free.', 'background');
  assert.equal(await f.item(next.requestId).then(x => x.status), 'queued');
  const cancel = await f.post(`/api/requests/${first.requestId}/cancel`, {}, f.networkUrl);
  assert.equal(cancel.status, 200);
  assert.deepEqual(await cancel.json(), { cancelled: true });
  await until(() => f.calls[0].closed);
  assert.equal((await f.settled(first.requestId)).status, 'cancelled');
  assert.equal((await f.settled(next.requestId)).status, 'completed');
  assert.equal(f.calls.length, 2);
  await f.stop(); await f.start();
  assert.equal((await (await fetch(f.url + '/api/status')).json()).access, 'local');
  const sessions = (await (await fetch(f.url + '/api/pi-sessions')).json()).sessions;
  assert.equal(sessions.length, 2);
  assert.ok(sessions.every(session => session.managed?.sessionId === session.sessionId));
  await assert.rejects(fetch(f.networkUrl + '/api/status'));
  assert.equal((await f.item(first.requestId)).status, 'cancelled');
  assert.equal(f.calls.length, 2);
});

async function abortAfterSavedTool(f, { repeat = false } = {}) {
  await writeFile(join(f.profile, 'extensions', 'unexpected-abort.ts'), `export default function(pi) {
    pi.on('before_provider_request', (event, ctx) => {
      const messages = event.payload.messages;
      if (messages.some(m => m.role === 'tool' && JSON.stringify(m.content).includes('saved-tool-output')) &&
          (${repeat} || !messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('Please continue')))) ctx.abort();
    });
  }`);
}

const saveTool = { name: 'bash', args: { command: "echo once >> recovery-side-effects; echo saved-tool-output" } };

test('a child resumes its verified session after an unexpected Pi abort and reports once', { timeout: 30_000 }, async t => {
  const f = await fixture(t, (call, n) => {
    const messages = call.body.messages;
    if (n === 1) return delegate('Abort fixture');
    if (n === 2) return saveTool;
    if (n === 3) {
      assert.equal(messages.filter(({ role, content }) => role === 'user' &&
        (typeof content === 'string' ? content : content.map(part => part.text).join('')) === 'Please continue').length, 1);
      assert.equal(messages.filter(m => m.role === 'tool' && JSON.stringify(m.content).includes('saved-tool-output')).length, 1);
      return complete('Recovered child report');
    }
    assert.equal(n, 4);
    assert.equal(JSON.stringify(messages).split('Recovered child report').length - 1, 1);
    return complete('Parent received the report');
  });
  await writeFile(join(f.config, 'agents', 'child.yaml'), stringify({ schemaVersion: 3, id: 'child', name: 'child',
    extends: 'builtin:agent', availableTools: ['update_goal', 'bash'], allowedAgents: [] }));
  await abortAfterSavedTool(f);
  await f.start();
  const { requestId } = await f.submit('Complete with a recovered child.');
  const final = await f.settled(requestId);
  assert.deepEqual(f.fixtureErrors, []);
  assert.equal(final.status, 'completed', `Provider calls: ${f.calls.length}`);
  assert.equal(await readFile(join(f.workspace, 'recovery-side-effects'), 'utf8'), 'once\n');
  const { sessions } = await fetch(`${f.url}/api/pi-sessions`).then(r => r.json());
  assert.equal(sessions.filter(s => s.managed?.requestId === requestId).length, 2);
  assert.equal(f.calls.length, 4);
  assert.deepEqual(f.fixtureErrors, []);
});

test('a second unexpected abort interrupts the root rather than retrying forever', { timeout: 30_000 }, async t => {
  const f = await fixture(t, () => saveTool);
  await abortAfterSavedTool(f, { repeat: true });
  await f.start();
  const { requestId } = await f.submit('Abort the root twice.');
  assert.equal((await f.settled(requestId)).status, 'interrupted');
  const { sessions } = await fetch(`${f.url}/api/pi-sessions`).then(r => r.json());
  const { entries } = await fetch(`${f.url}/api/pi-sessions/${sessions[0].key}?tier=2`).then(r => r.json());
  assert.equal(JSON.stringify(entries).split('Please continue').length - 1, 1);
  assert.equal(await readFile(join(f.workspace, 'recovery-side-effects'), 'utf8'), 'once\n');
  assert.equal(f.calls.length, 1);
});

const responseLimitPrompt = 'Response limit reached. Please break up your tool calls, replies, and other responses into smaller chunks.';
const limitedReply = { text: 'Unfinished response', finishReason: 'length' };

test('a child recovers from a response limit in the same session without replaying tools', { timeout: 30_000 }, async t => {
  const f = await fixture(t, (call, n) => {
    if (n === 1) return delegate('Response limit fixture');
    if (n === 2) return saveTool;
    if (n === 3) return limitedReply;
    if (n === 4) {
      assert.equal(contextText(call).split(responseLimitPrompt).length - 1, 1);
      assert.equal(call.body.messages.filter(m => m.role === 'tool' && JSON.stringify(m.content).includes('saved-tool-output')).length, 1);
      return complete('Recovered from the response limit');
    }
    assert.equal(n, 5);
    assert.equal(contextText(call).split('Recovered from the response limit').length - 1, 1);
    return complete('Parent received the report');
  });
  await writeFile(join(f.config, 'agents', 'child.yaml'), stringify({ schemaVersion: 3, id: 'child', name: 'child',
    extends: 'builtin:agent', availableTools: ['update_goal', 'bash'], allowedAgents: [] }));
  await f.start();
  const { requestId } = await f.submit('Complete with a child that hits the response limit.');
  assert.equal((await f.settled(requestId)).status, 'completed');
  assert.deepEqual(f.fixtureErrors, []);
  assert.equal(f.calls.length, 5);
  assert.equal(await readFile(join(f.workspace, 'recovery-side-effects'), 'utf8'), 'once\n');
  const { sessions } = await fetch(`${f.url}/api/pi-sessions`).then(r => r.json());
  assert.equal(sessions.filter(s => s.managed?.requestId === requestId).length, 2);
});

test('a second response limit interrupts the root rather than retrying forever', { timeout: 30_000 }, async t => {
  const f = await fixture(t, () => limitedReply);
  await f.start();
  const { requestId } = await f.submit('Hit the response limit twice.');
  assert.equal((await f.settled(requestId)).status, 'interrupted');
  assert.deepEqual(f.fixtureErrors, []);
  assert.equal(f.calls.length, 2);
  assert.equal(contextText(f.calls[1]).split(responseLimitPrompt).length - 1, 1);
  const { sessions } = await fetch(`${f.url}/api/pi-sessions`).then(r => r.json());
  const { entries } = await fetch(`${f.url}/api/pi-sessions/${sessions[0].key}?tier=2`).then(r => r.json());
  const retry = entries.filter(card => JSON.stringify(card.body).includes(responseLimitPrompt));
  assert.deepEqual(retry.map(card => card.title), ['Harness message']);
});

test('a configured prompt timeout does not trigger Pi abort recovery', { timeout: 30_000 }, async t => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  t.after(release);
  const f = await fixture(t, async () => { await blocked; return complete('Too late'); });
  await writeFile(join(f.config, 'runtime.json'), JSON.stringify({ schemaVersion: 1, promptTimeoutMs: 1000 }));
  await f.start();
  const { requestId } = await f.submit('Wait until the prompt times out.');
  assert.equal((await f.settled(requestId)).status, 'interrupted');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].closed, true);
});

// @relation(RF-SWT-FLOOR-004, scope=line, role=Test)
test('native restart continues the same session without replaying a tool, and admits queued work', { timeout: 30_000 }, async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async (call, n) => {
    if (n === 1) return { name: 'bash', args: { command: 'printf "%s\\n" "$REFAINERY_FLOOR" >> restarted.txt' } };
    if (n === 2) await held;
    if (n === 3) assert.match(JSON.stringify(call.body.messages), /FLOOR restarted/);
    if (n === 4) assert.match(JSON.stringify(call.body.messages), /queued before shutdown/);
    return complete(`response-${n}`);
  });
  t.after(release);
  await f.start();
  const { requestId: running } = await f.submit('Already running before shutdown.');
  await until(() => f.calls.length === 2);
  const { runId } = await f.item(running);
  const before = (await fetch(`${f.url}/api/pi-sessions`).then(r => r.json())).sessions[0];
  const { requestId: queued } = await f.submit('Still queued before shutdown.', 'background');
  assert.equal((await f.item(queued)).status, 'queued');
  await f.stop(); await f.start();
  const resumed = await f.settled(running);
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.runId, runId);
  assert.equal((await f.settled(queued)).status, 'completed');
  const sessions = (await fetch(`${f.url}/api/pi-sessions`).then(r => r.json())).sessions;
  assert.deepEqual(sessions.filter(s => s.managed?.requestId === running).map(s => s.key), [before.key]);
  const { entries } = await fetch(`${f.url}/api/pi-sessions/${before.key}?tier=2`).then(r => r.json());
  const restartCards = entries.filter(card => JSON.stringify(card.body).includes('FLOOR restarted.'));
  assert.deepEqual(restartCards.map(({ kind, title }) => ({ kind, title })), [{ kind: 'activity', title: 'Harness message' }]);
  const native = join(f.profile, 'sessions');
  const paths = (await readdir(native, { recursive: true })).filter(path => path.endsWith('.jsonl'));
  const persisted = (await Promise.all(paths.map(path => readFile(join(native, path), 'utf8'))))
    .flatMap(file => file.trimEnd().split('\n').map(line => JSON.parse(line)));
  assert.ok(!persisted.some(entry => entry.message?.role === 'user' && JSON.stringify(entry.message).includes('FLOOR restarted.')));
  assert.ok(persisted.some(entry => {
    const custom = entry.type === 'custom_message' ? entry : entry.message?.role === 'custom' ? entry.message : null;
    return custom?.details?.source === 'harness-event' && JSON.stringify(custom.content).includes('FLOOR restarted.');
  }));
  assert.ok(f.calls[2].body.messages.filter(m => m.role === 'user').every(m => typeof m.content === 'string'
    ? m.content.trim() : m.content.some(part => part.type !== 'text' || part.text.trim())));
  assert.equal(await readFile(join(f.workspace, 'restarted.txt'), 'utf8'), '1\n');
  assert.equal(f.calls.length, 4);
  assert.deepEqual(f.fixtureErrors, []);
});

// @relation(RF-SWT-FLOOR-179, scope=line, role=Test)
test('resume refreshes the granted skills and instructions from the live agent config', { timeout: 30_000 }, async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  t.after(release);
  const f = await fixture(t, async (call, n) => {
    if (n === 1) return { name: 'bash', args: { command: 'echo held > held.txt' } };
    if (n === 2) await held;
    return complete(`response-${n}`);
  });
  const parentFile = join(f.config, 'agents', 'parent.yaml');
  const definition = parse(await readFile(parentFile, 'utf8'));
  // Close the skill set before dispatch so the saved checkpoint carries no skills.
  definition.skills = [];
  await writeFile(parentFile, stringify(definition));
  await f.start();
  const { requestId } = await f.submit('Resume with refreshed resources.');
  await until(() => f.calls.length === 2);
  const before = f.calls.slice(0, 2).map(contextText).join('\n');
  assert.doesNotMatch(before, /profile-fixture|refreshed parent/);
  await f.stop();
  // The live configuration moves on while the run is stopped: new spawn
  // resources plus a tool grant the resumed session must not adopt.
  definition.instructions = 'Act as the refreshed parent fixture.';
  definition.skills = ['profile-fixture'];
  definition.availableTools = [...definition.availableTools, 'write'];
  await writeFile(parentFile, stringify(definition));
  await f.start();
  const result = await f.settled(requestId);
  assert.equal(result.status, 'completed');
  const after = f.calls.slice(2).map(contextText).join('\n');
  assert.match(after, /refreshed parent fixture/);
  assert.match(after, /profile-fixture/);
  const declared = f.calls.slice(2).flatMap(call => (call.body.tools ?? []).map(tool => tool.function?.name ?? tool.name));
  assert.ok(declared.includes('bash'), `the saved tool grant must stay active: ${declared}`);
  assert.ok(!declared.includes('write'), `the saved tool grant must not gain the new tool: ${declared}`);
  assert.deepEqual(f.fixtureErrors, []);
});

// @relation(RF-SWT-FLOOR-004, scope=line, role=Test)
test('a managed tool can trigger fixture shutdown and continue on the next boot', { timeout: 30_000 }, async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const f = await fixture(t, async (call, n) => {
    if (n === 1) return { name: 'bash', args: { command:
      'echo attempting-once >> restart-attempts; kill -TERM "$(<.fixture-coordinator-pid)"; sleep 5' } };
    if (!JSON.stringify(call.body.messages).includes('FLOOR restarted')) await held;
    return complete('continued after self-restart');
  }, { direct: true, recordPid: true });
  await f.start();
  const { requestId } = await f.submit('Restart this disposable fixture and continue.');
  await until(async () => (await readFile(join(f.workspace, 'restart-attempts'), 'utf8').catch(() => '')) === 'attempting-once\n');
  await until(() => fetch(`${f.url}/api/status`).then(() => false, () => true));
  await f.stop();
  await f.start();
  assert.equal((await f.settled(requestId)).status, 'completed');
  assert.equal(await readFile(join(f.workspace, 'restart-attempts'), 'utf8'), 'attempting-once\n');
  assert.equal(f.calls.filter(call => JSON.stringify(call.body.messages).includes('FLOOR restarted')).length, 1);
  assert.deepEqual(f.fixtureErrors, []);
});

// @relation(RF-SWT-FLOOR-004, RF-SWT-FLOOR-167, scope=line, role=Test)
test('restart resumes a waiting parent and unfinished child without rerunning completed siblings', { timeout: 30_000 }, async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async (call, n) => {
    if (n === 1) return [
      { name: 'spawn_agent', args: { agent_type: 'child', task_name: 'Done', message: 'Finish child A.' } },
      { name: 'spawn_agent', args: { agent_type: 'child', task_name: 'Hold', message: 'Hold child B.' } },
    ];
    const messages = JSON.stringify(call.body.messages);
    if (n === 2) { assert.match(messages, /Finish child A/); return complete('saved child A report'); }
    if (n === 3) { assert.match(messages, /saved child A report/); return { text: 'Wait for the other child report.' }; }
    if (n === 4) { assert.match(messages, /Hold child B/); await held; }
    if (messages.includes('Act as the child fixture')) {
      assert.match(messages, /Hold child B.*FLOOR restarted/);
      return complete('saved child B report');
    }
    assert.match(messages, /FLOOR restarted.*agent_returned/);
    assert.equal(messages.split('saved child A report').length - 1, 1);
    if (!messages.includes('saved child B report')) return { text: 'Wait for the other child report.' };
    return complete('both child reports delivered');
  });
  t.after(release);
  await f.start();
  const { requestId } = await f.submit('Finish both delegated assignments.');
  await until(() => f.calls.length === 4);
  const { runId } = await f.item(requestId);
  await f.stop(); await f.start();
  const result = await f.settled(requestId);
  assert.equal(result.status, 'completed');
  assert.equal(result.runId, runId);
  const sessions = (await fetch(`${f.url}/api/pi-sessions`).then(r => r.json())).sessions;
  assert.equal(sessions.filter(s => s.managed?.requestId === requestId).length, 3);
  const parent = sessions.find(session => session.managed?.requestId === requestId && session.managed?.isRoot);
  const { entries } = await fetch(`${f.url}/api/pi-sessions/${parent.key}?tier=2`).then(r => r.json());
  assert.ok(entries.some(card => card.kind === 'activity' && JSON.stringify(card.body).includes('FLOOR restarted.')));
  assert.ok(!entries.some(card => card.kind === 'prompt' && JSON.stringify(card.body).includes('FLOOR restarted.')));
  assert.equal(entries.filter(card => card.title === 'Agent returned').length, 2);
  assert.equal(f.calls.length, 6);
  assert.deepEqual(f.fixtureErrors, []);
});

test('a missing transcript interrupts recovery instead of replaying the assignment', { timeout: 30_000 }, async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async (_call, n) => { if (n === 1) await held; return complete('fixture outcome'); });
  t.after(release);
  await f.start();
  const { requestId } = await f.submit('Do not repeat this goal if its transcript is missing.');
  await until(() => f.calls.length === 1);
  await f.stop();
  const native = join(f.profile, 'sessions');
  const files = (await readdir(native, { recursive: true })).filter(path => path.endsWith('.jsonl'));
  assert.equal(files.length, 1);
  await rm(join(native, files[0]));
  await f.start();
  assert.equal((await f.settled(requestId)).status, 'interrupted');
  assert.equal(f.calls.length, 1);
});

// @relation(RF-SWT-FLOOR-005, RF-SYST-004, scope=line, role=Test)
test('a killed Pi worker leaves the native transcript and does not halt other jobs', { timeout: 30_000 }, async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async (_call, n) => {
    if (n === 1) return { name: 'get_goal', args: {} };
    if (n === 2) await held;
    return complete(`response-${n}`);
  });
  t.after(release);
  const wrapper = join(f.root, 'record-worker');
  await writeFile(wrapper, `#!/bin/sh
for arg do
  if [ "$arg" = --session-id ]; then printf '%s\\n' "$$" > .fixture-worker-pid; break; fi
done
exec "$REFAINERY_WRAPPED_PI" "$@"
`, { mode: 0o700 });
  await f.start({ REFAINERY_PI_BIN: wrapper, REFAINERY_WRAPPED_PI: pi });
  const first = await f.submit('Stop this dedicated fixture worker during its second call.');
  await until(() => f.calls.length === 2);
  const worker = Number(await readFile(join(f.workspace, '.fixture-worker-pid'), 'utf8'));
  assert.ok(Number.isSafeInteger(worker) && worker > 1 && worker !== process.pid);
  process.kill(worker, 'SIGKILL');
  const interrupted = await f.settled(first.requestId);
  assert.equal(interrupted.status, 'interrupted');
  const { sessions } = await fetch(`${f.url}/api/pi-sessions`).then(r => r.json());
  const session = sessions.find(item => item.managed?.requestId === first.requestId);
  assert.ok(session);
  const detail = await fetch(`${f.url}/api/pi-sessions/${session.key}?tier=3`);
  assert.equal(detail.status, 200);
  assert.match(await detail.text(), /get_goal/);
  const next = await f.submit('Run after the other process died.');
  assert.equal((await f.settled(next.requestId)).status, 'completed');
  assert.equal(f.calls.length, 3);
});

function withState(f, read, options = { readOnly: true }) {
  const db = new DatabaseSync(f.database, options);
  try { return read(db); } finally { db.close(); }
}

// @relation(RF-SWT-FLOOR-010, RF-SWT-FLOOR-018, RF-SYST-001, scope=line, role=Test)
test('both intake acknowledgments survive immediate coordinator SIGKILL', { timeout: 45_000 }, async t => {
  for (const source of ['web', 'cli']) await t.test(source, async t => {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const f = await fixture(t, async (call, n) => {
      if (n === 1) await held;
      else assert.match(JSON.stringify(call.body.messages), n === 2 ? /FLOOR restarted/ : /Queued goal survives/);
      return complete(`response-${n}`);
    }, { direct: true });
    t.after(release);
    await f.start(await f.crashEnv());
    const first = await f.submit('Occupy the only provider seat.');
    await until(() => f.calls.length === 1);
    await f.trackWorker();
    const prompt = '  Queued goal survives 雪\nexact text  \n', key = `crash-${source}`;
    let accepted;
    if (source === 'web') {
      const response = await f.post('/api/requests', { prompt, rootAgent: 'parent', priority: 'background', sourceRequestId: key });
      assert.equal(response.status, 202);
      accepted = await response.json();
    } else {
      const command = exec(process.execPath, ['source/submit.ts', '--prompt-stdin', '--root-agent', 'parent', '--priority', 'background',
        '--request-key', key], { env: f.env, timeout: 5_000 });
      command.child.stdin.end(prompt);
      accepted = JSON.parse((await command).stdout.trimEnd().split('\n').at(-1));
    }
    await f.expectCrash({ kill: true });
    await until(() => f.calls[0].closed);
    assert.match(accepted.requestId, /^request-/);
    assert.equal(accepted.runId, null);
    await f.start();
    const item = await f.settled(accepted.requestId);
    assert.equal(item.status, 'completed');
    const { receivedAt, ...request } = item.request;
    assert.ok(Number.isFinite(Date.parse(receivedAt)));
    assert.deepEqual(request, { id: accepted.requestId, rootAgent: 'parent', prompt, source, priority: 'background', sourceRequestId: key, timeBound: 'unbound' });
    assert.equal((await f.settled(first.requestId)).status, 'completed');
    assert.equal(f.calls.length, 3);
    assert.deepEqual(f.fixtureErrors, []);
  });
});

// @relation(RF-SWT-FLOOR-011, RF-SYST-002, scope=line, role=Test)
test('cancellation is committed when abort begins and survives a crash at that boundary', { timeout: 30_000 }, async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async (_call, n) => {
    if (n === 1) await held;
    return complete(`response-${n}`);
  }, { direct: true });
  t.after(release);
  const record = join(f.root, 'abort-observation.json');
  await f.start({ ...await f.crashEnv(), NODE_OPTIONS: `--import=${new URL('./fixtures/cancel-at-abort.mjs', import.meta.url).href}`,
    REFAINERY_TEST_DATABASE: f.database, REFAINERY_TEST_ABORT_RECORD: record });
  const first = await f.submit('This cancelled request must not replay.');
  await until(() => f.calls.length === 1);
  await f.trackWorker();
  await assert.rejects(f.post(`/api/requests/${first.requestId}/cancel`, {}));
  await f.expectCrash();
  assert.deepEqual(JSON.parse(await readFile(record, 'utf8')), { requestId: first.requestId, status: 'running', cancel_requested: 1 });
  await until(() => f.calls[0].closed);
  await f.start();
  const cancelled = await f.item(first.requestId);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.cancelRequested, true);
  const next = await f.submit('Prove restarted intake still works.');
  assert.equal((await f.settled(next.requestId)).status, 'completed');
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.fixtureErrors, []);
});

// @relation(RF-SWT-FLOOR-012, RF-SYST-003, scope=line, role=Test)
test('queue and workflow transaction failures halt the coordinator without acknowledging the write', { timeout: 45_000 }, async t => {
  for (const target of ['queue', 'cancel', 'workflow']) await t.test(target, async t => {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const callCount = target === 'workflow' ? 2 : 1;
    const f = await fixture(t, async (_call, n) => {
      if (target === 'workflow' && n === 1) return { name: 'get_goal', args: {} };
      if (n <= callCount) {
        await held;
        return complete('Workflow report that must not be acknowledged.');
      }
      // Pi may begin another turn in the same phase while RPC abort is in flight.
      // If it does, leave that connection open for the coordinator to abort.
      await new Promise(resolve => t.signal.addEventListener('abort', resolve, { once: true }));
      return { text: 'late fixture turn' };
    });
    t.after(release);
    await f.start();
    const running = await f.submit('Hold execution during injected database failure.');
    await until(() => f.calls.length >= callCount);
    const waiting = await f.submit('Stay queued after the fault.', 'background');
    assert.equal((await f.item(waiting.requestId)).status, 'queued');
    const readCheckpoint = () => withState(f, db => db.prepare('SELECT status, checkpoint FROM runs WHERE request_id = ?').get(running.requestId));
    const before = readCheckpoint();
    const rejected = 'Trigger queue write fault.';
    withState(f, db => db.exec(target === 'queue'
      ? `CREATE TRIGGER reject_queue_fixture BEFORE INSERT ON requests WHEN NEW.prompt = '${rejected}'
         BEGIN SELECT RAISE(ABORT, 'fixture queue write failed'); END`
      : target === 'cancel' ? `CREATE TRIGGER reject_cancel_fixture BEFORE UPDATE OF cancel_requested ON requests
         BEGIN SELECT RAISE(ABORT, 'fixture cancellation write failed'); END`
      : `CREATE TRIGGER reject_workflow_fixture BEFORE UPDATE OF checkpoint ON runs
         BEGIN SELECT RAISE(ABORT, 'fixture workflow write failed'); END`), { timeout: 5_000 });
    if (target === 'queue') {
      const response = await f.post('/api/requests', { prompt: rejected });
      assert.equal(response.status, 503);
      assert.match((await response.json()).error, /state write failed/i);
    // @relation(RF-SWT-FLOOR-011, scope=range_start, role=Test)
    } else if (target === 'cancel') {
      const response = await f.post(`/api/requests/${running.requestId}/cancel`, {});
      assert.equal(response.status, 503);
      assert.match((await response.json()).error, /could not durably record cancellation/i);
      assert.equal((await f.item(running.requestId)).cancelRequested, false);
    // @relation(RF-SWT-FLOOR-011, scope=range_end)
    } else release();
    await until(async () => (await fetch(f.url + '/api/status').then(r => r.json())).halted);
    await until(async () => !(await fetch(f.url + '/api/status').then(r => r.json())).busy);
    await until(() => f.calls.every(call => call.closed));
    assert.equal((await fetch(f.url + '/api/status').then(r => r.json())).enabled, false);
    assert.equal((await f.post('/api/requests', { prompt: 'Reject intake after halt.' })).status, 503);
    assert.deepEqual(readCheckpoint(), before, 'the rejected transaction did not change the committed checkpoint');
    assert.equal(withState(f, db => db.prepare('SELECT count(*) AS n FROM requests WHERE prompt = ?').get(rejected).n), 0);
    assert.equal((await f.item(waiting.requestId)).status, 'queued');
    await f.stop();
    if (target !== 'workflow') assert.equal(f.calls.length, callCount);
    assert.ok(f.calls.every(call => !JSON.stringify(call.body.messages).includes('Stay queued after the fault.')),
      'no queued goal may reach the provider');
    if (target === 'workflow') {
      const native = join(f.profile, 'sessions');
      const paths = (await readdir(native, { recursive: true })).filter(path => path.endsWith('.jsonl'));
      assert.equal(paths.length, 1);
      const entries = (await readFile(join(native, paths[0]), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
      assert.ok(entries.some(({ message }) => message?.role === 'assistant' &&
        message.content.some(block => block.type === 'toolCall' && block.name === 'update_goal')));
      assert.ok(!entries.some(({ message }) => message?.role === 'toolResult' && message.toolName === 'update_goal' &&
        message.isError !== true && message.details?.saved === true), 'Pi must not receive a successful saved receipt');
    }
    assert.deepEqual(f.fixtureErrors, []);
  });
});

// @relation(RF-SWT-FLOOR-002, RF-SYST-006, scope=line, role=Test)
test('shared intake scopes retry keys and sends HTTP 409 for changed payloads', { timeout: 30_000 }, async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async () => { await held; return complete('release fixture'); });
  t.after(release);
  await writeFile(join(f.config, 'agents.json'), JSON.stringify({ schemaVersion: 3, rootAgent: 'parent',
    rootAgents: ['parent', 'child'], agents: ['parent', 'child'] }));
  await f.start();
  const heldRequest = await f.submit('Hold capacity during retries.');
  await until(() => f.calls.length === 1);
  const payload = { prompt: '  Idempotent goal 雪\n', rootAgent: 'parent', priority: 'background', sourceRequestId: 'same-key' };
  const web = await f.post('/api/requests', payload);
  assert.equal(web.status, 202);
  const first = await web.json();
  const retry = await f.post('/api/requests', payload);
  assert.equal(retry.status, 202);
  assert.deepEqual(await retry.json(), first);
  await f.stop();
  await f.start();
  await until(() => f.calls.length === 2);
  assert.match(JSON.stringify(f.calls[1].body.messages), /FLOOR restarted/);
  assert.equal((await f.item(heldRequest.requestId)).status, 'running');
  const reopened = await f.post('/api/requests', payload);
  assert.equal(reopened.status, 202);
  assert.equal((await reopened.json()).requestId, first.requestId);
  for (const change of [{ prompt: 'changed text' }, { rootAgent: 'child' }, { priority: 'user-interactive' }]) {
    const conflict = await f.post('/api/requests', { ...payload, ...change });
    assert.equal(conflict.status, 409);
  }
  const cli = JSON.parse(await f.control({ type: 'submit', ...payload }));
  assert.match(cli.requestId, /^request-/);
  assert.notEqual(cli.requestId, first.requestId);
  const rows = withState(f, db => db.prepare('SELECT source, id FROM requests WHERE source_key = ? ORDER BY source').all(payload.sourceRequestId));
  assert.deepEqual(rows.map(row => [row.source, row.id]), [['cli', cli.requestId], ['web', first.requestId]]);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.fixtureErrors, []);
});

test('a managed agent granted ls can list its workspace without bash', { timeout: 30_000 }, async t => {
  const f = await fixture(t, async (call, turn) => {
    assert.deepEqual(toolNames(call), ['get_goal', 'ls', 'update_goal']);
    if (turn === 1) return { name: 'ls', args: { path: '.' } };
    assert.ok(call.body.messages.some(message => message.role === 'tool' &&
      JSON.stringify(message.content).includes('.ls-fixture')), 'Pi returns the listing to the agent');
    return complete('Listed the workspace.');
  });
  await writeFile(join(f.workspace, '.ls-fixture'), 'fixture');
  await writeFile(join(f.config, 'agents', 'parent.yaml'), stringify({ schemaVersion: 3, id: 'parent',
    name: 'parent', extends: 'builtin:agent', availableTools: ['get_goal', 'update_goal', 'ls'] }));
  await f.start();
  const { requestId } = await f.submit('List the workspace.');
  assert.equal((await f.settled(requestId)).status, 'completed');
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.fixtureErrors, []);
});

// The settings view asks the installed Pi which tools and skills it loads; that must cost no inference.
test('the catalog probe reads host Pi tools, schemas and profile skills without a model call',
  { timeout: 60_000 }, async t => {
  const f = await fixture(t, async () => ({ text: 'The catalog probe must never reach the model.' }));
  const catalog = await readPiCatalog({ executable: pi, env: f.env, version: '1.7.0' }, f.workspace,
    { allowedAgents: ['child'], descriptions: fixtureGuidance.toolDescriptions });
  const byName = new Map(catalog.tools.map(tool => [tool.name, tool]));
  // Every authorised grant must be a tool the installed Pi really loads, so the allowlist cannot
  // drift ahead of the host. The exceptions come from the service user's Pi profile
  // extensions, which the isolated fixture profile deliberately does not carry.
  const profileExtensionTools = new Set(['web_search', 'web_fetch', 'gufo_video']);
  for (const name of agentTools) {
    if (profileExtensionTools.has(name)) assert.equal(byName.has(name), false, `${name} is not a fixture-profile tool`);
    else assert(byName.has(name), `agent grant ${name} is not loadable by host Pi`);
  }
  assert.deepEqual(Object.keys(byName.get('read').parameters.properties).sort(), ['limit', 'offset', 'path']);
  for (const name of ['get_goal', 'update_goal', 'spawn_agent']) {
    assert.equal(byName.get(name)?.workflow, true, `${name} must report as a refAInery workflow tool`);
    assert.equal(byName.get(name).description, fixtureGuidance.toolDescriptions[name]);
  }
  assert.match(JSON.stringify(byName.get('spawn_agent').parameters), /"child"/);
  const skill = catalog.skills.find(entry => entry.name === 'profile-fixture');
  assert.equal(skill.description, 'A skill from the user Pi profile.');
  assert.equal(skill.invocation, '/skill:profile-fixture');
  assert.equal(skill.scope, 'user');
  assert.equal(catalog.piVersion, '1.7.0');
  assert.equal(f.calls.length, 0, 'the catalog probe sends no provider request');
  assert.deepEqual(f.fixtureErrors, []);
});

// @relation(RF-SWT-FLOOR-164, scope=range_start, role=Test)
test('a child report wakes its parent on arrival while its sibling is still running', { timeout: 30_000 }, async t => {
  let releaseSlow;
  const held = new Promise(resolve => { releaseSlow = resolve; });
  let parentTurns = 0;
  const f = await fixture(t, async call => {
    const text = JSON.stringify(call.body.messages);
    if (text.includes('Act as the child fixture')) {
      if (text.includes('Fast child objective')) {
        await until(() => f.calls.some(other => contextText(other).includes('Act as the child fixture') && contextText(other).includes('Slow child objective')));
        return complete('Fast report done');
      }
      await held;
      return complete('Slow report done');
    }
    if (++parentTurns === 1) {
      return [
        { name: 'spawn_agent', args: { agent_type: 'child', task_name: 'Fast', message: 'Fast child objective' } },
        { name: 'spawn_agent', args: { agent_type: 'child', task_name: 'Slow', message: 'Slow child objective' } },
      ];
    }
    assert.equal(parentTurns, 2);
    assert.match(text, /agent_returned/);
    assert.match(text, /\\"notify\\":\\"agent_returned\\"/);
    assert.match(text, /\\"event\\":\\"agent_returned\\"/);
    assert.match(text, /Fast report done/);
    assert.doesNotMatch(text, /Slow report done/, 'no whole-batch barrier: the sibling report is not held back');
    // The parent acts on the first report while the sibling's response is still held.
    return complete('Acted on the first report');
  }, { capacity: 2 });
  t.after(releaseSlow);
  await f.start();
  const { requestId } = await f.submit('Deliver early reports.');
  const ended = await f.settled(requestId);
  assert.equal(ended.status, 'completed', JSON.stringify(ended));
  assert.equal(f.calls.length, 4);
  assert.deepEqual(f.fixtureErrors, []);
  const slow = f.calls.find(call => contextText(call).includes('Act as the child fixture') && contextText(call).includes('Slow child objective'));
  await until(() => slow.closed);
});
// @relation(RF-SWT-FLOOR-164, scope=range_end)

// @relation(RF-SWT-FLOOR-171, RF-SYST-044, scope=line, role=Test)
test('every root outcome stops live workers, releases seats, and never resumes them', { timeout: 60_000 }, async t => {
  for (const outcome of ['complete', 'failed', 'blocked']) await t.test(outcome, async t => {
    const hung = Promise.withResolvers(), slowStarted = Promise.withResolvers();
    const f = await fixture(t, async call => {
      const text = contextText(call);
      if (text.includes('Unrelated capacity probe')) return complete('Capacity available');
      if (text.includes('Act as the child fixture')) {
        if (text.includes('Assignment: Held worker')) { slowStarted.resolve(call); return hung.promise; }
        await slowStarted.promise;
        return complete('Fast child done');
      }
      if (!text.includes('Fast child done')) return [delegate('Fast worker'), delegate('Held worker')];
      return complete(`Root chose ${outcome}`, outcome);
    }, { capacity: 2 });
    t.after(() => hung.resolve(complete('Must not be used')));
    await f.start();
    const { requestId } = await f.submit('Root ends before its held child.');
    const slow = await slowStarted.promise;
    const expected = outcome === 'complete' ? 'completed' : outcome;
    assert.equal((await f.settled(requestId)).status, expected);
    await until(() => slow.closed);
    const { requestId: probe } = await f.submit('Unrelated capacity probe');
    assert.equal((await f.settled(probe)).status, 'completed');
    assert.equal(f.calls.length, 5);
    await f.stop(); await f.start();
    assert.equal((await f.item(requestId)).status, expected);
    assert.equal(f.calls.length, 5);
    assert.deepEqual(f.fixtureErrors, []);
  });
});

async function enableAsyncDelegation(f) {
  const path = join(f.config, 'agents', 'parent.yaml');
  await writeFile(path, (await readFile(path, 'utf8')).replace('  - spawn_agent', '  - spawn_agent\n  - wait_agent\n  - list_agents'));
}

// @relation(RF-SWT-FLOOR-166, scope=line, role=Test)
for (const explicit of [true, false]) test(`single-seat parent can work after spawn then ${explicit ? 'wait_agent' : 'implicitly wait'}`, { timeout: 25000 }, async t => {
  const f = await fixture(t, (call, n) => {
    const text = contextText(call);
    if (n === 1) return delegate('One');
    if (n === 2) {
      assert(toolNames(call).includes('wait_agent'));
      assert.doesNotMatch(text, /Child done/);
      return explicit ? { name: 'wait_agent', args: {} } : { text: 'Waiting for One.' };
    }
    if (n === 3) { assert.match(text, /Assignment: One/); return { text: 'Child done' }; }
    assert.equal(n, 4);
    assert.equal(text.split('Child done').length, 2);
    return complete('Parent done');
  });
  await enableAsyncDelegation(f); await f.start();
  const { requestId } = await f.submit('Exercise one seat');
  assert.equal((await f.settled(requestId)).status, 'completed');
  assert.deepEqual(f.fixtureErrors, []);
  assert.equal(f.calls.length, 4);
});

// @relation(RF-SWT-FLOOR-165, scope=line, role=Test)
test('a parent receives child evidence at a tool boundary while doing independent work', { timeout: 25000 }, async t => {
  let parentTurns = 0;
  const f = await fixture(t, async call => {
    const text = contextText(call);
    if (text.includes('Act as the child fixture')) return { text: 'Independent evidence' };
    if (++parentTurns === 1) return delegate('Concurrent');
    if (parentTurns === 2) {
      assert.doesNotMatch(text, /Independent evidence/);
      const db = new DatabaseSync(f.database, { readOnly: true });
      try { await until(() => db.prepare(`SELECT 1 FROM runs WHERE json_extract(checkpoint, '$.agents[1].status')='completed'`).get()); }
      finally { db.close(); }
      return { name: 'get_goal', args: {} };
    }
    assert.equal(text.split('Independent evidence').length, 2);
    return complete('Both done');
  }, { capacity: 2 });
  await enableAsyncDelegation(f); await f.start();
  const { requestId } = await f.submit('Exercise concurrency');
  assert.equal((await f.settled(requestId)).status, 'completed');
  assert.deepEqual(f.fixtureErrors, []);
  assert.equal(parentTurns, 3);
});

// @relation(RF-SWT-FLOOR-166, scope=line, role=Test)
for (const explicit of [true, false]) test(`four orchestrators free all four seats before any child finishes (explicit=${explicit})`, { timeout: 45000 }, async t => {
  const parents = new Set(), workers = new Set();
  const spawn = Promise.withResolvers(), finish = Promise.withResolvers();
  const f = await fixture(t, async call => {
    const text = contextText(call);
    const label = text.match(/job_[1-4]/)?.[0];
    assert(label);
    if (text.includes('Act as the child fixture')) {
      workers.add(label);
      await finish.promise;
      return { text: `Result for ${label}` };
    }
    if (!parents.has(label)) {
      parents.add(label);
      await spawn.promise;
      return delegate(label);
    }
    if (!text.includes(`Result for ${label}`)) {
      assert(f.calls.length < 20, 'parents must not spin polling a starved child');
      return { name: explicit ? 'wait_agent' : 'list_agents', args: {} };
    }
    assert.match(text, /agent_returned/);
    assert(text.includes(`Result for ${label}`));
    return complete(`Finished ${label}`);
  }, { capacity: 4 });
  t.after(() => { spawn.resolve(); finish.resolve(); });
  await enableAsyncDelegation(f); await f.start();
  const jobs = await Promise.all([1, 2, 3, 4].map(i => f.submit(`job_${i}`)));
  await until(() => parents.size === 4);
  spawn.resolve();
  await until(() => workers.size === 4);
  const db = new DatabaseSync(f.database, { readOnly: true });
  try {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM runs WHERE json_extract(checkpoint, '$.agents[0].status')='waiting'`).get().n, 4);
  } finally { db.close(); }
  finish.resolve();
  for (const job of jobs) assert.equal((await f.settled(job.requestId)).status, 'completed');
  assert.deepEqual(f.fixtureErrors, []);
});

// @relation(RF-SWT-FLOOR-165, RF-SWT-FLOOR-166, RF-SWT-FLOOR-169, RF-SWT-FLOOR-170, scope=line, role=Test)
test('a woken parent queues normally, coalesces reports at admission, and records its roster read', { timeout: 30_000 }, async t => {
  const first = Promise.withResolvers(), second = Promise.withResolvers(), rival = Promise.withResolvers();
  const f = await fixture(t, async call => {
    const text = contextText(call);
    if (text.includes('Higher priority goal')) return complete('Urgent rival done');
    if (text.includes('Earlier competing goal')) { await rival.promise; return complete('Rival done'); }
    if (text.includes('Act as the child fixture')) {
      if (text.includes('Assignment: First delegate')) { await first.promise; return complete('Report from first'); }
      await second.promise; return complete('Report from second');
    }
    if (text.includes('"name":"list_agents"')) return complete('Read the roster');
    if (text.includes('agent_returned')) {
      assert.match(text, /Report from first.*Report from second/);
      return { name: 'list_agents', args: {} };
    }
    return [delegate('First delegate'), delegate('Second delegate')];
  }, { capacity: 2 });
  t.after(() => { first.resolve(); second.resolve(); rival.resolve(); });
  const config = join(f.config, 'agents', 'parent.yaml');
  await writeFile(config, (await readFile(config, 'utf8')).replace('  - update_goal', '  - update_goal\n  - list_agents'));
  await f.start();
  const { requestId } = await f.submit('Schedule wake-ups normally.');
  await until(() => f.calls.length === 3);
  // Both seats are occupied. The earlier root queues before this parent wakes.
  const { requestId: competing } = await f.submit('Earlier competing goal');
  first.resolve();
  await until(() => f.calls.length === 4);
  assert.match(contextText(f.calls[3]), /Earlier competing goal/);
  const { requestId: urgent } = await f.submit('Higher priority goal', 'user-interactive');
  assert.equal(f.calls.length, 4, 'the urgent goal cannot preempt the running rival');
  second.resolve();
  await until(() => f.calls.length >= 5);
  assert.match(contextText(f.calls[4]), /Higher priority goal/);
  rival.resolve();
  assert.equal((await f.settled(competing)).status, 'completed');
  assert.equal((await f.settled(urgent)).status, 'completed');
  assert.equal((await f.settled(requestId)).status, 'completed');
  const { sessions } = await fetch(`${f.url}/api/pi-sessions`).then(r => r.json());
  const root = sessions.find(row => row.managed?.requestId === requestId && row.managed.agentId === 'agent-001');
  const { entries } = await fetch(`${f.url}/api/pi-sessions/${root.key}?tier=2&errors=0`).then(r => r.json());
  assert.deepEqual(entries.filter(card => card.title === 'Agent returned').map(card => card.context),
    ['First delegate · child · complete', 'Second delegate · child · complete']);
  const rosters = entries.filter(card => card.title === 'Agent roster read');
  assert.equal(rosters.length, 1);
  assert.match(rosters[0].body[0].text, /agent-001 checked agent-002, agent-003/);
  assert.deepEqual(f.fixtureErrors, []);
});

// @relation(RF-SWT-FLOOR-029, scope=line, role=Test)
test('restart after acknowledged status resumes only the final answer', { timeout: 30000 }, async t => {
  const held = Promise.withResolvers();
  const f = await fixture(t, (call, n) => {
    if (n === 1) return { name: 'update_goal', args: { status: 'complete' } };
    if (n === 2) return held.promise;
    assert.equal(n, 3);
    assert.match(contextText(call), /status was recorded/);
    return { text: 'The separate final answer.' };
  });
  t.after(() => held.resolve({ text: 'Discarded' }));
  await f.start();
  const { requestId } = await f.submit('Restart before answering');
  await until(() => f.calls.length === 2);
  await f.stop();
  await f.start();
  const finished = await f.settled(requestId);
  assert.deepEqual(f.fixtureErrors, []);
  assert.equal(finished.status, 'completed', JSON.stringify({ finished, calls: f.calls.length }));
  assert.equal(f.calls.length, 3);
});

// @relation(RF-SWT-FLOOR-168, scope=line, role=Test)
test('a killed child returns an interrupted report without killing its parent', { timeout: 30_000 }, async t => {
  const held = Promise.withResolvers();
  const f = await fixture(t, async (call, n) => {
    if (n === 1) return delegate('Child that will crash');
    if (n === 2) return held.promise;
    assert.match(contextText(call), /Worker stopped before an acknowledged goal report was saved/);
    assert.match(contextText(call), /interrupted/);
    return complete('Parent survived');
  }, { direct: true });
  t.after(() => held.resolve(complete('Unused')));
  await f.start(await f.crashEnv());
  const { requestId } = await f.submit('Contain a crashed child.');
  await until(() => f.calls.length === 2);
  const pid = Number(await readFile(join(f.workspace, '.fixture-crash-worker-pid'), 'utf8'));
  assert(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
  process.kill(pid, 'SIGKILL');
  assert.equal((await f.settled(requestId)).status, 'completed');
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.fixtureErrors, []);
});
