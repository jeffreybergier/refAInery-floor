// End-to-end catalog agents + Pi native tools + shared HTTP reader. Offline only.
import assert from 'node:assert/strict';
import { readFile, readdir, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { runOnce } from '../source/backend/runner.ts';
import { loadScenario } from '../source/backend/scenario.ts';
import { modelConfiguration } from '../source/environment.ts';
const configRoot = '/app/tests/fixtures/config';
import { Store } from '../source/backend/storage.ts';
import { loadProduction, loadRun } from '../source/backend/workflow.ts';
import { createAppServer } from '../source/server.ts';

const storage = process.env.REFAINERY_CHECK_STORAGE;
assert.ok(storage, 'check.sh supplies disposable storage');
const model = await modelConfiguration(configRoot);
const scenario = await loadScenario(configRoot, 'happy-path');
const workspaceRoot = join(storage, 'separate-workspace');
const options = { storage, workspaceRoot, config: configRoot, prompt: scenario.prompt, scenario,
  selectedModel: model.model, contextWindow: model.contextWindow,
  compactionReserveTokens: model.compactionReserveTokens,
  registryURL: join(configRoot, model.registry), apiKey: '' };
const result = await runOnce(options);
assert.equal(result.outcome, 'completed');
const store = new Store(storage), data = await loadProduction(store);
assert.equal(data.runs.length, 1);
assert.equal(data.inferences.length, scenario.responses.length);
assert.ok(data.inferences.every(call => call.provider === 'faux' && call.actualModel === null));
assert.ok(data.inferences.every(call => call.normalizedUsage.source === 'faux-estimate'));
assert.equal(data.documents.filter(doc => doc.kind === 'html').length, 0);
assert.equal(data.runs[0].sessions.length, 2);
assert.equal(data.registry.provider, 'faux');
assert.equal(data.registry.nextAttemptAt, null);
const run = data.runs[0];
assert.equal(run.checkpoints.at(-1).status, 'completed');
assert.deepEqual(run.checkpoints.at(-1).goal, { objective: scenario.prompt, status: 'complete' });
assert.match(result.requestId, /^request-[0-9a-f]{8}-[0-9a-f]{4}$/);
const workspace = join(workspaceRoot, result.requestId);
assert(!(await readdir(storage)).includes('workspaces'));
assert.equal(await readFile(join(workspace, 'hello.txt'), 'utf8'), 'Hello from refAInery.\n');
assert.deepEqual((await loadRun(store, result.runId)).execution,
  { mode: 'shared-container', tools: 'pi-built-in', workspace });
assert.equal((await loadRun(store, result.runId)).sandbox, null);
const sessions = await readdir(store.path('runs', result.runId, 'sessions'));
assert.equal(sessions.length, 2);
const entries = (await Promise.all(sessions.map(file => readFile(store.path('runs', result.runId, 'sessions', file), 'utf8'))))
  .flatMap(text => text.trim().split('\n').map(line => JSON.parse(line)));
const sessionHeaders = entries.filter(e => e.type === 'session');
assert.equal(sessionHeaders.length, 2);
assert.ok(sessionHeaders.every(e => e.cwd === workspace));
const tools = entries.filter(e => e.type === 'message' && e.message.role === 'toolResult');
assert(!tools.some(e => ['update_plan', 'finish_task', 'finish_request', 'spawn_subagent'].includes(e.message.toolName)));
for (const name of ['get_goal', 'spawn_agent', 'write', 'read', 'edit', 'bash', 'update_goal']) {
  assert.ok(tools.some(e => e.message.toolName === name && !e.message.isError), name);
}
for (const mode of ['test', 'prod']) {
  const server = createAppServer(undefined, store, mode);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const response = await (await fetch(origin + '/api/v1/preview')).json();
    assert.equal(response.environment, mode);
    assert.equal(response.mode, mode === 'test' ? 'test' : 'production');
    assert.equal(response.recordSource, 'saved');
    assert.equal(response.runs.length, 1);
    for (const doc of response.documents) assert.equal((await fetch(origin + doc.url)).status, 200);
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
}
// Native tools retain shared-container paths, images, local network, inherited
// dummy credentials and output spill files. No proxies or paid services.
{
  const root = join(storage, 'native-tool-behavior'); await mkdir(root);
  const outside = join(root, 'outside.txt'), png = join(root, 'pixel.png');
  await writeFile(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64'));
  const { createServer } = await import('node:http');
  const server = createServer((_request, response) => response.end('same-container-network'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const originalToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'dummy-local-test-token';
  try {
    const responses = [
      { agent: 'orchestrator', tool: 'spawn_agent', arguments: {
        agent: 'implementer', title: 'Native tools', task: 'Test native tools',
      } },
      { agent: 'implementer', tool: 'write', arguments: { path: outside, content: 'Before\n' } },
      { agent: 'implementer', tool: 'edit', arguments: { path: outside, edits: [{ oldText: 'Before', newText: 'After' }] } },
      { agent: 'implementer', tool: 'read', arguments: { path: outside } },
      { agent: 'implementer', tool: 'read', arguments: { path: '/altivec/README.md', limit: 2 } },
      { agent: 'implementer', tool: 'read', arguments: { path: png } },
      { agent: 'implementer', tool: 'bash', arguments: {
        command: `test -n "$GH_TOKEN" && test -n "$PI_SESSION_ID" && node -e 'fetch("http://127.0.0.1:${server.address().port}").then(r=>r.text()).then(console.log)'`,
      } },
      { agent: 'implementer', tool: 'bash', arguments: {
        command: 'node -e \'process.stdout.write("x".repeat(3 * 1024 * 1024))\'', timeout: 120,
      } },
      { agent: 'implementer', tool: 'update_goal', arguments: { status: 'complete', report: 'Native tools verified.' } },
      ...scenario.responses.slice(-1),
    ];
    const result = await runOnce({ ...options, storage: root, scenario: { ...scenario, responses } });
    assert.equal(result.outcome, 'completed');
    assert.equal(await readFile(outside, 'utf8'), 'After\n');
    const saved = await loadRun(new Store(root), result.runId);
    const childPath = saved.state.agents[1].sessions[0].sessionPath;
    const transcript = (await readFile(join(root, 'runs', result.runId, childPath), 'utf8')).trim().split('\n').map(JSON.parse);
    const results = transcript.filter(entry => entry.message?.role === 'toolResult').map(entry => entry.message);
    assert.ok(results.every(message => !message.isError));
    assert.ok(results.some(message => message.content.some(part => part.type === 'image')));
    assert.ok(results.some(message => message.content.some(part => part.text?.includes('same-container-network'))));
    const large = results.find(message => message.details?.fullOutputPath);
    assert.ok(large, 'native Bash supplies a readable full-output file');
    assert.equal((await readFile(large.details.fullOutputPath)).length, 3 * 1024 * 1024);
    await rm(large.details.fullOutputPath);
  } finally {
    if (originalToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = originalToken;
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
}
for (const [name, limits, message] of [
  ['oversized-context', { contextWindow: 300000 }, /exceeds the provider catalog/],
  ['oversized-reserve', { contextWindow: 32768, compactionReserveTokens: 32768 }, /leave room/],
]) {
  const root = join(storage, name); await mkdir(root);
  await assert.rejects(runOnce({ ...options, ...limits, storage: root }), message);
  const saved = await loadProduction(new Store(root));
  assert.equal(saved.requests.length, 0); assert.equal(saved.runs.length, 0);
}
// No implicit default roles when the JSON catalog is absent.
{
  const config = join(storage, 'missing-catalog'), root = join(storage, 'missing-catalog-run');
  await mkdir(config); await mkdir(root);
  await assert.rejects(runOnce({ ...options, config, storage: root }), /Configuration error.*agents.json/);
  assert.equal((await loadProduction(new Store(root))).requests.length, 0);
}
console.log('Catalog integration passed: native tools, persistence, HTTP readers, shared-container behavior and preflight failures.');
