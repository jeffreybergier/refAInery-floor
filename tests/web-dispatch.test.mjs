import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import { RequestDispatcher, listenForActivation } from '../source/backend/web-dispatch.ts';
import { Store, names } from '../source/backend/storage.ts';
import { loadProduction } from '../source/backend/workflow.ts';

async function settle(dispatcher) {
  for (let n = 0; n < 1000 && dispatcher.busy(); n++) await setTimeout(20);
  assert.equal(dispatcher.busy(), false);
}
test('web dispatch uses the real offline runner, durable acceptance and shared intake lock', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'refainery-web-dispatch-'));
  const previous = process.env.REFAINERY_WEB_TEST_STORAGE;
  process.env.REFAINERY_WEB_TEST_STORAGE = directory;
  const dispatcher = new RequestDispatcher('prod', new URL('./helpers/web-runner.mjs', import.meta.url));
  dispatcher.enable({ OPENROUTER_API_KEY: 'fake-model', GITHUB_TOKEN: 'fake-github' });
  t.after(async () => {
    await dispatcher.stop();
    if (previous === undefined) delete process.env.REFAINERY_WEB_TEST_STORAGE;
    else process.env.REFAINERY_WEB_TEST_STORAGE = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const store = new Store(directory);
  assert.equal(dispatcher.enabled(), true);
  assert.deepEqual(await names(store.path('requests')), []); // Boot is idle.
  const accepting = dispatcher.submit('Preserve this web prompt.', 'orchestrator');
  await assert.rejects(dispatcher.submit('Duplicate'), error => error.status === 409);
  const accepted = await accepting;
  const snapshot = await loadProduction(store);
  assert.equal(snapshot.requests[0].id, accepted.requestId);
  assert.equal(snapshot.requests[0].prompt, 'Preserve this web prompt.');
  assert.equal(snapshot.requests[0].rootAgent, 'orchestrator');
  assert.equal(snapshot.runs[0].id, accepted.runId);
  await settle(dispatcher);
  assert.equal((await loadProduction(store)).runs[0].checkpoints[0].status, 'completed');
  await store.acquire(); // Simulates another CLI runner or preserved recovery lock.
  await assert.rejects(dispatcher.submit('Must not queue'), error => error.status === 409);
  await settle(dispatcher);
  assert.equal((await names(store.path('requests'))).length, 1);
  await store.release();
  await dispatcher.stop();
  assert.equal(dispatcher.enabled(), false);
  await assert.rejects(dispatcher.submit('Stopped'), error => error.status === 503);
});
test('dispatch passes a non-default root agent to the runner without changing the goal', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'refainery-web-root-'));
  const entry = join(directory, 'runner.mjs');
  await writeFile(entry, `
    import { writeFile } from 'node:fs/promises';
    let prompt = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) prompt += chunk;
    await writeFile(new URL('./received.json', import.meta.url), JSON.stringify({
      args: process.argv.slice(2), prompt,
    }));
    process.send({ type: 'accepted', requestId: 'request-test', runId: 'run-test' });
    process.disconnect();
  `);
  const dispatcher = new RequestDispatcher('prod', pathToFileURL(entry));
  dispatcher.enable({ OPENROUTER_API_KEY: 'fake-model', GITHUB_TOKEN: 'fake-github' });
  t.after(async () => { await dispatcher.stop(); await rm(directory, { recursive: true, force: true }); });
  await dispatcher.submit('  Original goal\n', 'alternate');
  await settle(dispatcher);
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'received.json'), 'utf8')), {
    args: ['--prompt-stdin', '--root-agent', 'alternate'], prompt: '  Original goal\n',
  });
});
test('shutdown waits for the execution child to handle cancellation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'refainery-web-stop-'));
  const entry = join(directory, 'runner.mjs');
  await writeFile(entry, `
    import { writeFile } from 'node:fs/promises';
    import { setTimeout } from 'node:timers/promises';
    process.stdin.resume();
    const timer = setInterval(() => {}, 1000);
    process.on('SIGTERM', async () => {
      await setTimeout(50);
      await writeFile(new URL('./stopped', import.meta.url), 'cancelled');
      clearInterval(timer);
      process.disconnect();
    });
    process.send({ type: 'accepted', requestId: 'request-test', runId: 'run-test' });
  `);
  const dispatcher = new RequestDispatcher('prod', pathToFileURL(entry));
  dispatcher.enable({ OPENROUTER_API_KEY: 'fake-model', GITHUB_TOKEN: 'fake-github' });
  t.after(async () => { await dispatcher.stop(); await rm(directory, { recursive: true, force: true }); });
  await dispatcher.submit('Explicit work');
  assert.equal(dispatcher.busy(), true);
  await dispatcher.stop();
  assert.equal(dispatcher.busy(), false);
  assert.equal(dispatcher.enabled(), false);
  assert.equal(await readFile(join(directory, 'stopped'), 'utf8'), 'cancelled');
});
test('a wedged runner is cancelled at the intake deadline instead of occupying the endpoint', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'refainery-web-wedge-'));
  const entry = join(directory, 'runner.mjs');
  // Preflight never returns, so durable acceptance never arrives.
  await writeFile(entry, 'process.stdin.resume(); setInterval(() => {}, 1000);\n');
  const dispatcher = new RequestDispatcher('prod', pathToFileURL(entry), 250);
  dispatcher.enable({ OPENROUTER_API_KEY: 'fake-model', GITHUB_TOKEN: 'fake-github' });
  t.after(async () => { await dispatcher.stop(); await rm(directory, { recursive: true, force: true }); });
  await assert.rejects(dispatcher.submit('Must not wedge the endpoint'), error =>
    error.status === 504 && /startup deadline/.test(error.message));
  // Cancellation reaches the child, so the service is not busy forever.
  await settle(dispatcher);
  assert.equal(dispatcher.busy(), false);
  assert.equal(dispatcher.enabled(), true);
});

test('test mode rejects submission and activation even with supplied credentials', async () => {
  const dispatcher = new RequestDispatcher('test');
  assert.equal(dispatcher.enabled(), false);
  assert.throws(() => dispatcher.enable({ OPENROUTER_API_KEY: 'fake', GITHUB_TOKEN: 'fake' }), /Cannot enable/);
  await assert.rejects(dispatcher.submit('Forbidden'), error => error.status === 503);
  assert.equal(dispatcher.busy(), false);
});
test('production activation is memory-only, explicit, and does not dispatch', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'refainery-activation-'));
  const path = join(directory, 'control.sock');
  const dispatcher = new RequestDispatcher('prod');
  assert.equal(dispatcher.enabled(), false);
  await assert.rejects(dispatcher.submit('Forbidden'), error => error.status === 503);
  const server = await listenForActivation(dispatcher, path);
  t.after(async () => {
    await dispatcher.stop(); await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const activate = data => new Promise((resolve, reject) => {
    const socket = connect(path);
    let reply = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify(data) + '\n'));
    socket.on('data', chunk => { reply += chunk; });
    socket.on('end', () => resolve(reply)); socket.on('error', reject);
  });
  assert.equal(await activate({}), 'rejected\n');
  assert.equal(dispatcher.enabled(), false);
  assert.equal(await activate({ OPENROUTER_API_KEY: 'fake-model', GITHUB_TOKEN: 'fake-github' }), 'enabled\n');
  assert.equal(dispatcher.enabled(), true);
  assert.equal(dispatcher.busy(), false);
  assert.notEqual(process.env.GITHUB_TOKEN, 'fake-github');
  assert.deepEqual(await names(directory), ['control.sock']);
});
