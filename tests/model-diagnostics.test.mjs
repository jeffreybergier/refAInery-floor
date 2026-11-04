import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnosticFetch, observeRequest, observeFailure, observeStreamFailure } from '../source/backend/model-diagnostics.ts';
import { testConfiguration, testWorkflow, boundAgent } from './helpers/catalog.mjs';
import { Store } from '../source/backend/storage.ts';
import { PiAdapter } from '../source/backend/pi.ts';
import { loadRun } from '../source/backend/workflow.ts';
import { readSession } from '../source/backend/sessions.ts';
import { nativeItem } from '../source/backend/timeline-record.ts';
import { summarize } from '../source/backend/timeline-summary.ts';

const diagnostics = () => ({ schemaVersion: 1, contextWindow: 262144, compactionReserveTokens: 16384 });

test('request summary records final wire shape, never prompts, tool schemas or arguments', () => {
  const data = diagnostics();
  const payload = { model: 'private-model', messages: [
    { role: 'system', content: 'PRIVATE PROMPT' },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'PRIVATE IMAGE' } }] },
    { role: 'assistant', tool_calls: [{ id: 'private-id', function: { name: 'private-tool', arguments: 'PRIVATE ARGUMENTS' } }] },
    { role: 'tool', content: 'PRIVATE OUTPUT' }, { role: 'arbitrary-private-role', content: 'SECRET' },
  ], tools: [{ function: { name: 'private-tool', parameters: { description: 'PRIVATE SCHEMA' } } }], max_tokens: 1234 };
  const before = structuredClone(payload);
  observeRequest(data, payload);
  assert.deepEqual(payload, before);
  assert.deepEqual(data.request, { bytes: Buffer.byteLength(JSON.stringify(payload)), messages: 5,
    tools: 1, toolCalls: 1, toolResults: 1,
    roles: { system: 1, user: 1, assistant: 1, tool: 1, other: 1 }, outputLimits: { max_tokens: 1234 } });
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE|SECRET|private-/);
});

test('HTTP failures retain safe context details and request IDs without consuming the original response', async () => {
  const data = diagnostics();
  const body = JSON.stringify({ error: { code: 400, message: 'Provider returned error', metadata: {
    raw: JSON.stringify({ error: { code: 'context_length_exceeded', param: 'messages',
      message: 'Maximum context length is 131,072 tokens. You requested 140,000 tokens (130,000 tokens in the messages, 10,000 tokens in the completion). SECRET PROMPT sk-secret',
      request: { messages: ['SECRET PROMPT'], headers: { authorization: 'Bearer sk-secret' } } } }),
    provider_name: 'PRIVATE PROVIDER DATA',
  } } });
  const response = new Response(body, { status: 400, headers: { 'x-request-id': 'req_context-test', 'set-cookie': 'SECRET' } });
  let calls = 0;
  const request = { method: 'POST', body: 'PRIVATE REQUEST', headers: { Authorization: 'Bearer sk-secret' } };
  const wrapped = diagnosticFetch(data, async (input, init) => {
    calls++; assert.equal(input, 'https://example.invalid'); assert.equal(init, request); return response;
  });
  assert.equal(await wrapped('https://example.invalid', request), response);
  assert.equal(await response.text(), body);
  assert.equal(calls, 1);
  assert.deepEqual(data.http, { status: 400, requestId: 'req_context-test', body: 'json' });
  assert.deepEqual(data.failure, { source: 'http', category: 'context-limit', code: 'context_length_exceeded',
    parameter: 'messages', tokenLimits: { context: 131072, requested: 140000, input: 130000, output: 10000 } });
  observeFailure(data, 'Model call failed: invalid request (400)', 'pi');
  assert.equal(data.failure.category, 'context-limit');
  assert.doesNotMatch(JSON.stringify(data), /SECRET|PRIVATE|sk-secret|authorization|cookie/i);
});

test('unknown fields and arbitrary prose/code/parameter/header values are omitted', async () => {
  const data = diagnostics();
  const body = { error: { code: 'ghp_secret', param: 'PRIVATE PROMPT', message: 'PRIVATE PROMPT Bearer sk-secret',
    metadata: { raw: 'PRIVATE REQUEST', headers: { authorization: 'SECRET' } } } };
  await diagnosticFetch(data, async () => Response.json(body, { status: 400,
    headers: { 'x-request-id': 'sk-secret', authorization: 'SECRET' } }))('https://example.invalid');
  assert.deepEqual(data.failure, { source: 'http', category: 'invalid-request' });
  assert.doesNotMatch(JSON.stringify(data), /secret|private|bearer/i);
});

test('non-JSON, oversized and unreadable error responses remain usable by the caller', async () => {
  for (const [body, expected] of [['Too many requests SECRET', 'non-json'], ['x'.repeat(33000), 'truncated']]) {
    const data = diagnostics(), response = new Response(body, { status: 429 });
    assert.equal(await diagnosticFetch(data, async () => response)('https://example.invalid'), response);
    assert.equal(data.http.body, expected);
    assert.equal(data.failure.category, 'rate-limit');
    assert.equal(await response.text(), body);
  }
  const data = diagnostics(), response = new Response('body', { status: 500 });
  await response.text();
  assert.equal(await diagnosticFetch(data, async () => response)('https://example.invalid'), response);
  assert.equal(data.http.body, 'unavailable');
});

