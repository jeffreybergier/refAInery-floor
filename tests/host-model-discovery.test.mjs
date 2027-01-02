// Host discovery tests (source/backend/host-models.ts discoverHostPi/hostPolicy)
// against a scripted fake `pi` executable selected via REFAINERY_PI_BIN. Covers
// rejection of malformed host.json policies before Pi is ever run, the host Pi
// version being recorded rather than gated, the offline / non-persisted
// discovery RPC, default-model and capacity resolution, and the frozen
// per-binding model metadata: model identity, context window, reasoning flag,
// supported inputs and a valid output limit are retained while credentials and
// transport configuration are absent by construction (the fake advertises
// them; nothing copies them).
import test from 'node:test';
import { createServer } from 'node:http';
import { webConfig } from './helpers/web-config.mjs';
import { ProviderScheduler } from '../source/backend/scheduler.ts';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverHostPi } from '../source/backend/host-models.ts';

// A fake Pi advertised with credential/transport fields. The frozen bindings
// must carry only model metadata, so any copy of these strings would show up.
const SECRET_URL = 'https://llm.example.invalid/v1';
const SECRET_KEY = 'sk-fake-credential-must-never-be-copied';

/** Standalone fake Pi (not the PiRpc harness in tests/fake-pi.mjs, which is
 * pinned to `--mode rpc` argv and cannot answer `--version`). The script
 * records its rpc-mode argv + env marker as JSON at <executable>.argv.json. */
async function fakePi(t, { version = '1.7.3', models, selected, levels, thinkingLevel }) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-discovery-pi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'pi.mjs');
  const script = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const argv = process.argv.slice(2);
