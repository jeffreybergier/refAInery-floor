import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RequestDispatcher, listenForActivation } from '../source/backend/web-dispatch.ts';
import { Store } from '../source/backend/storage.ts';
import { Journal } from '../source/backend/journal.ts';
import { readQueue } from '../source/backend/request-queue.ts';
import { loadRun } from '../source/backend/workflow.ts';
import { workshop, deferred, until, complete, tool, hasCall } from './helpers/scheduled-workshop.mjs';

function socketMessage(path, message) {
  return new Promise((resolve, reject) => {
    const socket = connect(path); let response = '';
    socket.on('connect', () => socket.write(JSON.stringify(message) + '\n'));
    socket.on('data', chunk => { response += chunk; if (response.includes('\n')) { try { resolve(JSON.parse(response)); } catch { resolve(response.trim()); } socket.end(); } });
    socket.on('error', reject);
  });
}

test('busy intake durably queues and deduplicates; a single coordinator owns shared writers', async t => {
  const release = deferred();
  const f = await workshop(t, { respond: async () => { await release.promise; return complete('done'); } });
  const a = await f.dispatcher.submit('first', undefined, { sourceRequestId: 'retry' });
  await until(() => f.calls.length === 1);
  const b = await f.dispatcher.submit('second', undefined, { priority: 'user-interactive' });
  assert.notEqual(a.requestId, b.requestId);
  assert.equal((await readQueue(new Store(f.storage))).length, 2);
  const duplicate = await f.dispatcher.submit('first', undefined, { sourceRequestId: 'retry' });
  assert.equal(duplicate.requestId, a.requestId);
  await assert.rejects(f.dispatcher.submit('changed', undefined, { sourceRequestId: 'retry' }), /already used for different/);
  await assert.rejects(f.dispatcher.submit('first', undefined, { sourceRequestId: 'retry', priority: 'background' }), /already used for different/);
  await assert.rejects(new Store(f.storage).acquire(), /writer/);
  release.resolve();
  const final = await f.settle(); assert.equal(final.requests.length, 2);
  assert(final.requests.every(r => r.status === 'completed')); assert.equal(f.peak, 1);
  await f.dispatcher.stop();
  const next = new Store(f.storage); await next.acquire(); await next.release();
});

test('intake selects non-default root agent without rewriting the goal', async t => {
  const f = await workshop(t, { agents: [{ id: 'orchestrator', allowedAgents: [] }, { id: 'tester', allowedAgents: [] }] });
  const prompt = '  Keep my full goal unchanged.\n';
  const accepted = await f.dispatcher.submit(prompt, 'tester');
  const final = await f.settle();
  const run = await loadRun(new Store(f.storage), final.requests[0].runId);
  assert.equal(final.requests[0].request.prompt, prompt); assert.equal(final.requests[0].request.id, accepted.requestId);
  assert.equal(run.state.agents[0].agent, 'tester');
  assert.equal(run.state.status, 'completed');
});

test('CLI intake cannot start an unlisted root, but a listed root can delegate to it', async t => {
  const f = await workshop(t, {
    rootAgents: ['tester', 'orchestrator'],
    agents: [{ id: 'orchestrator', allowedAgents: ['worker'] }, { id: 'worker' }, { id: 'tester' }],
    respond: call => call.body.messages[0].content.includes('You are worker.') || hasCall(call.body, 'spawn_agent')
      ? complete('Verified.') : tool('spawn_agent', { kind: 'worker', title: 'Check', goal: 'Check the result.' }),
  });
  assert.deepEqual(f.dispatcher.catalog(), { rootAgent: 'orchestrator', agents: [
    { id: 'tester', name: 'tester' }, { id: 'orchestrator', name: 'orchestrator' },
  ] });
  await assert.rejects(f.dispatcher.submit('No direct worker runs', 'worker', { source: 'cli' }),
    error => error.status === 400 && /selectable root agent/.test(error.message));
  await f.dispatcher.submit('Delegate to worker', undefined, { source: 'cli' });
  const final = await f.settle();
  assert.equal(final.requests.length, 1);
  const run = await loadRun(new Store(f.storage), final.requests[0].runId);
  assert.deepEqual(run.state.agents.map(a => a.agent), ['orchestrator', 'worker']);
  assert.equal(run.state.status, 'completed');
});

