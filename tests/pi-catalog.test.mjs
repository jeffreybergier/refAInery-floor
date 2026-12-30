import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PiCatalogCache, readPiCatalog, shapePiCatalog } from '../source/backend/pi-catalog.ts';
import { listenForWorker } from '../source/backend/pi-worker-protocol.ts';
import catalogProbe from '../source/extensions/pi-catalog-probe.ts';

const tool = (name, extra = {}) => ({
  name, description: `Use ${name}.`, parameters: { type: 'object', properties: { path: { type: 'string' } } },
  promptGuidelines: ['Be careful.'], sourceInfo: { path: `/secret/${name}`, source: 'Builtin', scope: 'User', origin: 'Top-Level' },
  ...extra,
});

// @relation(RF-SWT-FLOOR-089, scope=range_start, role=Test)
test('the catalog probe report is shaped, labelled and never leaks Pi resource paths', () => {
  const catalog = shapePiCatalog({
    tools: [tool('bash'), tool('get_goal'), tool('read', { description: 'x'.repeat(9000) }),
      tool('read'), tool('huge', { parameters: { type: 'object', properties: { a: { type: 'string', default: 'y'.repeat(20_000) } } } })],
    commands: [
      { name: 'skill:pim', description: 'Mail  and   contacts', source: 'skill',
        sourceInfo: { path: '/secret/skills/pim/SKILL.md', source: 'auto', scope: 'user', origin: 'top-level' } },
      { name: 'fix-tests', description: 'Not a skill', source: 'prompt', sourceInfo: {} },
      { name: 'skill:../../etc/passwd', source: 'skill', sourceInfo: {} },
      { name: 'skill:pim', source: 'skill', sourceInfo: {} },
    ],
  }, '1.7.0');

  // Workflow tools sort first so the coordinator's own lifecycle tools stay on top.
  assert.deepEqual(catalog.tools.map(entry => entry.name), ['get_goal', 'bash', 'huge', 'read']);
  assert.equal(catalog.tools[0].workflow, true);
  assert.equal(catalog.tools[0].source, 'builtin');
  assert.equal(catalog.tools[1].origin, 'top-level');
  assert.deepEqual(catalog.tools[1].guidelines, ['Be careful.']);
  assert.equal(catalog.tools.find(entry => entry.name === 'read').description.length, 4096);
  // Oversized schemas are dropped rather than truncated into nonsense.
  assert.equal(catalog.tools.find(entry => entry.name === 'huge').parameters, null);
  assert.deepEqual(catalog.skills, [{ name: 'pim', description: 'Mail and contacts', invocation: '/skill:pim',
    source: 'auto', scope: 'user', origin: 'top-level' }]);
  assert.equal(JSON.stringify(catalog).includes('/secret'), false);
  assert.equal(catalog.piVersion, '1.7.0');
});

test('a malformed or empty Pi report yields an empty catalog instead of a crash', () => {
  for (const raw of [{}, { tools: null, commands: 'no' }, { tools: [{}, { name: 7 }], commands: [null, { source: 'skill' }] }]) {
    const catalog = shapePiCatalog(raw, '1.7.0');
    assert.deepEqual(catalog.tools, []);
    assert.deepEqual(catalog.skills, []);
  }
});

test('entry counts are bounded and only well-formed skill names survive', () => {
  const many = Array.from({ length: 140 }, (_, index) => tool(`tool-${index}`));
  const overflow = shapePiCatalog({ tools: many, commands: [] }, '1.7.0');
  assert.equal(overflow.tools.length, 128, 'a report can never grow the catalog past 128 entries');
  const skillOverflow = shapePiCatalog({ tools: [], commands: Array.from({ length: 140 }, (_, index) => ({
    name: `skill:skill-${index}`, source: 'skill',
  })) }, '1.7.0');
  assert.equal(skillOverflow.skills.length, 128, 'skills share the same 128-entry bound');

  const skills = shapePiCatalog({ commands: [
    { name: 'skill:good_name-1', source: 'skill' },
    { name: 'plain-skill', source: 'skill' },
    { name: 'skill:-leading-hyphen', source: 'skill' },
    { name: 'skill:has space', source: 'skill' },
    { name: 'skill:../../etc/passwd', source: 'skill' },
    { name: 'skill:', source: 'skill' },
    { name: 'y'.repeat(70), source: 'skill' },
  ] }, '1.7.0');
  // A skill:/plain prefix is removed before the name is validated, so only a
  // well-formed identifier of at most 64 characters survives.
  assert.deepEqual(skills.skills.map(entry => entry.name), ['good_name-1', 'plain-skill']);
  assert.deepEqual(skills.skills[0].invocation, '/skill:good_name-1');
});