if (argv.includes('--version') && !argv.includes('rpc')) { console.log(${JSON.stringify(version)}); process.exit(0); }
if (argv[0] !== '--mode' || argv[1] !== 'rpc') { console.error('fake pi: expected --mode rpc, got ' + JSON.stringify(argv)); process.exit(1); }
writeFileSync(new URL('./argv.json', import.meta.url), JSON.stringify({ argv }));
const models = ${JSON.stringify(models)};
const selected = ${JSON.stringify(selected)};
const levels = ${JSON.stringify(levels ?? null)};
const thinkingLevel = ${JSON.stringify(thinkingLevel ?? null)};
// The probe session tracks the selected model so levels follow set_model.
let current = selected;
process.stdin.on('end', () => process.exit(0));
createInterface({ input: process.stdin }).on('line', line => {
  const record = JSON.parse(line);
  let data;
  if (record.type === 'get_available_models') data = { models };
  else if (record.type === 'set_model') {
    current = models.find(m => m.provider === record.provider && m.id === record.modelId) ?? current;
    data = current;
  } else if (record.type === 'get_state') {
    data = { model: current, ...(thinkingLevel === null ? {} : { thinkingLevel }) };
  } else if (record.type === 'get_available_thinking_levels') {
    data = levels === null ? undefined : { levels: levels[\`\${current.provider}/\${current.id}\`] ?? ['off'] };
  }
  process.stdout.write(JSON.stringify({ type: 'response', id: record.id, success: true, data }) + '\\n');
});
`;
  await writeFile(executable, script, { mode: 0o755 });
  await chmod(executable, 0o755);
  return { dir, executable };
}

/** Point REFAINERY_PI_BIN at the fake for the duration of one test. */
function useFakePi(t, executable) {
  const previous = process.env.REFAINERY_PI_BIN;
  process.env.REFAINERY_PI_BIN = executable;
  t.after(() => {
    if (previous === undefined) delete process.env.REFAINERY_PI_BIN;
    else process.env.REFAINERY_PI_BIN = previous;
  });
}

async function configDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-discovery-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const model = (provider, id, extra = {}) =>
  ({ provider, id, contextWindow: 65536, maxTokens: 2048, reasoning: false, input: ['text'],
    baseUrl: SECRET_URL, apiKey: SECRET_KEY, ...extra });

// @relation(RF-SWT-FLOOR-183, scope=range_start, role=Test)
test('Gufo discovery is demand-driven, isolated by root and retryable without restart', async t => {
  const config = await configDir(t);
  await webConfig(config);
  const { executable } = await fakePi(t, { models: [...['alias', 'voice', 'a', 'b'].map(id => model('gufo', id)), model('other', 'local')],
    levels: { 'gufo/a': ['off', 'high'], 'gufo/b': ['off'] } });
  useFakePi(t, executable);
  const previous = process.env;
  process.env = { ...previous, PI_CODING_AGENT_DIR: config, REFAINERY_CONFIG_DIR: config, REFAINERY_STATE_DIR: await configDir(t) };
  t.after(() => { process.env = previous; });
  let props = { model: 'a', total_slots: 2 };
  let calls = 0, offline = true;
  const server = createServer((req, res) => {
    calls++;
    if (offline) res.statusCode = 503;
    if (req.url !== '/props' || req.headers.authorization !== `Bearer ${SECRET_KEY}`) res.statusCode = 403;
    res.end(JSON.stringify(props));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  await writeFile(join(config, 'models.json'), JSON.stringify({ providers: { gufo: { baseUrl, apiKey: SECRET_KEY } } }));
  const policy = async (defaultModel, gufo) => writeFile(join(config, 'host.json'), JSON.stringify({ schemaVersion: 1, defaultModel, capacity: { gufo } }));
  await policy({ provider: 'gufo' }, 'auto');
  const file = join(config, 'agents/reader.yaml');
  await writeFile(file, await readFile(file, 'utf8') + '\nmodel: {provider: gufo}\n');
  const alternate = join(config, 'agents/alternate.yaml');
  await writeFile(alternate, await readFile(alternate, 'utf8') + '\nmodel: {provider: other, model: local}\n');
  const { RequestDispatcher } = await import('../source/backend/web-dispatch.ts');
  // This fake Pi answers model discovery only; worker startup is tested in host-pi.mjs.
  const dispatcher = new RequestDispatcher(async () => {});
  await dispatcher.start();
  t.after(() => dispatcher.stop());
  assert.equal(calls, 0);
  assert.ok(dispatcher.enabled() && dispatcher.catalog().agents.some(a => a.id === 'alternate'));
  await assert.rejects(dispatcher.submit('offline'), { status: 503 });
  assert.equal(dispatcher.activeRequests().length, 0);
  const before = calls;
  const scheduler = dispatcher.runtime.scheduler;
  scheduler.resize('other', 1);
  const held = scheduler.session({ requestId: 'test', agentId: 'seat', provider: 'other', priority: 'background' });
  await held.acquire(new AbortController().signal);
  const independent = await dispatcher.submit('independent', 'alternate');
  assert.equal(independent.status, 'queued');
  assert.equal(calls, before);
  await dispatcher.cancel(independent.requestId);
  held.close();
  const saved = dispatcher.runtime.db.submit({ prompt: 'pending', rootAgent: 'orchestrator', source: 'web' });
  dispatcher.resumeQueue();
  for (let i = 0; i < 100 && calls === before; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(calls > before);
  assert.equal(dispatcher.requestStatus(saved.request.id).status, 'queued');
  await dispatcher.stop();
  const resumed = new RequestDispatcher(async () => {});
  await resumed.start();
  t.after(() => resumed.stop());
  assert.equal(resumed.requestStatus(saved.request.id).status, 'queued');
  const { AgentWorkflow } = await import('../source/backend/agent-workflow.ts');
  const { db, scheduler: pools } = resumed.runtime;
  const running = db.submit({ prompt: 'recover me', rootAgent: 'orchestrator', source: 'web' });
  db.claim(running.request.id);
  const frozen = structuredClone(resumed.agents());
  frozen.agents.find(a => a.id === 'orchestrator').model = { provider: 'gufo', model: 'b' };
  const { runId } = new AgentWorkflow(db, running.request, frozen, config).state;
  pools.resize('gufo', 1);
  const blocker = pools.session({ requestId: 'held', agentId: 'seat', provider: 'gufo', priority: 'background' });
  await blocker.acquire();
  const attempts = calls;
  resumed.resumeQueue();
  for (let i = 0; i < 100 && calls < attempts + 2; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(calls >= attempts + 2);
  await assert.rejects(resumed.submit('offline'), { status: 503 });
  assert.equal(db.get(running.request.id).status, 'running');
  props.total_slots = 1;
  offline = false;
  const retry = await resumed.submit('offline');
  assert.equal(retry.status, 'queued');
  for (let i = 0; i < 250 && pools.snapshot()[0].waiting !== 3; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(pools.snapshot()[0].waiting, 3, 'saved and new requests reach admission without a restart');
  assert.equal(db.get(running.request.id).runId, runId);
  assert.equal(db.workflow(runId).recovery.configuration.agents.find(a => a.id === 'orchestrator').model.model, 'b');
  for (const id of [saved.request.id, running.request.id, retry.requestId]) await resumed.cancel(id);
  blocker.close();
  props.total_slots = 2;
  await resumed.loadThinkingCatalog();
  const original = resumed.agents();
  assert.equal(original.agents.find(a => a.id === 'reader').model.model, 'a');
  assert.equal(resumed.pi().capacity.gufo, 2);
  props = { model: 'b', total_slots: 4 };
  await assert.rejects(resumed.submit('test', 'orchestrator', { thinkingLevels: { orchestrator: 'high' } }), /not available on gufo\/b/);
  assert.equal(resumed.pi().capacity.gufo, 4);
  assert.equal(original.agents.find(a => a.id === 'reader').model.model, 'a');
  props.model = 'missing';
  await assert.rejects(resumed.submit('test'), { status: 503 });
  props.model = 'b';
  props.total_slots = 0;
  await assert.rejects(resumed.submit('test'), { status: 503 });
  assert.equal(resumed.activeRequests().length, 0);
  await policy({ provider: 'gufo' }, 1);
  assert.equal((await discoverHostPi(config)).capacity.gufo, 1);
  props = { model: 'missing', total_slots: 3 };
  await policy({ provider: 'gufo', model: 'a' }, 'auto');
  const pinned = await discoverHostPi(config);
  assert.equal(pinned.defaultModel.model, 'a');
  assert.equal(pinned.capacity.gufo, 3);
});
// @relation(RF-SWT-FLOOR-183, scope=range_end)

test('provider-only selections require one eligible model outside Gufo', async t => {
  const config = await configDir(t);
  const { executable } = await fakePi(t, { models: [model('one', 'a'), model('two', 'a'), model('two', 'b')] });
  useFakePi(t, executable);
  await writeFile(join(config, 'host.json'), JSON.stringify({ schemaVersion: 1, defaultModel: { provider: 'one' } }));
  const pi = await discoverHostPi(config);
  assert.equal(pi.defaultModel.model, 'a');
  for (const provider of ['none', 'two']) assert.throws(() => pi.resolve([{ model: { provider } }]), /exactly one/);
});

test('pool resize admits waiters on growth and never preempts on shrink', async () => {
  const scheduler = new ProviderScheduler({ gufo: 1 });
  scheduler.resize('new-provider', 2);
  assert.equal(scheduler.snapshot().find(p => p.provider === 'new-provider').allowedSimultaneousSessions, 2);
  const [a, b, c] = ['a', 'b', 'c'].map(agentId => scheduler.session({ agentId, provider: 'gufo', priority: 'background' }));
  await a.acquire();
  const waiting = b.acquire();
  scheduler.resize('gufo', 2);
  await waiting;
  scheduler.resize('gufo', 1);
  const last = c.acquire();
  a.close();
  assert.ok(b.held && !c.held);
  b.close();
  await last;
  c.close();
});

// @relation(RF-SWT-FLOOR-054, scope=line, role=Test)
test('malformed host.json policies are rejected as invalid before Pi is run', async t => {
  // A binary that fails every invocation: reaching the exec path would surface
  // 'Could not run host Pi' instead of the policy error under test.
  const dir = await mkdtemp(join(tmpdir(), 'refainery-discovery-dead-pi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'pi.mjs');
  await writeFile(executable, '#!/usr/bin/env node\nprocess.exit(9);\n', { mode: 0o755 });
  await chmod(executable, 0o755);
  useFakePi(t, executable);
  const malformed = [
    '{}', '[]', '"x"', 'not json {', '{"schemaVersion":2}', '{"schemaVersion":1,"bogus":1}',
    '{"schemaVersion":1,"defaultModel":{"provider":"fixture","model":""}}',
    '{"schemaVersion":1,"capacity":{"fixture":"auto"}}',
    '{"schemaVersion":1,"capacity":{"!bad":1}}',
    '{"schemaVersion":1,"capacity":{"fixture":-1}}',
    '{"schemaVersion":1,"defaultWorkingDirectory":null}',
    '{"schemaVersion":1,"defaultWorkingDirectory":"Developer"}',
    '{"schemaVersion":1,"defaultWorkingDirectory":"$HOMELESS/Developer"}',
  ];
  for (const [index, text] of malformed.entries()) {
    const config = await configDir(t);
    await writeFile(join(config, 'host.json'), text);
    await assert.rejects(discoverHostPi(config), /Invalid host\.json/, `policy #${index}: ${text}`);
  }
});

// @relation(RF-SWT-FLOOR-044, scope=line, role=Test)
test('the configured working directory must exist and is canonicalized', async t => {
  const config = await configDir(t);
  const alias = join(config, 'alias');
  const path = join(config, 'host.json');
  const configure = defaultWorkingDirectory => writeFile(path, JSON.stringify({ schemaVersion: 1, defaultWorkingDirectory }));
  await configure(alias);
  await assert.rejects(discoverHostPi(config), /defaultWorkingDirectory must point to an existing directory/);
  await configure(path);
  await assert.rejects(discoverHostPi(config), /defaultWorkingDirectory must point to an existing directory/);
  await symlink(config, alias);
  await configure(alias);
  const { executable } = await fakePi(t, { models: [model('fixture', 'm')], selected: model('fixture', 'm') });
  useFakePi(t, executable);
  assert.equal((await discoverHostPi(config)).defaultWorkingDirectory, await realpath(config));
});

// @relation(RF-SWT-FLOOR-054, scope=line, role=Test)
test('any Pi version is accepted and only reported, never gated', async t => {
  const config = await configDir(t);
  // A version far outside the historically validated range still discovers.
  const { dir, executable } = await fakePi(t, { version: '2.0.0', models: [model('fixture', 'm')],
    selected: model('fixture', 'm') });
  useFakePi(t, executable);
  const pi = await discoverHostPi(config);
  assert.equal(pi.version, '2.0.0');
  assert.deepEqual(pi.defaultModel, { provider: 'fixture', model: 'm' });
  // Discovery really ran: the fake recorded its rpc argv.
  const argvRecord = JSON.parse(await readFile(join(dir, 'argv.json'), 'utf8'));
  assert.ok(argvRecord.argv.includes('--offline'));
});

// @relation(RF-SWT-FLOOR-093, scope=range_start, role=Test)
test('an absent or unusable host Pi is a startup error, never a silent default', async t => {
  const previous = process.env.REFAINERY_PI_BIN;
  const missing = join(await mkdtemp(join(tmpdir(), 'refainery-discovery-missing-')), 'absent-pi');
  process.env.REFAINERY_PI_BIN = missing;
  t.after(() => { if (previous === undefined) delete process.env.REFAINERY_PI_BIN; else process.env.REFAINERY_PI_BIN = previous; });
  const config = await configDir(t);
  await assert.rejects(discoverHostPi(config), /Could not run host Pi; check REFAINERY_PI_BIN and PATH/);
  // Nothing was recorded about a Pi that never answered, and no policy was invented.
  assert.equal(await readFile(join(config, 'host.json'), 'utf8').catch(() => null), null);
});

test('a host with neither a configured nor a selected model cannot be discovered', async t => {
  const config = await configDir(t);
  // Pi answers, and it answers with a model list, but it has no selected model.
  const { executable } = await fakePi(t, { models: [model('fixture', 'm')], selected: null });
  useFakePi(t, executable);
  await assert.rejects(discoverHostPi(config), /No default model is configured in host Pi/);

  // An explicit policy default satisfies the same check with no selected model.
  await writeFile(join(config, 'host.json'), JSON.stringify({
    schemaVersion: 1, defaultModel: { provider: 'fixture', model: 'm' },
  }));
  assert.deepEqual((await discoverHostPi(config)).defaultModel, { provider: 'fixture', model: 'm' });
});
// @relation(RF-SWT-FLOOR-093, scope=range_end)

// @relation(RF-SWT-FLOOR-054, scope=line, role=Test)
test('absent policy defaults to one seat per provider, the selected model, and offline non-persisted discovery', async t => {
  const models = [
    model('fixture', 'm'),
    model('other', 'n', { contextWindow: 1000, maxTokens: 0, reasoning: true, input: ['text', 'image'] }),
  ];
  const selected = model('fixture', 'm');
  const config = await configDir(t); // deliberately no host.json
  const { dir, executable } = await fakePi(t, { version: '1.7.3', models, selected });
  useFakePi(t, executable);
  const pi = await discoverHostPi(config);
  assert.equal(pi.version, '1.7.3');
  assert.equal(pi.defaultWorkingDirectory, await realpath(process.env.HOME || homedir()));
  // No configured defaultModel: discovery falls back to Pi's selected model.
  assert.deepEqual(pi.defaultModel, { provider: 'fixture', model: 'm' });
  // Each discovered provider defaults to one seat.
  assert.deepEqual(pi.capacity, { fixture: 1, other: 1 });
  const argvRecord = JSON.parse(await readFile(join(dir, 'argv.json'), 'utf8'));
  // Models are queried offline with no persisted discovery session (fixed argv).
  assert.ok(argvRecord.argv.includes('--offline'), 'discovery must run offline');
  assert.ok(argvRecord.argv.includes('--no-session'), 'discovery must not persist a session');
  // Discovery spawns no workflow-worker extension (that flag belongs to
  // HostAdapter worker launches, not discovery).
  assert.ok(!argvRecord.argv.includes('-e'), 'discovery must not inject the worker extension');
  const agent = { schemaVersion: 3, id: 'worker', name: 'Worker', instructions: 'x', availableTools: [] };
  const seer = { ...agent, id: 'seer', model: { provider: 'other', model: 'n' } };
  const { agents, models: frozen } = pi.resolve([agent, seer]);
  // An agent without a model binding takes the default; an explicit binding is
  // kept. Identity and metadata are retained per binding; the zero maxTokens
  // model yields no maxOutputTokens key; and the exact key set proves no
  // baseUrl/apiKey/transport fields were copied.
  assert.deepEqual(agents.map(a => a.model), [
    { provider: 'fixture', model: 'm' }, { provider: 'other', model: 'n' },
  ]);
  assert.deepEqual(frozen, [
    { id: 'default', provider: 'fixture', modelId: 'm', contextWindow: 65536, reasoning: false,
      input: ['text'], maxOutputTokens: 2048 },
    { id: 'model-2', provider: 'other', modelId: 'n', contextWindow: 1000, reasoning: true,
      input: ['text', 'image'] },
  ]);
  for (const binding of frozen) {
    const serialized = JSON.stringify(binding);
    assert.ok(!serialized.includes(SECRET_URL) && !serialized.includes(SECRET_KEY), 'no credentials or transport config');
  }
});

// @relation(RF-SWT-FLOOR-054, scope=line, role=Test)
test('host.json defaultModel and provider capacity overrides win over Pi defaults', async t => {
  const models = [
    model('fixture', 'm'),
    model('other', 'n', { contextWindow: 1000, maxTokens: 0, reasoning: true, input: ['text', 'image'] }),
  ];
  const config = await configDir(t);
  await writeFile(join(config, 'host.json'), JSON.stringify({
    schemaVersion: 1, defaultModel: { provider: 'other', model: 'n' }, capacity: { fixture: 3 },
  }));
  const { executable } = await fakePi(t, { version: '1.7.3', models, selected: model('fixture', 'm') });
  useFakePi(t, executable);
  const pi = await discoverHostPi(config);
  // The configured default model wins over Pi's selected model.
  assert.deepEqual(pi.defaultModel, { provider: 'other', model: 'n' });
  // Overrides apply; providers without an override still default to one seat.
  assert.deepEqual(pi.capacity, { fixture: 3, other: 1 });
  const { models: frozen } = pi.resolve([]);
  assert.deepEqual(frozen, [{ id: 'default', provider: 'other', modelId: 'n', contextWindow: 1000,
    reasoning: true, input: ['text', 'image'] }]);
});

// @relation(RF-SWT-FLOOR-054, scope=line, role=Test)
test('bindings need a text-capable model with a positive context window; everything else is rejected', async t => {
  const models = [
    model('fixture', 'm'),
    model('vision', 'v', { input: ['image'] }),
    model('empty', 'w', { contextWindow: 0 }),
  ];
  const config = await configDir(t);
  const { executable } = await fakePi(t, { version: '1.7.3', models, selected: model('fixture', 'm') });
  useFakePi(t, executable);
  const pi = await discoverHostPi(config);
  const agent = modelBinding => ({ schemaVersion: 3, id: 'worker', name: 'Worker',
    instructions: 'x', availableTools: [], model: modelBinding });
  // Unknown model, image-only model and zero-window models are all refused.
  assert.throws(() => pi.resolve([agent({ provider: 'ghost', model: 'x' })]),
    /Model ghost\/x is not available in host Pi/);
  assert.throws(() => pi.resolve([agent({ provider: 'vision', model: 'v' })]),
    /Model vision\/v is not available in host Pi/);
  assert.throws(() => pi.resolve([agent({ provider: 'empty', model: 'w' })]),
    /Model empty\/w is not available in host Pi/);
  // A text-capable binding with a positive window still resolves alongside.
  const { models: frozen } = pi.resolve([agent({ provider: 'fixture', model: 'm' })]);
  assert.deepEqual(frozen.map(m => m.id), ['default']);
});

// @relation(RF-SWT-FLOOR-156, scope=range_start, role=Test)
test('thinking levels are probed per bound model, frozen into the model, and validated against agent config', async t => {
  const config = await configDir(t);
  await writeFile(join(config, 'host.json'), JSON.stringify({ schemaVersion: 1,
    defaultModel: { provider: 'fixture', model: 'm' } }));
  const { executable } = await fakePi(t, { models: [model('fixture', 'm'), model('other', 'n')],
    selected: model('fixture', 'm'),
    levels: { 'fixture/m': ['off', 'low', 'medium', 'high'], 'other/n': ['off'] },
    thinkingLevel: 'medium' });
  useFakePi(t, executable);
  const pi = await discoverHostPi(config);
  const agent = (extra = {}) => ({ schemaVersion: 3, id: 'worker', name: 'Worker',
    instructions: 'x', availableTools: [], ...extra });
  // Only the referenced bindings are probed; the default model is always included.
  await pi.probeThinkingLevels([agent(), agent({ model: { provider: 'other', model: 'n' } })]);
  const { models: frozen } = pi.resolve([agent()]);
  assert.deepEqual(frozen[0].thinkingLevels, ['off', 'low', 'medium', 'high']);
  assert.equal(frozen[0].defaultThinkingLevel, 'medium');
  // A configured level the model does not offer is a startup-visible config error.
  assert.throws(() => pi.resolve([agent({ thinkingLevel: 'xhigh' })]),
    /Agent worker thinking level xhigh is not available in host Pi/);
  // A level the model offers resolves normally.
  assert.deepEqual(pi.resolve([agent({ thinkingLevel: 'high' })]).agents[0].thinkingLevel, 'high');
  // Without a probe the model carries no level list and nothing is validated.
  const fresh = await discoverHostPi(config);
  const unpinned = fresh.resolve.bind(fresh);
  assert.doesNotThrow(() => unpinned([agent({ thinkingLevel: 'xhigh' })]));
  assert.equal(unpinned([agent()]).models[0].thinkingLevels, undefined);
});
// @relation(RF-SWT-FLOOR-156, scope=range_end)