test('shutdown interrupts in-flight work, preserves the durable backlog, and restart needs explicit authorization', async t => {
  const release = deferred();
  const f = await workshop(t, { respond: async call => {
    if (call.text.includes('first')) await release.promise;
    return complete('done');
  } });
  const first = await f.dispatcher.submit('first');
  await until(() => f.calls.length === 1);
  const second = await f.dispatcher.submit('second');
  await f.dispatcher.stop();
  const saved = await readQueue(new Store(f.storage));
  assert.equal(saved.find(r => r.request.id === first.requestId).status, 'interrupted');
  assert.equal(saved.find(r => r.request.id === second.requestId).status, 'queued');
  const restarted = new RequestDispatcher('prod', f.dispatcherOptions);
  assert.equal(restarted.enabled(), false); assert.equal(f.calls.length, 1);
  await assert.rejects(restarted.submit('without authorization'), /disabled/);
  try {
    await restarted.enable({ GITHUB_TOKEN: 'offline-github' });
    await until(() => !restarted.busy());
    const final = restarted.snapshot();
    assert.equal(final.requests.find(r => r.request.id === first.requestId).status, 'interrupted');
    assert.equal(final.requests.find(r => r.request.id === second.requestId).status, 'completed');
    assert.equal(f.calls.filter(c => c.text.includes('first')).length, 1);
  } finally { release.resolve(); await restarted.stop(); }
});

test('queued cancellation dispatches no model call and releases admission', async t => {
  const release = deferred();
  const f = await workshop(t, { respond: async () => { await release.promise; return complete('done'); } });
  await f.dispatcher.submit('first'); await until(() => f.calls.length === 1);
  const waiting = await f.dispatcher.submit('do not execute');
  await f.dispatcher.cancel(waiting.requestId);
  assert.equal(f.dispatcher.snapshot().requests.find(r => r.request.id === waiting.requestId).status, 'cancelled');
  release.resolve(); await f.settle(); assert.equal(f.calls.length, 1);
  assert.equal(f.dispatcher.snapshot().providers[0].occupiedSlots, 0);
});

test('a task-local provider failure does not stop independent queued work', async t => {
  const f = await workshop(t, { respond: call => {
    if (call.text.includes('failing-request')) throw new Error('Offline endpoint failed');
    return complete('healthy');
  } });
  const failed = await f.dispatcher.submit('failing-request');
  const healthy = await f.dispatcher.submit('healthy-request');
  const final = await f.settle();
  assert.equal(final.requests.find(r => r.request.id === failed.requestId).status, 'interrupted');
  assert.equal(final.requests.find(r => r.request.id === healthy.requestId).status, 'completed');
  assert.equal(f.calls.length, 2); assert.equal(f.dispatcher.enabled(), true);
});

test('queue publication failure halts admission, cancels active work and retains uncertain writer ownership', async t => {
  const release = deferred();
  const f = await workshop(t, { respond: async () => { await release.promise; return complete('done'); } });
  await f.dispatcher.submit('in flight'); await until(() => f.calls.length === 1);
  const append = Journal.prototype.append;
  t.mock.method(Journal.prototype, 'append', async function(type, data) {
    if (this.path === 'queue/workflow.jsonl' && type === 'intake') throw new Error('Injected queue publication failure');
    return append.call(this, type, data);
  });
  await assert.rejects(f.dispatcher.submit('must not start'), /Queue publication failed/);
  await until(() => !f.dispatcher.busy());
  assert.equal(f.dispatcher.snapshot().halted, true); assert.equal(f.dispatcher.enabled(), false);
  assert.equal(f.calls.length, 1); assert.equal(f.dispatcher.snapshot().providers[0].occupiedSlots, 0);
  await f.dispatcher.stop();
  await assert.rejects(new Store(f.storage).acquire(), /writer/);
  release.resolve();
});