test('guideline lists keep at most eight usable entries in report order', () => {
  const shaped = shapePiCatalog({ tools: [tool('bash', {
    promptGuidelines: ['  ', ...Array.from({ length: 12 }, (_, index) => `Rule ${index}`), ''],
  })], commands: [] }, '1.7.0');
  assert.deepEqual(shaped.tools[0].guidelines, Array.from({ length: 8 }, (_, index) => `Rule ${index}`));
  assert.deepEqual(shapePiCatalog({ tools: [tool('bash', { promptGuidelines: 'no' })], commands: [] }, '1.7.0')
    .tools[0].guidelines, [], 'a non-array guideline list yields none');
});
// @relation(RF-SWT-FLOOR-089, scope=range_end)

// @relation(RF-SWT-FLOOR-090, scope=range_start, role=Test)
test('a live probe runs Pi read-only, reports once, and cleans up its temporary exchange', async t => {
  const reported = {
    tools: [tool('get_goal'), tool('read'), tool('read'), { name: '  ', description: 'nameless' },
      { description: 'unnamed', sourceInfo: { source: 'auto' } }],
    commands: [
      { name: 'skill:pim', description: 'Mail', source: 'skill', sourceInfo: { source: 'auto', scope: 'user' } },
      { name: 'deploy', description: 'A prompt template, not a skill', source: 'prompt' },
    ],
  };
  const pi = await fakeProbePi(t, { report: reported });
  const log = join(pi.dir, 'exchange.json');
  const cwd = await mkdtemp(join(tmpdir(), 'refainery-probe-cwd-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const catalog = await readPiCatalog({ executable: pi.executable,
    env: { PATH: process.env.PATH, FAKE_PI_EXCHANGE: log }, version: '1.7.5' },
    cwd, { allowedAgents: ['worker', 'orchestrator'], descriptions: { get_goal: 'Read the assigned goal.' } });

  // The report is handed over shaped, with the probing Pi version recorded.
  assert.equal(catalog.piVersion, '1.7.5');
  assert.ok(Number.isFinite(catalog.probedAt));
  assert.deepEqual(catalog.tools.map(entry => entry.name), ['get_goal', 'read']);
  assert.deepEqual(catalog.skills.map(entry => entry.name), ['pim']);

  // What the child actually saw: the discovery flags, the probe extension, and a private options file.
  const exchange = JSON.parse(await readFile(log, 'utf8'));
  assert.equal(exchange.argv[0], '--mode');
  assert.equal(exchange.argv[1], 'rpc');
  for (const flag of ['--no-approve', '--no-mcp', '--no-prompt-templates', '--no-themes', '--offline',
    '--no-session', '--no-context-files']) assert.ok(exchange.argv.includes(flag), flag);
  assert.ok(exchange.argv[exchange.argv.indexOf('-e') + 1].endsWith('pi-catalog-probe.ts'));
  assert.equal(exchange.argv.filter(flag => flag === '-e').length, 1, 'exactly one extension is injected');
  assert.deepEqual(exchange.options.allowedAgents, ['worker', 'orchestrator']);
  assert.deepEqual(exchange.options.descriptions, { get_goal: 'Read the assigned goal.' });
  assert.equal(exchange.probeFileMode, 0o600, 'only this user may read the probe options');

  // The temporary directory holding the socket and options file is gone once the probe returns.
  const exchangeDirectory = exchange.options.socket.slice(0, exchange.options.socket.lastIndexOf('/'));
  assert.ok(exchangeDirectory.startsWith(join(tmpdir(), 'refainery-probe-')), exchangeDirectory);
  await assert.rejects(readdir(exchangeDirectory), { code: 'ENOENT' }, 'the probe exchange is not left behind');
});

test('a probe that dies, reports nothing, or is never started is an error, never a catalog', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'refainery-probe-cwd-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const environment = { PATH: process.env.PATH };
  const empty = await fakeProbePi(t, { report: { tools: [], commands: [] } });
  // An empty tool list is refused even though the probe answered.
  await assert.rejects(readPiCatalog({ executable: empty.executable, env: environment, version: '1.7.5' }, cwd,
    { allowedAgents: [], descriptions: {} }), /Host Pi reported no tools to the catalog probe/);

  const dead = await fakeProbePi(t, { report: { tools: [] }, exitEarly: true });
  await assert.rejects(readPiCatalog({ executable: dead.executable, env: environment, version: '1.7.5' }, cwd,
    { allowedAgents: [], descriptions: {} }), /Host Pi exited/);

  const missing = join(cwd, 'there-is-no-such-pi');
  await assert.rejects(readPiCatalog({ executable: missing, env: environment, version: '1.7.5' }, cwd,
    { allowedAgents: [], descriptions: {} }), /Could not start host Pi/);
});
// @relation(RF-SWT-FLOOR-090, scope=range_end)

