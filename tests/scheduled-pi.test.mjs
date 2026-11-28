import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, access, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { workshop, until, deferred, tool, complete, hasCall } from './helpers/scheduled-workshop.mjs';
import { Store } from '../source/backend/storage.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { loadRun } from '../source/backend/workflow.ts';
import { readQueue } from '../source/backend/request-queue.ts';

test('real Pi executes a durably queued request through an unauthenticated provider; pricing stays unknown', async t => {
  const f = await workshop(t);
  const accepted = await f.dispatcher.submit('Simple offline request', 'orchestrator', { sourceRequestId: 'first' });
  assert.equal(accepted.status, 'queued'); assert.equal(accepted.runId, null);
  const duplicate = await f.dispatcher.submit('Simple offline request', 'orchestrator', { sourceRequestId: 'first' });
  assert.equal(duplicate.requestId, accepted.requestId);
  const snapshot = await f.settle();
  assert.equal(snapshot.halted, false);
  assert.equal(snapshot.requests.length, 1);
  assert.equal(snapshot.requests[0].status, 'completed', JSON.stringify(snapshot.requests));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].headers.authorization, undefined);
  const run = await loadRun(new Store(f.storage), snapshot.requests[0].runId);
  assert.equal(run.state.status, 'completed');
  assert.deepEqual(run.state.configuration.agents[0].model, { provider: 'p', model: 'model' });
  assert.equal(run.inferences[0].provider, 'p'); assert.equal(run.inferences[0].estimatedCost, null);
  assert.equal((await readQueue(new Store(f.storage)))[0].status, 'completed');
  assert.equal(snapshot.providers[0].occupiedSlots, 0);
  const raw = await readFile(join(f.storage, run.state.runId ? `runs/${run.state.runId}/sessions/agent-001-001.jsonl` : ''), 'utf8');
  assert(raw.includes('refainery-scheduling'));
});

for (const [label, reasoning, thinkingLevel, sent] of [
  ['default', true, undefined, 'medium'],
  ['model override', true, 'high', 'high'],
  ['explicit opt-out', true, 'off', undefined],
  ['unsupported capability', false, 'high', undefined],
]) {
  test(`real Pi applies ${label} thinking to the provider request`, async t => {
    const f = await workshop(t, { providers: p => {
      const provider = p('p');
      Object.assign(provider.models[0], { reasoning, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) });
      return [provider];
    } });
    await f.dispatcher.submit('Offline thinking fixture');
    const final = await f.settle();
    assert.equal(final.requests[0].status, 'completed');
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].body.reasoning_effort, sent);
    const run = await loadRun(new Store(f.storage), final.requests[0].runId);
    assert.equal(run.state.configuration.models[0].thinkingLevel, thinkingLevel ?? 'medium');
  });
}

for (const adapter of ['openrouter', 'openai-responses', 'anthropic-messages', 'google-generative-ai']) {
  test(`real Pi uses the native ${adapter} protocol without transport replacement`, async t => {
    const f = await workshop(t, { providers: p => [{ ...p('p'), adapter,
      auth: adapter === 'google-generative-ai' ? { type: 'api-key', credentialRef: 'GOOGLE_KEY' } : { type: 'none' } }],
      credentials: { GOOGLE_KEY: 'offline-google-key' },
    });
    await f.dispatcher.submit('Native protocol fixture');
    const final = await f.settle();
    assert.equal(final.requests[0].status, 'completed', JSON.stringify(f.errors, (key, value) => value instanceof Error ? { message: value.message, cause: value.cause } : value));
    assert.equal(f.calls.length, 1);
    const run = await loadRun(new Store(f.storage), final.requests[0].runId);
    assert.equal(run.inferences[0].actualModel, 'model');
    assert.equal(run.inferences[0].providerResponseId, 'chatcmpl-1');
    assert.equal(run.inferences[0].normalizedUsage.input, 100); assert.equal(run.inferences[0].normalizedUsage.output, 20);
    assert.equal(run.inferences[0].estimatedCost, null);
    if (adapter === 'google-generative-ai') assert.equal(f.calls[0].headers['x-goog-api-key'], 'offline-google-key');
    else for (const header of ['authorization', 'x-api-key', 'x-goog-api-key']) assert.equal(f.calls[0].headers[header], undefined);
  });
}