test('test mode rejects activation; obsolete test constructors fail before accessing shared paths', async () => {
  const dispatcher = new RequestDispatcher('test');
  await assert.rejects(dispatcher.enable({ GITHUB_TOKEN: 'fake' }), /Cannot enable/);
  await assert.rejects(dispatcher.submit('test'), /disabled/);
  assert.throws(() => new RequestDispatcher('prod', new URL(import.meta.url)), /disposable paths/);
  if (process.env.REFAINERY_MODE === 'test') {
    const prod = new RequestDispatcher('prod');
    await assert.rejects(prod.enable({ GITHUB_TOKEN: 'fake' }), /cannot authorize shared storage/);
  }
});

test('private socket authorizes memory-only credentials and provides common CLI intake without production environment mutation', async t => {
  const original = process.env.GITHUB_TOKEN;
  const f = await workshop(t, { authorize: false });
  const path = join(f.root, 'control.sock');
  const socket = await listenForActivation(f.dispatcher, path);
  t.after(() => new Promise(resolve => socket.close(resolve)));
  await assert.rejects(listenForActivation(new RequestDispatcher('prod', f.dispatcherOptions), path), /already owns/);
  const file = join(f.root, 'not-a-socket'); await writeFile(file, 'operator file');
  await assert.rejects(listenForActivation(f.dispatcher, file), /non-socket/);
  assert.equal(await readFile(file, 'utf8'), 'operator file');
  assert.match(await socketMessage(path, { type: 'submit', prompt: 'not authorized' }), /^rejected: .*disabled/);
  // Rejection reasons reach the client, and a malformed frame never echoes its payload.
  const rawFrame = await new Promise((resolve, reject) => {
    const probe = connect(path); let response = '';
    probe.on('connect', () => probe.write('{"GITHUB_TOKEN":"do-not-echo-me"\n'));
    probe.on('data', chunk => { response += chunk; if (response.includes('\n')) { probe.end(); resolve(response.trim()); } });
    probe.on('error', reject);
  });
  assert.equal(rawFrame, 'rejected: Malformed control frame');
  assert.deepEqual(await Promise.all([socketMessage(path, { GITHUB_TOKEN: 'offline-github' }),
    socketMessage(path, { GITHUB_TOKEN: 'offline-github' })]), ['enabled', 'enabled']);
  assert.equal(f.calls.length, 0); assert.equal(process.env.GITHUB_TOKEN, original);
  // Repeated activation with the same values is idempotent; replacing them is not hot reload.
  assert.equal(await socketMessage(path, { GITHUB_TOKEN: 'offline-github' }), 'enabled');
  assert.match(await socketMessage(path, { GITHUB_TOKEN: 'different' }), /^rejected: Restart before replacing execution credentials$/);
  const accepted = await socketMessage(path, { type: 'submit', prompt: 'CLI queued', priority: 'background', sourceRequestId: 'cli-retry' });
  assert.match(accepted.requestId, /^request-/); assert.equal(accepted.status, 'queued');
  await f.settle();
  const status = await socketMessage(path, { type: 'status', requestId: accepted.requestId });
  assert.equal(status.status, 'completed');
  const queue = await readFile(join(f.storage, 'queue/workflow.jsonl'), 'utf8');
  assert(!queue.includes('offline-github')); assert(!queue.includes('different'));
  const requests = await readdir(join(f.storage, 'requests'));
  const request = JSON.parse(await readFile(join(f.storage, 'requests', requests[0]), 'utf8'));
  assert.equal(request.source, 'cli'); assert.equal(request.priority, 'background');
});