// @relation(RF-SWT-FLOOR-090, scope=range_start, role=Test)
test('the probe extension reports the loaded loadout once and executes no workflow tool', async t => {
  const options = { allowedAgents: ['worker', 'orchestrator'], descriptions: { get_goal: 'Read the assigned goal.' } };
  const { socket, server, frames, respond } = await probeReceiver(t);
  const extension = await probeExtensionFixture(t, { ...options, socket });
  assert.deepEqual(extension.registered.map(({ name }) => name),
    ['get_goal', 'list_agents', 'wait_agent', 'update_goal', 'spawn_agent']);
  assert.equal(extension.registered[0].description, 'Read the assigned goal.');
  const spawnTool = extension.registered.find(({ name }) => name === 'spawn_agent');
  assert.deepEqual(spawnTool.parameters.properties.agent_type.anyOf.map(({ const: value }) => value),
    ['worker', 'orchestrator'], 'the reported spawn_agent schema is widened by the allowed agents');
  // The roster tool is argument-free, so a lifecycle prompt can inject it.
  assert.deepEqual(Object.keys(extension.registered.find(({ name }) => name === 'list_agents').parameters.properties), []);

  await extension.fireSessionStart();
  assert.deepEqual(await respond, { ok: true, value: null });
  assert.equal(frames.length, 1, 'one session start reports exactly one catalog frame');
  const [report] = frames;
  assert.equal(report.type, 'catalog');
  assert.deepEqual(Object.keys(report.tools[0]).sort(),
    ['description', 'name', 'parameters', 'promptGuidelines', 'sourceInfo']);
  assert.deepEqual(Object.keys(report.commands[0]).sort(),
    ['description', 'name', 'source', 'sourceInfo']);
  assert.deepEqual(report.commands.map(({ name }) => name), ['skill:pim'], 'only skill commands are reported');

  // The report the extension produces is exactly what the shaper turns into a browser-safe catalog.
  const catalog = shapePiCatalog(report, '1.7.5');
  assert.deepEqual(catalog.tools.map(entry => entry.name), ['get_goal', 'bash']);
  assert.deepEqual(catalog.skills.map(entry => entry.name), ['pim']);
  assert.equal(JSON.stringify(catalog).includes('/secret'), false);

  // A workflow tool in the probe has no host, so calling it fails rather than reaching a model.
  for (const tool of extension.registered) {
    await assert.rejects(() => tool.execute('call-1', {}), /catalog probe executes no workflow tool/, tool.name);
  }
});

test('the probe extension stays inert for an ordinary interactive Pi run', async t => {
  const extension = await probeExtensionFixture(t, undefined);
  assert.deepEqual(extension.registered, [], 'no workflow tool is registered without a probe file');
  assert.deepEqual(extension.hooks, [], 'no session hook is installed without a probe file');
});
// @relation(RF-SWT-FLOOR-090, scope=range_end)

// @relation(RF-SWT-FLOOR-091, scope=line, role=Test)
test('the catalog cache probes once per window, shares one probe, and keeps the last good report', async () => {
  let opens = 0, sequence = 0;
  const report = tools => ({ piVersion: '1.7.0', probedAt: Date.now(), tools: [{ name: tools, description: '', parameters: null,
    guidelines: [], source: 'builtin', scope: 'temporary', origin: 'top-level', workflow: false }], skills: [] });
  const cache = new PiCatalogCache(async () => {
    opens += 1;
    await new Promise(resolve => setTimeout(resolve, 5));
    if (sequence === 1) throw new Error('Pi is busy');
    return report(`tool-${sequence}`);
  }, 60_000);

  sequence = 0;
  assert.equal((await cache.read()).tools[0].name, 'tool-0');
  assert.equal((await cache.read()).tools[0].name, 'tool-0');
  assert.equal(opens, 1, 'the fresh catalog is reused without another probe');

  sequence = 1;
  await cache.read(true); // Even an obsolete caller cannot force a probe.
  assert.equal(opens, 1);
  cache.value.probedAt -= 60_000;
  assert.equal((await cache.read()).tools[0].name, 'tool-0', 'a failed probe serves the last good catalog');
  assert.equal(opens, 2);

  sequence = 2;
  const [first, second] = await Promise.all([cache.read(), cache.read()]);
  assert.equal(first.tools[0].name, 'tool-2');
  assert.equal(second.tools[0].name, 'tool-2');
  assert.equal(opens, 3, 'concurrent readers share one probe');

  sequence = 3;
  assert.equal((await cache.read()).tools[0].name, 'tool-2');
  assert.equal(opens, 3, 'the probe that replaced a failed one is cached');
});