for (const capacity of [1, 2, 0]) {
  test(`real Pi honors provider capacity ${capacity} across independent requests`, async t => {
    const release = deferred();
    const f = await workshop(t, { capacity, respond: async () => { await release.promise; return complete('done'); } });
    for (let i = 0; i < 4; i++) await f.dispatcher.submit(`job ${i}`);
    await until(() => f.calls.length === (capacity || 4));
    assert.equal(f.peak, capacity || 4);
    release.resolve();
    const snapshot = await f.settle();
    assert(snapshot.requests.every(r => r.status === 'completed'), JSON.stringify(snapshot.requests));
    assert(f.peak <= (capacity || 4));
    assert.equal(f.calls.length, 4);
  });
}

test('agent bash calls use the 30-second native default and preserve explicit timeouts', { timeout: 45000 }, async t => {
  const f = await workshop(t, { respond: call => {
    if (!hasCall(call.body, 'bash')) return tool('bash', {
      command: 'sleep 60', ...(call.text.includes('explicit timeout') ? { timeout: 0.1 } : {}),
    });
    return complete('done');
  } });
  for (const [label, seconds] of [['explicit timeout', 0.1], ['default timeout', 30]]) {
    const { requestId } = await f.dispatcher.submit(label);
    await until(() => !f.dispatcher.busy(), 38000);
    const snapshot = await f.settle();
    const request = snapshot.requests.find(r => r.request.id === requestId);
    assert.equal(request.status, 'completed');
    const raw = await readFile(join(f.storage, `runs/${request.runId}/sessions/agent-001-001.jsonl`), 'utf8');
    const result = raw.trimEnd().split('\n').map(line => JSON.parse(line).message)
      .find(message => message?.role === 'toolResult' && message.toolName === 'bash');
    assert.equal(result?.isError, true);
    assert(result.content.some(block => block.text?.includes(`Command timed out after ${seconds} seconds`)));
  }
});

test('native bash wait yields; interactive completion waits for borrowed response, then resumes its original session', async t => {
  const background = deferred(); let releasePath;
  const f = await workshop(t, { respond: async call => {
    if (call.text.includes('interactive-A')) {
      if (!hasCall(call.body, 'bash')) return tool('bash', { command: `while [ ! -e '${releasePath}' ]; do sleep 0.01; done; printf released` });
      return complete('interactive done');
    }
    await background.promise; return complete('background done');
  } });
  releasePath = join(f.root, 'release-tool');
  const a = await f.dispatcher.submit('interactive-A', undefined, { priority: 'user-interactive' });
  await until(() => f.dispatcher.snapshot().activity.some(e => e.phase === 'waiting-for-tool'));
  await f.dispatcher.submit('background-B', undefined, { priority: 'background' });
  await until(() => f.calls.length === 2);
  await writeFile(releasePath, 'go');
  await until(() => f.dispatcher.snapshot().activity.some(e => e.requestId === a.requestId && e.phase === 'ready'));
  assert.equal(f.calls.length, 2);
  background.resolve();
  const snapshot = await f.settle();
  assert(snapshot.requests.every(r => r.status === 'completed'), JSON.stringify(snapshot.requests));
  assert.equal(f.calls.length, 3); assert.equal(f.peak, 1);
  const run = await loadRun(new Store(f.storage), snapshot.requests.find(r => r.request.id === a.requestId).runId);
  assert.equal(run.state.agents[0].sessions.length, 1);
  const raw = await readFile(join(f.storage, `runs/${run.state.runId}/sessions/agent-001-001.jsonl`), 'utf8');
  assert(raw.includes('tool-wait-yield')); assert(raw.includes('released'));
});

for (const priority of ['background', 'user-interactive']) test(`interactive arrival waits for stream completion, then gates the ${priority} first tool`, async t => {
  const finishStream = deferred(), urgent = deferred(); let marker;
  const f = await workshop(t, { scheduler: { toolWaitYieldMs: 60000 }, respond: async call => {
    if (call.text.includes('low-priority')) {
      if (!hasCall(call.body, 'write')) return { ...tool('write', { path: marker, content: 'written' }), finish: finishStream.promise };
      return complete('done');
    }
    await urgent.promise; return complete('urgent done');
  } });
  marker = join(f.root, 'not-before-urgent');
  await f.dispatcher.submit('low-priority', undefined, { priority });
  await until(() => f.calls[0]?.streaming);
  await f.dispatcher.submit('urgent', undefined, { priority: 'user-interactive' });
  assert.equal(f.calls.length, 1); await assert.rejects(access(marker));
  finishStream.resolve(); await until(() => f.calls.length === 2);
  await assert.rejects(access(marker)); // Emitted tool call is not dispatched ahead of interactive work.
  urgent.resolve(); await f.settle(); assert.equal(await readFile(marker, 'utf8'), 'written');
  assert.equal(f.peak, 1);
});

