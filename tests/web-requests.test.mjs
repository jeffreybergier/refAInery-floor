import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../source/server.ts';
import { Store, identity } from '../source/backend/storage.ts';
import { enqueue, Workflow } from '../source/backend/workflow.ts';
import { SubmissionError } from '../source/backend/web-dispatch.ts';
import { webConfig } from './helpers/web-config.mjs';

async function setup(t, dispatch) {
  const directory = await mkdtemp(join(tmpdir(), 'refainery-web-'));
  const store = new Store(directory);
  const config = join(directory, 'config');
  await webConfig(config);
  const server = createAppServer(undefined, store, 'test', dispatch, config);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await rm(directory, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Refainery-Request': 'submit' };
  return { store, config, origin, headers, post: (body, extra = {}) => fetch(origin + '/api/requests', {
    method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body),
  }) };
}
test('history reads saved requests newest first, without dispatch or frozen config disclosure', async t => {
  let calls = 0;
  const { store, origin } = await setup(t, { enabled: () => true, busy: () => false, submit: () => { calls++; } });
  const old = await enqueue(store, 'first <script>prompt</script>');
  const config = { id: identity('config'), personalities: [], extensions: [], sdkVersion: '1.4.0',
    toolCatalogVersion: 'refainery-tools-v3', models: [{ id: 'default', provider: 'faux', modelId: 'test-model', contextWindow: 250000 }], orchestratorModel: 'default' };
  const flow = new Workflow(store, old, config);
  flow.state.plan = null; flow.state.plans = []; // Historical catalog fixture.
  await flow.save();
  await new Promise(resolve => setTimeout(resolve, 5));
  const newer = await enqueue(store, 'second');
  const response = await fetch(origin + '/api/requests');
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.requests.map(r => r.id), [newer.id, old.id]);
  assert.deepEqual(data.requests.map(r => r.status), ['not-started', 'running']);
  assert.equal(data.requests[1].model, 'test-model');
  assert.equal(data.requests[1].runId, flow.state.runId);
  assert.equal(data.requests[1].prompt, old.prompt);
  assert(!JSON.stringify(data).includes('personalities'));
  assert.equal(calls, 0);
  assert.equal((await fetch(origin + '/api/requests', { method: 'HEAD' })).status, 200);
  await writeFile(store.path(`requests/${newer.id}.json`), 'broken');
  assert.equal((await fetch(origin + '/api/requests')).status, 503);
  assert.equal(calls, 0);
});
test('submission accepts only explicit same-origin JSON and preserves prompt', async t => {
  const prompts = [];
  const { origin, post } = await setup(t, { enabled: () => true, busy: () => false,
    submit: async (prompt, rootAgent) => { prompts.push({ prompt, rootAgent }); return { requestId: 'request-test', runId: 'run-test' }; } });
  const prompt = '  Original request\n<script>not HTML</script>  ';
  const response = await post({ prompt });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { requestId: 'request-test', runId: 'run-test' });
  assert.deepEqual(prompts, [{ prompt, rootAgent: 'orchestrator' }]);
  for (const headers of [{ Origin: 'https://evil.example' }, { Origin: '' },
    { 'X-Refainery-Request': '' }, { 'Sec-Fetch-Site': 'cross-site' },
    { Host: 'evil.example', Origin: 'http://evil.example' }]) {
    assert.equal((await post({ prompt }, headers)).status, 403);
  }
  assert.equal((await post({ prompt }, { 'Content-Type': 'text/plain' })).status, 415);
  for (const body of [{ prompt: '' }, { prompt: '  ' }, { prompt: 5 }, {},
    { prompt: 'x', apiKey: 'not-allowed' }, { prompt: 'x'.repeat(65537) },
    ...['', '../orchestrator', 'unknown', 'reader', 'finisher', null, 42, ['orchestrator']]
      .map(rootAgent => ({ prompt: 'x', rootAgent }))]) {
    assert.equal((await post(body)).status, 400);
  }
  assert.equal((await post({ prompt: 'x'.repeat(600000) })).status, 413);
  const invalid = await fetch(origin + '/api/requests', { method: 'POST', headers: {
    Origin: origin, 'Content-Type': 'application/json', 'X-Refainery-Request': 'submit' }, body: '{' });
  assert.equal(invalid.status, 400);
  assert.deepEqual(prompts, [{ prompt, rootAgent: 'orchestrator' }]);
  assert.equal((await post({ prompt, rootAgent: 'alternate' })).status, 202);
  assert.deepEqual(prompts.at(-1), { prompt, rootAgent: 'alternate' });
});
test('root chooser exposes only eligible identities and revalidates current permissions', async t => {
  let calls = 0;
  const { config, origin, post } = await setup(t, { enabled: () => true, busy: () => false,
    submit: async () => { calls++; return { requestId: 'request-test', runId: 'run-test' }; } });
  const catalog = async () => (await fetch(origin + '/api/agents')).json();
  assert.deepEqual(await catalog(), { rootAgent: 'orchestrator', agents: [
    { id: 'orchestrator', name: 'Orchestrator' },
    { id: 'alternate', name: '<script>Alternate</script>' },
  ] });
  assert.equal((await fetch(origin + '/api/agents', { method: 'HEAD' })).status, 200);
  // Inherited permissions qualify; an explicit replacement removes eligibility.
  const save = (id, extra) => writeFile(join(config, `agents/${id}.yaml`), stringify({
    schemaVersion: 3, id, name: id, extends: 'builtin:worker', ...extra,
  }));
  await save('alternate', { extends: 'config:orchestrator' });
  assert.deepEqual((await catalog()).agents.map(a => a.id), ['orchestrator', 'alternate']);
  await save('orchestrator', { availableTools: ['get_goal'] });
  assert.equal((await post({ prompt: 'Stale selection', rootAgent: 'orchestrator' })).status, 400);
  assert.deepEqual(await catalog(), { rootAgent: null, agents: [] });
  assert.equal((await post({ prompt: 'No eligible default' })).status, 400);
  await save('alternate', { availableTools: ['get_goal', 'update_goal'] });
  assert.equal((await catalog()).rootAgent, 'alternate');
  await writeFile(join(config, 'agents/alternate.yaml'), '{');
  assert.equal((await fetch(origin + '/api/agents')).status, 503);
  assert.equal((await post({ prompt: 'Invalid config', rootAgent: 'alternate' })).status, 503);
  assert.equal(calls, 0);
});
test('busy HTTP intake forwards priority/retry identity and cancellation has the same origin protections', async t => {
  const submitted = [], cancelled = [];
  const { origin, headers, post } = await setup(t, { enabled: () => true, busy: () => true,
    submit: async (prompt, rootAgent, options) => { submitted.push({ prompt, rootAgent, ...options });
      return { requestId: 'request-queued', runId: null, status: 'queued' }; },
    cancel: async id => { cancelled.push(id); },
  });
  const response = await post({ prompt: 'Urgent', priority: 'user-interactive', sourceRequestId: 'web-retry' });
  assert.equal(response.status, 202); assert.equal((await response.json()).runId, null);
  assert.deepEqual(submitted, [{ prompt: 'Urgent', rootAgent: 'orchestrator', priority: 'user-interactive', sourceRequestId: 'web-retry' }]);
  for (const extra of [{ priority: 'urgent' }, { priority: 1 }, { sourceRequestId: '' }, { sourceRequestId: '../key' }, { source: 'spoofed' }]) {
    assert.equal((await post({ prompt: 'bad', ...extra })).status, 400);
  }
  const cancel = headers => fetch(origin + '/api/requests/request-queued/cancel', { method: 'POST', headers, body: '{}' });
  assert.equal((await cancel({ ...headers, Origin: 'http://evil.example' })).status, 403);
  assert.equal((await cancel(headers)).status, 200); assert.deepEqual(cancelled, ['request-queued']);
  assert.equal((await fetch(origin + '/api/requests/request-queued/cancel')).status, 404);
  assert.equal(submitted.length, 1);
});

// @relation(RF-SWT-FLOOR-001, scope=line, role=Test)
test('RF-SWT-FLOOR-001: disabled submission returns 503 without dispatching', async t => {
  let calls = 0;
  const disabled = await setup(t, { enabled: () => false, busy: () => false,
    submit: async () => { calls++; return { requestId: 'unexpected', runId: 'unexpected' }; } });
  assert.equal((await disabled.post({ prompt: 'No execution' })).status, 503);
  assert.equal(calls, 0);
});
test('viewer without a dispatcher cannot submit', async t => {
  const viewer = await setup(t);
  assert.equal((await viewer.post({ prompt: 'No execution' })).status, 503);
  assert.equal((await (await fetch(viewer.origin + '/api/requests')).json()).enabled, false);
});
test('submission adapter conflicts remain explicit', async t => {
  const busy = await setup(t, { enabled: () => true, busy: () => true,
    submit: async () => { throw new SubmissionError(409, 'Already running'); } });
  const response = await busy.post({ prompt: 'No duplicate' });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'Already running');
});
