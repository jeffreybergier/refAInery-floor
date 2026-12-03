import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../source/server.ts';
import { SubmissionError } from '../source/backend/web-dispatch.ts';
import { webConfig } from './helpers/web-config.mjs';
import { createFakePi } from './fake-pi.mjs';
import { fixtureGuidance } from './helpers/guidance.mjs';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';

async function setup(t, dispatch) {
  const directory = await mkdtemp(join(tmpdir(), 'refainery-web-'));
  const config = join(directory, 'config');
  await webConfig(config);
  const server = createAppServer(dispatch, config);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await rm(directory, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Refainery-Request': 'submit' };
  return { config, origin, headers, post: (body, extra = {}) => fetch(origin + '/api/requests', {
    method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body),
  }) };
}
// @relation(RF-SWT-FLOOR-020, scope=line, role=Test)
test('active goals expose status without revealing the full prompt or coordinator records', async t => {
  const item = { request: { id: 'request-test', prompt: 'x'.repeat(500), rootAgent: 'orchestrator',
    priority: 'background', sourceRequestId: 'private-key' }, status: 'queued', runId: null, cancelRequested: false };
  const { origin } = await setup(t, { activeRequests: () => [item], requestStatus: id => id === item.request.id ? item : undefined });
  const { requests } = await fetch(origin + '/api/requests').then(r => r.json());
  assert.equal(requests[0].status, 'queued'); assert.equal(requests[0].title.length, 180);
  assert(!JSON.stringify(requests).includes('private-key'));
  assert.deepEqual(await fetch(origin + '/api/requests/request-test').then(r => r.json()), requests[0]);
  assert.equal((await fetch(origin + '/api/requests/request-missing')).status, 404);
  assert.equal((await fetch(origin + '/api/requests', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 404);
  assert.equal((await fetch(origin + '/api/requests', { method: 'HEAD' })).status, 200);
});
// @relation(RF-SWT-FLOOR-016, RF-SWT-FLOOR-042, RF-SWT-FLOOR-060, scope=line, role=Test)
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
// @relation(RF-SWT-FLOOR-042, scope=line, role=Test)
test('network clients can read, submit and cancel without login when the server is ready', async t => {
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
  });
  // A separate source address and LAN-style Host headers, without binding the test to a LAN interface.
  const network = (host, path, method, site = `http://${host}`) => new Promise((resolve, reject) => {
    const req = request(origin + path, { localAddress: '127.0.0.2', method,
      headers: { ...headers, Host: host, Origin: site } }, async response => {
      let body = ''; for await (const chunk of response) body += chunk;
      resolve({ status: response.statusCode, json: JSON.parse(body) });
    });
    req.on('error', reject);
    req.end(method === 'POST' ? JSON.stringify({ prompt: 'Hello' }) : undefined);
  });
  const post = (host, path = '/api/requests', site) => network(host, path, 'POST', site).then(r => r.status);
  const ip = '192.168.0.118:8000', cancel = '/api/requests/request-test/cancel';
  assert.equal(await post(ip), 503);
  assert.equal(await post(ip, cancel), 503);
  assert.equal(submissions, 0);
  assert.equal(cancellations, 0);
  enabled = true;
  for (const host of [ip, 'refainery.local:8000', 'refainery.example.ts.net:8000', `${hostname()}:8000`]) {
    assert.equal(await post(host), 202);
  }
  assert.equal(await post(ip, cancel), 200);
  assert.equal(await post(ip, '/api/requests', 'http://evil.example'), 403);
  assert.equal(await post('evil.example'), 403);
  assert.equal(await post('evil.example', cancel), 403);
  const access = await network(ip, '/api/status', 'GET');
  assert.equal(access.status, 200);
  assert.equal(access.json.access, 'network');
  assert.equal(access.json.enabled, true);
  const history = await network(ip, '/api/requests', 'GET');
  assert.equal(history.status, 200);
  assert.deepEqual(history.json.requests, []);
  assert.equal(submissions, 4);
  assert.equal(cancellations, 1);
});
// @relation(RF-SWT-FLOOR-019, scope=line, role=Test)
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
// @relation(RF-SWT-FLOOR-019, scope=line, role=Test)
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

// @relation(RF-SWT-FLOOR-067, scope=line, role=Test)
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

// @relation(RF-SWT-FLOOR-016, RF-SWT-FLOOR-042, scope=line, role=Test)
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
  assert.deepEqual((await (await fetch(viewer.origin + '/api/requests')).json()).requests, []);
});
test('submission adapter conflicts remain explicit', async t => {
  const busy = await setup(t, { enabled: () => true, busy: () => true,
    submit: async () => { throw new SubmissionError(409, 'Already running'); } });
  const response = await busy.post({ prompt: 'No duplicate' });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'Already running');
});