test('stream completion, not response bookkeeping or subsequent tools, is the interactive admission boundary', async t => {
  const finish = deferred(), publish = deferred(); let first, persisting = false;
  t.after(() => { finish.resolve(); publish.resolve(); });
  const original = AgentWorkflow.prototype.recordInference;
  t.mock.method(AgentWorkflow.prototype, 'recordInference', async function(record) {
    if (record.revision === 2 && this.state.requestId === first?.requestId) { persisting = true; await publish.promise; }
    return original.call(this, record);
  });
  const f = await workshop(t, { respond: call => call.text.includes('low-request')
    ? { ...complete('done'), finish: finish.promise } : complete('urgent done') });
  first = await f.dispatcher.submit('low-request', undefined, { priority: 'background' });
  await until(() => f.calls[0]?.streaming);
  const second = await f.dispatcher.submit('urgent-request', undefined, { priority: 'user-interactive' });
  finish.resolve();
  try {
    await until(() => persisting && f.calls.length === 2);
    await until(() => f.dispatcher.snapshot().requests.find(r => r.request.id === second.requestId)?.status === 'completed');
    assert.equal(f.dispatcher.snapshot().requests.find(r => r.request.id === first.requestId).status, 'running');
  } finally { publish.resolve(); }
  const final = await f.settle(); assert(final.requests.every(r => r.status === 'completed')); assert.equal(f.peak, 1);
});

test('yielded native tool batches gate later dispatches without losing already-started work or tool results', async t => {
  const borrowed = deferred(); let release, marker;
  const f = await workshop(t, { respond: async call => {
    if (call.text.includes('batch-A')) {
      if (!hasCall(call.body, 'bash')) return [
        tool('bash', { command: `while [ ! -e '${release}' ]; do sleep 0.01; done; printf first-result` }),
        tool('write', { path: marker, content: 'second-result' }),
      ];
      return complete('done');
    }
    await borrowed.promise; return complete('borrower done');
  } });
  release = join(f.root, 'release'); marker = join(f.root, 'later-tool');
  await f.dispatcher.submit('batch-A');
  await until(() => f.dispatcher.snapshot().activity.some(e => e.phase === 'waiting-for-tool'));
  await f.dispatcher.submit('borrower-B'); await until(() => f.calls.length === 2);
  await writeFile(release, 'go');
  await until(() => f.dispatcher.snapshot().activity.some(e => e.reason === 'waiting-for-capacity'));
  await assert.rejects(access(marker));
  borrowed.resolve(); const final = await f.settle();
  assert(final.requests.every(r => r.status === 'completed'));
  assert.equal(await readFile(marker, 'utf8'), 'second-result');
  assert(f.calls.at(-1).text.includes('first-result')); assert(f.calls.at(-1).text.includes('later-tool'));
  assert.equal(f.peak, 1);
});

test('non-yielding interactive tool wait reserves its slot against background but not another interactive request', async t => {
  const urgent = deferred(); let release;
  const f = await workshop(t, { scheduler: { userInteractiveAllowsYielding: false }, respond: async call => {
    if (call.text.includes('reserved-A') && !hasCall(call.body, 'bash')) {
      return tool('bash', { command: `while [ ! -e '${release}' ]; do sleep 0.01; done` });
    }
    if (call.text.includes('urgent-C')) await urgent.promise;
    return complete('done');
  } });
  release = join(f.root, 'release');
  const a = await f.dispatcher.submit('reserved-A', undefined, { priority: 'user-interactive' });
  await until(() => f.dispatcher.snapshot().activity.some(e => e.reason === 'tool-wait-threshold'));
  await f.dispatcher.submit('background-B', undefined, { priority: 'background' });
  assert.equal(f.calls.length, 1); assert.equal(f.dispatcher.snapshot().providers[0].reservedSlots, 1);
  await f.dispatcher.submit('urgent-C', undefined, { priority: 'user-interactive' });
  await until(() => f.calls.length === 2);
  await writeFile(release, 'go');
  await until(() => f.dispatcher.snapshot().activity.some(e => e.requestId === a.requestId && e.phase === 'ready'));
  urgent.resolve(); await f.settle();
  assert(f.calls[2].text.includes('reserved-A')); assert(f.calls[3].text.includes('background-B'));
});