// ── Fixtures ─────────────────────────────────────────────────────
/** A Pi-shaped child that answers `get_state` and hands one catalog frame to the probe socket. */
async function fakeProbePi(t, { report, exitEarly = false }) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-catalog-pi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'pi.mjs');
    const script = `#!/usr/bin/env node
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { connect } from 'node:net';
const argv = process.argv.slice(2);
const path = process.env.REFAINERY_PROBE_FILE;
const options = JSON.parse(readFileSync(path, 'utf8'));
if (process.env.FAKE_PI_EXCHANGE) {
  writeFileSync(process.env.FAKE_PI_EXCHANGE, JSON.stringify(
    { argv, options, probeFileMode: statSync(path).mode & 0o777 }));
}
const socket = connect(options.socket);
socket.once('error', () => {});
socket.once('connect', () => socket.write(JSON.stringify({ type: 'catalog', ...REPORT }) + '\\n'));
socket.once('data', () => socket.end());
EXIT_EARLY
process.stdin.on('end', () => process.exit(0));
createInterface({ input: process.stdin }).on('line', line => {
  const record = JSON.parse(line);
  process.stdout.write(JSON.stringify({ type: 'response', id: record.id, success: true, data: {} }) + '\\n');
});
`.replace('REPORT', JSON.stringify(report)).replace('EXIT_EARLY', exitEarly ? 'process.exit(7);' : '');
  await writeFile(executable, script, { mode: 0o755 });
  await chmod(executable, 0o755);
  return { dir, executable };
}

/** A loopback worker socket that records the probe's catalog frame and answers it. */
async function probeReceiver(t) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-probe-recv-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socket = join(dir, 'probe.sock');
  const frames = [];
  let release;
  const responded = new Promise(resolve => { release = resolve; });
  const server = await listenForWorker(socket, async request => {
    frames.push(request);
    release({ ok: true, value: null });
    return null;
  });
  t.after(() => server.close());
  return { socket, frames, respond: responded };
}

/** Load the probe extension against a stand-in Pi extension host with no model behind it. */
async function probeExtensionFixture(t, options) {
  const previous = process.env.REFAINERY_PROBE_FILE;
  if (options === undefined) delete process.env.REFAINERY_PROBE_FILE;
  else {
    const dir = await mkdtemp(join(tmpdir(), 'refainery-probe-ext-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'probe.json');
    await writeFile(path, JSON.stringify(options), { mode: 0o600 });
    process.env.REFAINERY_PROBE_FILE = path;
  }
  t.after(() => { if (previous === undefined) delete process.env.REFAINERY_PROBE_FILE; else process.env.REFAINERY_PROBE_FILE = previous; });

  const registered = [], hooks = [];
  await catalogProbe({
    registerTool: tool => registered.push(tool),
    on: (event, hook) => hooks.push({ event, hook }),
    getAllTools: () => [
      { name: 'get_goal', description: 'Read the assigned goal.', parameters: { type: 'object' },
        promptGuidelines: ['Report verbatim.'], exposure: 'model', sourceInfo: { path: '/secret/get-goal.ts', source: 'refainery', scope: 'user', origin: 'top-level' } },
      { name: 'bash', description: 'Run a shell command.', parameters: { type: 'object' },
        sourceInfo: { path: '/secret/builtin.js', source: 'builtin', scope: 'user', origin: 'top-level' } },
    ],
    getCommands: () => [
      { name: 'skill:pim', description: 'Mail and contacts', source: 'skill', sourceInfo: { path: '/secret/skills/pim/SKILL.md', source: 'auto', scope: 'user', origin: 'top-level' } },
      { name: 'deploy', description: 'A prompt template', source: 'prompt', sourceInfo: { path: '/secret/deploy.md', source: 'auto', scope: 'user', origin: 'top-level' } },
    ],
  });
  return {
    registered,
    hooks: hooks.filter(({ event }) => event === 'session_start'),
    fireSessionStart: () => hooks.find(({ event }) => event === 'session_start')?.hook({}, {}),
  };
}
