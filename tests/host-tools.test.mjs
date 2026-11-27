import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Type } from 'typebox';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { validateAgentCheckpoint } from '../source/backend/agent-validation.ts';
import { PiAdapter } from '../source/backend/pi.ts';
import { ScriptedResponses } from '../source/backend/scenario.ts';
import { Store } from '../source/backend/storage.ts';
import { testWorkflow } from './helpers/catalog.mjs';
import { createHostToolsExtension } from '../source/extensions/host-tools.ts';

const tools = { echo: { description: 'Echo the given arguments.' }, other: { description: 'Not granted.' } };
function register(socket) {
  const registered = new Map();
  createHostToolsExtension(Type, tools, ['echo'], socket)({
    registerTool: tool => registered.set(tool.name, tool),
  });
  assert.deepEqual([...registered.keys()], ['echo']);
  return (args, signal) => registered.get('echo').execute('id', { args }, signal);
}

test('v3 config declares only descriptions and grants host tools by name', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ra-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(new URL('./fixtures/config', import.meta.url), root, { recursive: true });
  await writeFile(join(root, 'agents.json'), JSON.stringify({ schemaVersion: 3, rootAgent: 'host', agents: ['host'] }));
  await writeFile(join(root, 'agents/host.yaml'), 'schemaVersion: 3\nid: host\nname: Host\nextends: builtin:agent\navailableTools: [echo, web_search, web_fetch]\n');
  await assert.rejects(loadAgentConfiguration(root), /undeclared tool echo/);
  const path = join(root, 'tools.json');
  await writeFile(path, JSON.stringify(tools));
  const config = await loadAgentConfiguration(root);
  assert.deepEqual(config.hostTools, tools);
  assert.deepEqual(config.agents[0].availableTools, ['echo']);
  assert.deepEqual(config.extensions.map(extension => extension.name), ['workflow', 'skills', 'host-tools']);
  const flow = await testWorkflow(new Store(root), config, 'Check a host tool');
  validateAgentCheckpoint(flow.state);
  const old = structuredClone(flow.state);
  old.configuration.agents[0].availableTools.push('web_search', 'web_fetch');
  old.configuration.extensions.push({ ...old.configuration.extensions[0], name: 'web-search' });
  validateAgentCheckpoint(old); // Historical grants and frozen source remain readable.
  const workspace = join(root, 'workspace'); await mkdir(workspace);
  const registry = { current: { models: [{ id: 'test', context_length: 250000, supported_parameters: ['tools'] }] },
    reference: () => ({ registrySnapshotId: null, registryFreshness: 'fresh' }) };
  const scripted = new ScriptedResponses({ prompt: 'Check a host tool', responses: [
    { agent: 'host', tool: 'echo', arguments: { args: ['hello'] } }, { agent: 'host', text: 'Done' },
  ] });
  const adapter = new PiAdapter(flow.store, flow, registry, 'test', '', workspace, 10, scripted);
  await adapter.initialize();
  const id = flow.state.rootAgentId, definition = config.agents[0];
  const agent = await adapter.create(definition, id, {
    instanceId: id, root: true, allowedAgents: [], prompts: {}, lifecycle: definition.prompts,
    action: () => { throw new Error('Unexpected workflow action'); }, yielded: () => false,
  });
  t.after(() => agent.session.dispose());
  await flow.startSession(id, agent.sessionId, agent.path);
  assert.deepEqual(agent.session.getActiveToolNames(), ['echo']);
  await assert.rejects(agent.prompt({ event: 'firstPrompt', message: { text: 'Try echo', tools: [] } }),
    /Pi turn did not finish successfully/);
  const result = agent.session.messages.find(message => message.role === 'toolResult');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /bridge unavailable in this run/);
  for (const invalid of [{ bash: tools.echo }, { web_search: tools.echo }, { echo: { ...tools.echo, executable: '/bin/echo' } }]) {
    await writeFile(path, JSON.stringify(invalid));
    await assert.rejects(loadAgentConfiguration(root), /Invalid tools.json/);
  }
});

test('host tool unavailable when disabled or the socket is missing', async () => {
  await assert.rejects(register()([]), /bridge unavailable/);
  await assert.rejects(register('/missing/refainery/bridge.sock')([]), /bridge unavailable/);
});

test('bridge preserves literal argv, returns output/status, and reloads host approval',
  { skip: process.getuid() === 0 && 'Bridge refuses root; run this check on the host' }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'ra-bridge-'));
    const allowlist = join(root, 'allowlist.json');
    const path = join(root, 'bridge.sock');
    await writeFile(allowlist, JSON.stringify({ echo: process.execPath }));
    const bridge = spawn('python3', [new URL('../scripts/host-tools.py', import.meta.url).pathname,
      '--socket-dir', root, '--allowlist', allowlist], { stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(bridge, 'close');
    t.after(async () => {
      bridge.kill();
      await closed;
      await rm(root, { recursive: true, force: true });
    });
    await Promise.race([once(bridge.stdout, 'data'), closed.then(() => assert.fail('Bridge failed to start'))]);
    const invoke = register(path);
    const args = ['', 'two words', '$(echo not-run); *', 'newline\nstring', '🧪'];
    const { details, content } = await invoke(['-e',
      'console.log(JSON.stringify(process.argv.slice(1))); console.error("err"); process.exitCode = 3;', '--', ...args]);
    assert.deepEqual(JSON.parse(details.stdout), args);
    assert.deepEqual({ ...details, stdout: '' }, { exitCode: 3, stdout: '', stderr: 'err\n', truncated: false });
    assert.deepEqual(JSON.parse(content[0].text), details);
    const output = await invoke(['-e', 'process.stdout.write("x".repeat(100000))']);
    assert.equal(output.details.stdout.length, 65536);
    assert.equal(output.details.truncated, true);
    await assert.rejects(invoke(['\0']), /Invalid host tool request/);
    const abort = new AbortController();
    const started = join(root, 'started');
    const canceled = invoke(['-e', 'require("fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);', started], abort.signal);
    let pid;
    for (let i = 0; i < 100 && !pid; i++) {
      pid = Number(await readFile(started, 'utf8').catch(() => ''));
      if (!pid) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(pid, 'child started');
    abort.abort();
    await assert.rejects(canceled, { name: 'AbortError' });
    let gone = false;
    for (let i = 0; i < 100 && !gone; i++) {
      try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') gone = true; else throw error; }
      if (!gone) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(gone, 'bridge killed child after disconnect');
    await writeFile(allowlist, '{}');
    await assert.rejects(invoke([]), /not approved/);
  });
