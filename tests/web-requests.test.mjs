import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../source/server.ts';
import { Store } from '../source/backend/storage.ts';
import { enqueue } from '../source/backend/workflow.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { currentConfiguration } from './helpers/current-run.mjs';
import { SubmissionError } from '../source/backend/web-dispatch.ts';
import { webConfig } from './helpers/web-config.mjs';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';

async function setup(t, dispatch, nativeHost = true) {
  const directory = await mkdtemp(join(tmpdir(), 'refainery-web-'));
  const store = new Store(directory);
  const config = join(directory, 'config');
  await webConfig(config);
  const server = createAppServer(undefined, store, 'test', dispatch, config, undefined, nativeHost);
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
  const old = await enqueue(store, 'first <script>prompt</script>', 'orchestrator');
  const config = currentConfiguration();
  config.models[0] = { ...config.models[0], modelId: 'test-model' };
  const flow = new AgentWorkflow(store, old, config);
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
  assert(!JSON.stringify(data).includes('agents'));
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
    { Host: 'evil.example', Origin: 'http://evil.example' },
    { Host: '192.168.0.118:8000', Origin: 'http://192.168.0.118:8000' }]) {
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
test('legacy network clients can submit and cancel without a login only after authorization', async t => {
  for (const [key, value] of Object.entries({ REFAINERY_BIND: '0.0.0.0',
    REFAINERY_NETWORK_HOSTNAMES: 'refainery,refainery.local,refainery.example.ts.net' })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  let enabled = false, submissions = 0, cancellations = 0;
  const { origin, headers } = await setup(t, {
    enabled: () => enabled, busy: () => false,
    submit: async () => { submissions++; return { requestId: 'request-test', runId: 'run-test' }; },
    cancel: async () => { cancellations++; },
  }, false);
  // Dial loopback while supplying the Host and Origin seen from a LAN client.
  const post = (host, path = '/api/requests', site = `http://${host}`) => new Promise((resolve, reject) => {
    const req = request(origin + path, { method: 'POST',
      headers: { ...headers, Host: host, Origin: site } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ prompt: 'Hello' }));
  });
  const ip = '192.168.0.118:8000', cancel = '/api/requests/request-test/cancel';
  assert.equal(await post(ip), 503);
  assert.equal(await post(ip, cancel), 503);
  assert.equal(submissions, 0);
  assert.equal(cancellations, 0);
  enabled = true;
  for (const host of [ip, 'refainery.local:8000', 'refainery.example.ts.net:8000']) {
    assert.equal(await post(host), 202);
  }
  assert.equal(await post(ip, cancel), 200);
  assert.equal(await post(ip, '/api/requests', 'http://evil.example'), 403);
  assert.equal(await post('evil.example'), 403);
  assert.equal(await post('evil.example', cancel), 403);
  assert.equal(submissions, 3);
  assert.equal(cancellations, 1);
});
test('native network readers cannot write even with forged localhost and forwarded headers', async t => {
  const previous = process.env.REFAINERY_BIND;
  process.env.REFAINERY_BIND = '0.0.0.0';
  t.after(() => { if (previous === undefined) delete process.env.REFAINERY_BIND; else process.env.REFAINERY_BIND = previous; });
  let submissions = 0, cancellations = 0;
  const { origin, headers, post } = await setup(t, {
    enabled: () => true, busy: () => false,
    submit: async () => { submissions++; return { requestId: 'request-test', runId: null }; },
    cancel: async () => { cancellations++; },
  });
  // Use an alternate source address while dialing the disposable server on loopback.
  const reader = (path, method = 'GET') => new Promise((resolve, reject) => {
    const req = request(origin + path, { localAddress: '127.0.0.2', method,
      headers: { ...headers, 'X-Forwarded-For': '127.0.0.1', Forwarded: 'for=127.0.0.1' } }, async response => {
      let body = ''; for await (const chunk of response) body += chunk;
      resolve({ status: response.statusCode, json: JSON.parse(body) });
    });
    req.on('error', reject);
    req.end(method === 'POST' ? JSON.stringify({ prompt: 'Must not run' }) : undefined);
  });
  const access = await reader('/api/status');
  assert.equal(access.status, 200);
  assert.equal(access.json.access, 'network');
  assert.equal(access.json.enabled, false);
  const history = await reader('/api/requests');
  assert.equal(history.status, 200);
  assert.equal(history.json.enabled, false);
  assert.equal(history.json.networkReadOnly, true);
  assert.equal((await reader('/api/requests', 'POST')).status, 403);
  const cancel = '/api/requests/request-test/cancel';
  assert.equal((await reader(cancel, 'POST')).status, 403);
  assert.equal(submissions, 0);
  assert.equal(cancellations, 0);
  const local = await (await fetch(origin + '/api/status')).json();
  assert.equal(local.enabled, true);
  assert.equal((await post({ prompt: 'Local fixture' })).status, 202);
  assert.equal((await fetch(origin + cancel, { method: 'POST', headers, body: '{}' })).status, 200);
  assert.equal(submissions, 1);
  assert.equal(cancellations, 1);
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
    schemaVersion: 3, id, name: id, extends: 'builtin:agent', ...extra,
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
test('explicit root list filters the viewer catalog and web intake', async t => {
  const { config, origin, post } = await setup(t, { enabled: () => true, busy: () => false,
    submit: async (_prompt, rootAgent) => ({ requestId: rootAgent, runId: null }) });
  await writeFile(join(config, 'agents.json'), JSON.stringify({ schemaVersion: 3,
    agents: ['orchestrator', 'alternate'], rootAgent: 'alternate', rootAgents: ['alternate'] }));
  const response = await fetch(origin + '/api/agents');
  assert.deepEqual(await response.json(), { rootAgent: 'alternate', agents: [
    { id: 'alternate', name: '<script>Alternate</script>' },
  ] });
  assert.equal((await post({ prompt: 'Hidden', rootAgent: 'orchestrator' })).status, 400);
  const accepted = await post({ prompt: 'Use the default' });
  assert.equal(accepted.status, 202);
  assert.equal((await accepted.json()).requestId, 'alternate');
});

test('explicit root lists and broken delegation get actionable preflight errors', async t => {
  const { config } = await setup(t);
  const save = (rootAgents) => writeFile(join(config, 'agents.json'), JSON.stringify({ schemaVersion: 3,
    agents: ['orchestrator', 'alternate', 'reader'], rootAgent: 'orchestrator', rootAgents }));
  for (const [roots, reason] of [
    [['alternate'], /rootAgents must include the default rootAgent "orchestrator"/],
    [['orchestrator', 'unknown'], /rootAgents entry "unknown" is not listed in agents/],
    [['orchestrator', 'reader'], /rootAgents entry "reader" is missing update_goal in availableTools/],
    [[], /rootAgents must NOT have fewer than 1 items/],
  ]) {
    await save(roots);
    await assert.rejects(loadAgentConfiguration(config), reason);
  }
  await save(undefined);
  for (const [id, availableTools, allowedAgents] of [
    ['orchestrator', ['get_goal', 'update_goal', 'spawn_agent'], ['worker']],
    ['alternate', ['get_goal', 'update_goal'], ['helper']],
  ]) {
    await writeFile(join(config, `agents/${id}.yaml`), stringify({ schemaVersion: 3,
      id, name: id, extends: 'builtin:agent', availableTools, allowedAgents }));
  }
  await assert.rejects(loadAgentConfiguration(config), error => {
    assert.match(error.message, /agents\/orchestrator\.yaml: allowedAgents references "worker", not listed/);
    assert.match(error.message, /agents\/alternate\.yaml: allowedAgents references "helper", not listed/);
    assert.match(error.message, /agents\/alternate\.yaml: allowedAgents requires spawn_agent in availableTools/);
    return true;
  });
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