test('cancelling yielded native work neither aborts its borrower nor releases the borrower\'s streaming slot', async t => {
  const borrowed = deferred();
  const f = await workshop(t, { respond: async call => {
    if (call.text.includes('cancel-native-A')) return tool('bash', { command: 'while :; do sleep 0.01; done' });
    if (call.text.includes('borrower-B')) await borrowed.promise;
    return complete('done');
  } });
  const a = await f.dispatcher.submit('cancel-native-A');
  await until(() => f.calls.length === 1 && f.dispatcher.snapshot().activity.some(e => e.phase === 'waiting-for-tool'));
  const b = await f.dispatcher.submit('borrower-B'); await until(() => f.calls.length === 2);
  await f.dispatcher.cancel(a.requestId);
  assert.equal(f.dispatcher.snapshot().requests.find(r => r.request.id === a.requestId).status, 'interrupted');
  assert.equal(f.dispatcher.snapshot().providers[0].modelCalls, 1);
  await f.dispatcher.submit('later-C'); assert.equal(f.calls.length, 2);
  borrowed.resolve(); const final = await f.settle();
  assert.equal(final.requests.find(r => r.request.id === b.requestId).status, 'completed');
  assert.equal(final.providers[0].occupiedSlots, 0); assert.equal(f.calls.length, 3);
});

test('interactive admission at capacity two needs only one response to finish', async t => {
  const one = deferred(), two = deferred();
  const f = await workshop(t, { capacity: 2, respond: async call => {
    if (call.text.includes('slow-one')) await one.promise;
    if (call.text.includes('slow-two')) await two.promise;
    return complete('done');
  } });
  await f.dispatcher.submit('slow-one'); await f.dispatcher.submit('slow-two');
  await until(() => f.calls.length === 2);
  const urgent = await f.dispatcher.submit('urgent', undefined, { priority: 'user-interactive' });
  one.resolve();
  await until(() => f.dispatcher.snapshot().requests.find(r => r.request.id === urgent.requestId)?.status === 'completed');
  assert.equal(f.calls.length, 3); assert.equal(f.active, 1);
  two.resolve(); await f.settle(); assert.equal(f.peak, 2);
});

test('same-provider delegation at capacity one never deadlocks, even with interactive reservations', async t => {
  const f = await workshop(t, { scheduler: { userInteractiveAllowsYielding: false },
    agents: [{ id: 'orchestrator', allowedAgents: ['fixer'] }, { id: 'fixer', allowedAgents: [] }],
    respond: call => call.body.messages[0].content.includes('You are fixer.') || hasCall(call.body, 'spawn_agent')
      ? complete('verified') : tool('spawn_agent', { kind: 'fixer', title: 'Repair', goal: 'Fix the job.' }),
  });
  await f.dispatcher.submit('repair', undefined, { priority: 'user-interactive' });
  const final = await f.settle(); assert.equal(final.requests[0].status, 'completed');
  assert.equal(f.calls.length, 3); assert.equal(f.peak, 1);
});