test('diagnostic body timeout does not cancel or replace the SDK response', async () => {
  const data = diagnostics();
  let controller;
  const response = new Response(new ReadableStream({ start(c) { controller = c; } }), { status: 400 });
  const before = performance.now();
  const result = await diagnosticFetch(data, async () => response)('https://example.invalid');
  assert.equal(result, response);
  assert.equal(data.http.body, 'unavailable');
  assert(performance.now() - before < 2000);
  controller.enqueue(new TextEncoder().encode('late body')); controller.close();
  assert.equal(await response.text(), 'late body');
});

test('successful streams are not consumed; network errors are rethrown without retry', async () => {
  const data = diagnostics(), response = new Response('data: streaming', { status: 200 });
  assert.equal(await diagnosticFetch(data, async () => response)('https://example.invalid'), response);
  assert.equal(response.bodyUsed, false);
  assert.equal(data.failure, undefined);
  assert.equal(await response.text(), 'data: streaming');
  const failure = new Error('timeout fetching https://secret.invalid/?key=SECRET');
  let calls = 0;
  await assert.rejects(diagnosticFetch(data, async () => { calls++; throw failure; })('https://example.invalid'), e => e === failure);
  assert.equal(calls, 1);
  assert.deepEqual(data.failure, { source: 'transport', category: 'timeout' });
  assert.doesNotMatch(JSON.stringify(data), /SECRET|secret.invalid/);
});

test('plain upstream error text is classified without persisting it', () => {
  for (const error of [
    { error: 'Maximum context length is 4096 tokens SECRET' },
    { error: { message: 'Provider returned error', metadata: { raw: 'Maximum context length is 4096 tokens SECRET' } } },
  ]) {
    const data = diagnostics();
    observeFailure(data, error, 'http');
    assert.equal(data.failure.category, 'context-limit');
    assert.deepEqual(data.failure.tokenLimits, { context: 4096 });
    assert.doesNotMatch(JSON.stringify(data), /SECRET|Provider returned/);
  }
});

test('stream errors and Pi-only errors use safe classifications', () => {
  const data = diagnostics();
  observeStreamFailure(data, { id: 'PRIVATE', choices: [{ delta: { content: 'PRIVATE' } }] });
  assert.equal(data.failure, undefined);
  observeStreamFailure(data, { error: { code: 'overloaded_error', message: 'Overloaded SECRET' } });
  assert.deepEqual(data.failure, { source: 'stream', category: 'provider-unavailable', code: 'overloaded_error' });
  const fallback = diagnostics();
  observeFailure(fallback, 'Model call failed: invalid request (400) SECRET', 'pi');
  assert.deepEqual(fallback.failure, { source: 'pi', category: 'invalid-request' });
});

test('real Pi HTTP failure persists diagnostics in inference and visible native record, without live calls', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-diagnostics-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = await testConfiguration(root), store = new Store(root);
  const flow = await testWorkflow(store, config, 'Offline diagnostics', 'probe');
  const workspace = store.path('workspaces', flow.state.requestId); await mkdir(workspace, { recursive: true });
  const registry = { current: { models: [{ id: 'probe', context_length: 250000, supported_parameters: ['tools'] }] },
    reference: () => ({ registrySnapshotId: null, registryFreshness: 'fresh' }) };
  const adapter = new PiAdapter(store, flow, registry, 'probe', 'fake-offline-key', workspace);
  let calls = 0, sent;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    calls++; sent = JSON.parse(init.body);
    assert.match(String(input), /^https:\/\/openrouter.ai\//);
    return Response.json({ error: { code: 'context_length_exceeded', param: 'messages',
      message: 'Maximum context length is 1000 tokens; you requested 2000 tokens.' } },
    { status: 400, headers: { 'x-request-id': 'req_offline-diagnostics' } });
  });
  await adapter.initialize();
  const agent = await boundAgent(adapter, flow, config.agents[0]);
  t.after(() => adapter.dispose(agent.session));
  await assert.rejects(agent.prompt('Offline test only'));
  assert.equal(calls, 1, 'No retry or additional network request');
  assert.equal(sent.max_tokens, undefined); assert.equal(sent.max_completion_tokens, undefined);
  const saved = await loadRun(store, flow.state.runId);
  const inference = saved.inferences.at(-1);
  assert.equal(inference.revision, 2);
  assert.equal(inference.status, 'error');
  assert.equal(inference.diagnostics.http.status, 400);
  assert.equal(inference.diagnostics.failure.category, 'context-limit');
  assert.equal(inference.diagnostics.request.messages, sent.messages.length);
  assert.deepEqual(inference.diagnostics.request.outputLimits, {});
  const transcript = await readSession(store, flow.prefix, saved.sessions[0]);
  const entry = transcript.entries.find(e => e.customType === 'refainery.model-failure');
  assert(entry); assert.equal(entry.data.inferenceId, inference.id);
  assert.deepEqual(entry.data.failure, inference.diagnostics.failure);
  assert(!agent.session.messages.some(m => JSON.stringify(m).includes('refainery.model-failure')),
    'Diagnostic entries must not become model context');
  const item = nativeItem(entry);
  assert.equal(item.title, 'Model Failure Diagnostics');
  assert.equal(summarize(item).level, 1);
  assert.doesNotMatch(JSON.stringify(entry.data), /fake-offline-key|Offline test only/);
});