// The read-only settings view backs the header's configuration dialog.
test('the settings view reports active agents, permissions and profile skills', async t => {
  const { config, origin } = await setup(t);
  const skills = join(config, 'skills');
  await mkdir(join(skills, 'demo'), { recursive: true });
  await mkdir(join(skills, 'broken'), { recursive: true });
  await writeFile(join(skills, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: First   skill\n---\nBody\n');
  await writeFile(join(skills, 'broken', 'SKILL.md'), '# no frontmatter\n');
  const previous = process.env.REFAINERY_PI_SKILLS_DIR;
  process.env.REFAINERY_PI_SKILLS_DIR = skills;
  t.after(() => { if (previous === undefined) delete process.env.REFAINERY_PI_SKILLS_DIR; else process.env.REFAINERY_PI_SKILLS_DIR = previous; });
  const response = await fetch(origin + '/api/config');
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.rootAgent, 'orchestrator');
  assert.deepEqual(data.agents.find(agent => agent.id === 'orchestrator'),
    { id: 'orchestrator', name: 'Orchestrator', root: true, model: null,
      availableTools: ['get_goal', 'update_goal'], allowedAgents: [], skills: null });
  assert.equal(data.agents.find(agent => agent.id === 'reader').root, false);
  // Without a host Pi there is no catalog probe: the profile scan is the only skill source.
  assert.equal(data.tools, null);
  assert.equal(data.pi.catalog, null);
  assert.deepEqual(data.skills, [{ name: 'demo', description: 'First skill', invocation: '/skill:demo',
    source: 'profile', scope: 'unknown', origin: 'unknown', grantedBy: [] }]);
  assert.equal((await fetch(origin + '/api/config', { method: 'HEAD' })).status, 200);
});

// The settings view reports the live tool catalog and skill list the installed Pi itself loads.
test('the settings view lists the probed host Pi tools with schemas and the skills Pi reports', async t => {
  const protocol = new URL('../source/backend/pi-worker-protocol.ts', import.meta.url).href;
  const { dir, executable } = await createFakePi(t, String.raw`
    import { readFile, writeFile } from 'node:fs/promises';
    import { workerRequest } from '${protocol}';
    const options = JSON.parse(await readFile(process.env.REFAINERY_PROBE_FILE, 'utf8'));
    await writeFile(new URL('options.json', import.meta.url), JSON.stringify(options));
    await workerRequest(options.socket, {
      type: 'catalog',
      tools: [
        { name: 'spawn_agent', description: 'Delegate an assignment.', parameters: { type: 'object', required: ['kind'],
            properties: { kind: { type: 'string' } } },
          sourceInfo: { path: 'refainery:workflow', source: 'cli', scope: 'temporary', origin: 'top-level' } },
        { name: 'read', description: 'Read a file.', parameters: { type: 'object',
            properties: { path: { type: 'string', description: 'File to read' } } },
          promptGuidelines: ['Use read instead of cat.'],
          sourceInfo: { path: '/home/pi/builtin/read.js', source: 'builtin', scope: 'temporary', origin: 'top-level' } },
      ],
      commands: [
        { name: 'skill:pim', description: 'iCloud PIM lookups.', source: 'skill',
          sourceInfo: { path: '/home/pi/skills/pim/SKILL.md', source: 'auto', scope: 'user', origin: 'top-level' } },
        { name: 'fix-tests', description: 'Not a skill', source: 'prompt', sourceInfo: {} },
      ],
    });
    const state = await command();
    send({ type: 'response', id: state.id, command: 'get_state', success: true, data: { sessionId: 'probe-session' } });
  `);
  const { config, origin } = await setup(t, { pi: () => ({ executable, env: process.env, version: '1.7.0' }) });
  await writeFile(join(config, 'agents/orchestrator.yaml'), stringify({
    schemaVersion: 3, id: 'orchestrator', name: 'Orchestrator', extends: 'builtin:agent',
    availableTools: ['get_goal', 'update_goal', 'spawn_agent', 'read'], allowedAgents: ['reader'], skills: ['pim'],
  }));
  const data = await fetch(origin + '/api/config').then(response => response.json());
  assert.equal(data.pi.version, '1.7.0');
  assert.equal(typeof data.pi.catalog.probedAt, 'number');
  // The probe registers the workflow tools with the configured delegation targets and descriptions.
  const options = JSON.parse(await readFile(join(dir, 'options.json'), 'utf8'));
  assert.deepEqual(options.allowedAgents, ['reader']);
  assert.equal(options.descriptions.spawn_agent, fixtureGuidance.toolDescriptions.spawn_agent);
  // Workflow tools lead, and only bounded, path-free fields reach the browser.
  assert.deepEqual(data.tools.map(tool => tool.name), ['spawn_agent', 'read']);
  assert.deepEqual(data.tools[0], { name: 'spawn_agent', description: 'Delegate an assignment.',
    parameters: { type: 'object', required: ['kind'], properties: { kind: { type: 'string' } } }, guidelines: [],
    source: 'cli', scope: 'temporary', origin: 'top-level', workflow: true, grantedBy: ['orchestrator'] });
  assert.deepEqual(data.tools[1].guidelines, ['Use read instead of cat.']);
  assert.deepEqual(data.skills, [{ name: 'pim', description: 'iCloud PIM lookups.', invocation: '/skill:pim',
    source: 'auto', scope: 'user', origin: 'top-level', grantedBy: ['orchestrator'] }]);
  assert.equal(JSON.stringify(data).includes('/home/pi'), false);
});

test('the settings view prefers the live dispatcher configuration and formats model bindings', async t => {
  const configuration = { schemaVersion: 3, rootAgent: 'orchestrator', agents: [
    { id: 'orchestrator', name: 'Orchestrator', availableTools: ['get_goal', 'update_goal'],
      allowedAgents: ['reader'], model: { provider: 'acme', model: 'big' }, skills: ['demo'] },
    { id: 'reader', name: 'Reader', availableTools: ['get_goal'], allowedAgents: [] },
  ], runtime: { schemaVersion: 1, promptTimeoutMs: 0 }, guidance: {}, toolCatalogVersion: 'test-tools' };
  const { origin } = await setup(t, { enabled: () => true, agents: () => configuration });
  const data = await fetch(origin + '/api/config').then(response => response.json());
  assert.equal(data.toolCatalogVersion, 'test-tools');
  assert.equal(data.agents.find(agent => agent.id === 'orchestrator').model, 'acme/big');
  assert.deepEqual(data.agents.find(agent => agent.id === 'orchestrator').skills, ['demo']);
  assert.equal(data.agents.find(agent => agent.id === 'reader').model, null);
  assert.equal(data.agents.find(agent => agent.id === 'reader').skills, null);
});