test('different models share their provider pool; simultaneous providers keep credential and pricing identity separate', async t => {
  const f = await workshop(t, {
    providers: p => {
      const first = p('one'); first.auth = { type: 'api-key', credentialRef: 'FIRST_KEY' };
      first.models.push({ ...first.models[0], id: 'alternate' });
      const second = p('two'); second.auth = { type: 'header', credentialRef: 'SECOND_KEY', headerName: 'X-Endpoint-Token' };
      second.models[0].pricing = { currency: 'USD', unit: 'per-million-tokens', input: 2, output: 4, cacheRead: 0, cacheWrite: 0 };
      return [first, second];
    }, credentials: { FIRST_KEY: 'offline-first-private', SECOND_KEY: 'offline-second-private' },
    agents: [{ id: 'orchestrator', allowedAgents: [] }, { id: 'alternate', allowedAgents: [], model: { provider: 'one', model: 'alternate' } },
      { id: 'remote', allowedAgents: [], model: { provider: 'two', model: 'model' } }],
  });
  await f.dispatcher.submit('first'); await f.dispatcher.submit('alternate', 'alternate'); await f.dispatcher.submit('second', 'remote');
  const final = await f.settle(); assert(final.requests.every(r => r.status === 'completed'));
  for (const call of f.calls) {
    if (call.path.includes('/one/')) assert.equal(call.headers.authorization, 'Bearer offline-first-private');
    else { assert.equal(call.headers['x-endpoint-token'], 'offline-second-private'); assert.equal(call.headers.authorization, undefined); }
  }
  assert.deepEqual(f.calls.filter(c => c.path.includes('/one/')).map(c => c.body.model), ['model', 'alternate']);
  for (const item of final.requests) {
    const run = await loadRun(new Store(f.storage), item.runId);
    if (item.request.rootAgent === 'remote') assert(Math.abs(run.inferences[0].estimatedCost.amount - 0.00028) < 1e-12);
    else assert.equal(run.inferences[0].estimatedCost, null);
    const files = await readdir(join(f.storage, 'runs', item.runId), { recursive: true });
    for (const file of files.filter(f => /\.(json|jsonl)$/.test(f))) {
      const raw = await readFile(join(f.storage, 'runs', item.runId, file), 'utf8');
      assert(!raw.includes('offline-first-private')); assert(!raw.includes('offline-second-private'));
    }
  }
  assert.equal(process.env.FIRST_KEY, undefined); assert.equal(process.env.SECOND_KEY, undefined);
});

test('concurrent native checkpoints and queue states serialize scoped Git publication', async t => {
  const f = await workshop(t, { capacity: 0, dispatcher: { git: true } });
  await writeFile(join(f.storage, 'unrelated'), 'operator change');
  execFileSync('git', ['add', 'unrelated'], { cwd: f.storage });
  for (let i = 0; i < 4; i++) await f.dispatcher.submit(`git-request-${i}`);
  const final = await f.settle(); assert(final.requests.every(r => r.status === 'completed'));
  const git = (...args) => execFileSync('git', args, { cwd: f.storage, encoding: 'utf8' }).trim();
  assert.equal(git('diff', '--cached', '--name-only'), 'unrelated');
  for (const item of final.requests) {
    assert(git('show', `HEAD:runs/${item.runId}/workflow.jsonl`).includes('checkpoint'));
    assert(git('show', `HEAD:requests/${item.request.id}.json`).includes(item.request.prompt));
  }
  assert(git('show', 'HEAD:queue/workflow.jsonl').includes('completed'));
});

test('cross-provider Fixer releases parent slot and returns exact report under inherited priority', async t => {
  const fixer = deferred();
  const f = await workshop(t, { providers: p => [p('p'), p('remote', 0)],
    scheduler: { userInteractiveAllowsYielding: false },
    agents: [
      { id: 'orchestrator', allowedAgents: ['fixer'] },
      { id: 'fixer', model: { provider: 'remote', model: 'model' }, allowedAgents: [] },
    ],
    respond: async call => {
      if (call.path.includes('/remote/')) { await fixer.promise; return complete('FIXER EXACT REPORT'); }
      if (call.text.includes('repair-job') && !hasCall(call.body, 'spawn_agent')) {
        return tool('spawn_agent', { kind: 'fixer', title: 'Repair', goal: 'Fix the failing job and verify.' });
      }
      return complete('done');
    },
  });
  const repair = await f.dispatcher.submit('repair-job', undefined, { priority: 'user-interactive' });
  await until(() => f.calls.some(c => c.path.includes('/remote/')));
  const other = await f.dispatcher.submit('another-job', undefined, { priority: 'background' });
  await until(() => f.dispatcher.snapshot().requests.find(r => r.request.id === other.requestId)?.status === 'completed');
  assert(f.dispatcher.snapshot().activity.some(e => e.provider === 'remote' && e.priority === 'user-interactive'));
  fixer.resolve();
  const snapshot = await f.settle();
  assert(snapshot.requests.every(r => r.status === 'completed'), JSON.stringify(snapshot.requests));
  const run = await loadRun(new Store(f.storage), snapshot.requests.find(r => r.request.id === repair.requestId).runId);
  assert.equal(run.state.agents.length, 2);
  assert.equal(run.state.agents[1].outcome, 'complete');
  assert.equal(run.state.configuration.models.length, 2); // same model ID, distinct providers
  assert(f.calls.at(-1).text.includes('FIXER EXACT REPORT'));
});
