// The read-only settings view: exercised against the real server factory with
// a synthetic agent configuration root, a loopback listener, and no dispatch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test as it } from 'node:test';
import { createAppServer } from '../source/server.ts';
import { writeCatalog } from './helpers/catalog.mjs';

let configurationRoot;
let server;
let origin;
before(async () => {
  configurationRoot = await mkdtemp(join(tmpdir(), 'refainery-config-view-'));
  await writeCatalog(configurationRoot);
  // The factory captures the configuration root at call time, so build it here.
  server = createAppServer(undefined, configurationRoot);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve());
  server.closeAllConnections();
}));

let brokenServer;
let brokenOrigin;
before(async () => {
  brokenServer = createAppServer(undefined, join(tmpdir(), 'refainery-missing-config-root'));
  brokenServer.listen(0, '127.0.0.1');
  await once(brokenServer, 'listening');
  brokenOrigin = `http://127.0.0.1:${brokenServer.address().port}`;
});
after(() => new Promise((resolve, reject) => {
  brokenServer.close((error) => error ? reject(error) : resolve());
  brokenServer.closeAllConnections();
}));

// @relation(RF-SWT-FLOOR-146, scope=range_start, role=Test)
it('the settings view reports the active configuration without instructions or credentials', async () => {
  const response = await fetch(`${origin}/api/config`);
  assert.equal(response.status, 200);
  const config = await response.json();

  assert.equal(config.rootAgent, 'orchestrator', 'the active root must be reported');
  assert.equal(Array.isArray(config.agents), true);
  const byId = Object.fromEntries(config.agents.map(agent => [agent.id, agent]));
  assert.equal(byId.orchestrator.root, true, 'the root agent is eligible');
  // The fixture worker also declares the root tools, so eligibility is per agent grant.
  assert.equal(typeof byId.worker.root, 'boolean', 'every agent reports root eligibility');
  assert.deepEqual(byId.worker.availableTools, ['get_goal', 'update_goal', 'read', 'write', 'edit', 'bash'],
    'each agent reports its tool grant');
  assert.deepEqual(byId.orchestrator.allowedAgents, ['worker'], 'each agent reports its delegation grant');

  // With no host dispatch there is no probe: version and catalog stay null and no tool list is claimed.
  assert.equal(config.pi.version, null);
  assert.equal(config.pi.catalog, null);
  assert.equal(config.tools, null);
  assert.equal(Array.isArray(config.skills), true);
  for (const skill of config.skills) assert.ok(Array.isArray(skill.grantedBy));

  const body = JSON.stringify(config);
  assert.doesNotMatch(body, /Offline orchestrator fixture|Offline worker fixture/,
    'agent instructions must be omitted from the report');
  // The report carries only the declared settings fields: no instructions, prompts or credential slots.
  assert.deepEqual(Object.keys(config).sort(), ['agents', 'pi', 'rootAgent', 'skills', 'toolCatalogVersion', 'tools']);
  for (const agent of config.agents) {
    assert.deepEqual(Object.keys(agent).sort(),
      ['allowedAgents', 'availableTools', 'id', 'model', 'name', 'root', 'skills'],
      'each agent entry omits instructions and credentials');
  }
});
// @relation(RF-SWT-FLOOR-146, scope=range_end)

// @relation(RF-SWT-FLOOR-147, scope=range_start, role=Test)
it('a HEAD settings probe answers headers only and an unreadable configuration reports 503', async () => {
  const head = await fetch(`${origin}/api/config`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '', 'a HEAD probe must not start a host process or carry a body');

  const broken = await fetch(`${brokenOrigin}/api/config`);
  assert.equal(broken.status, 503, 'an unreadable configuration must not be replaced by defaults');
  assert.match((await broken.json()).error, /unavailable or invalid/);
});
// @relation(RF-SWT-FLOOR-147, scope=range_end)