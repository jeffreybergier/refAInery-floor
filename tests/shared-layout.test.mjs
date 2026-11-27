import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, access } from 'node:fs/promises';
import { configRoot, storageRoot, workspaceRoot, modelConfiguration } from '../source/environment.ts';

const invoke = (entry, mode, extra = '') => {
  const script = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (url.endsWith('/source/backend/runner.ts')) return { format: 'module', shortCircuit: true,
        source: 'export const runOnce = () => { throw Error("RUNNER_REACHED"); };' };
      if (url.endsWith('/source/backend/archive.ts')) return { format: 'module', shortCircuit: true,
        source: 'export const archiveRun = () => { throw Error("ARCHIVE_REACHED"); };' };
      ${extra}
      return next(url, context);
    }});`;
  return spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(script)}`,
    `source/${entry}.ts`, ...(entry === 'archive-run' ? ['--run-id', 'run-fixture'] : entry === 'run-once' ? ['--prompt-stdin'] : [])], {
    encoding: 'utf8', input: 'Must not create a request',
    env: { ...process.env, REFAINERY_MODE: mode, OPENROUTER_API_KEY: 'fake', GITHUB_TOKEN: 'fake' },
    timeout: 15000,
  });
};

test('execution permission never changes shared roots', () => {
  assert.equal(configRoot, '/config-repo');
  assert.equal(storageRoot, '/storage-repo');
  assert.equal(workspaceRoot, '/workspace');
  for (const mode of ['test', 'prod']) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { configRoot, storageRoot, workspaceRoot } from './source/environment.ts';
       console.log(JSON.stringify([configRoot, storageRoot, workspaceRoot]));`], {
      encoding: 'utf8', env: { ...process.env, REFAINERY_MODE: mode },
    });
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), [configRoot, storageRoot, workspaceRoot]);
  }
});

test('direct test entry points reject mutation even with ambient keys', () => {
  for (const entry of ['run-once', 'archive-run']) {
    const result = invoke(entry, 'test');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /viewer-only/);
    assert.doesNotMatch(result.stderr, /RUNNER_REACHED|ARCHIVE_REACHED/);
  }
});

test('test boot never constructs the registry refresher or activation listener', () => {
  const result = invoke('main', 'test', `
    if (url.endsWith('/source/backend/registry.ts')) return { format: 'module', shortCircuit: true,
      source: 'export class Registry { constructor() { throw Error("REGISTRY_REFRESH_REACHED"); } }' };
    if (url.endsWith('/source/backend/web-dispatch.ts')) return { format: 'module', shortCircuit: true,
      source: 'export class RequestDispatcher { stop() {} } export const listenForActivation = () => { throw Error("ACTIVATION_REACHED"); };' };
    if (url.endsWith('/source/server.ts')) return { format: 'module', shortCircuit: true,
      source: 'export const createAppServer = () => ({ listen(port, host, ready) { ready(); }, close() {} });' };
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no automatic dispatch/);
});

test('production server wires registry publication without starting agent execution', async () => {
  const model = await modelConfiguration();
  const result = invoke('main', 'prod', `
    if (url.endsWith('/source/backend/registry.ts')) return { format: 'module', shortCircuit: true,
      source: 'export class Registry { constructor(store, source, fetcher, provider, publisher) { if (!["openrouter", "gufo"].includes(provider) || provider !== ${JSON.stringify(model.provider)} || publisher?.root !== "/storage-repo" || typeof publisher.publish !== "function") throw Error("MISSING_REGISTRY_PUBLISHER"); } async start() {} async stop() {} }' };
    if (url.endsWith('/source/backend/web-dispatch.ts')) return { format: 'module', shortCircuit: true,
      source: 'export class RequestDispatcher { stop() {} } export const listenForActivation = async () => ({ close() {} });' };
    if (url.endsWith('/source/server.ts')) return { format: 'module', shortCircuit: true,
      source: 'export const createAppServer = () => ({ listen(port, host, ready) { ready(); }, close() {} });' };
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no automatic dispatch/);
});

test('the UI defaults to a loopback-published port and can opt into a network bind', async () => {
  const compose = await readFile('compose.yaml', 'utf8');
  const lines = compose.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === 'ports:');
  assert.notEqual(start, -1, 'the service must publish its viewer port');
  const published = [];
  for (const line of lines.slice(start + 1)) {
    if (!/^\s{6,}- /.test(line)) break;
    published.push(line.trim().slice(2));
  }
  assert.equal(published.length, 1, 'exactly one published viewer port');
  assert.equal(published[0], '${REFAINERY_BIND:-127.0.0.1}:${REFAINERY_PORT:-8000}:8080');
  // The launcher changes the host binding, not the internal listen address.
  assert.match(await readFile('refinery.py', 'utf8'), /REFAINERY_PORT=str\(getattr\(args, "port", 8000\)\)/);
  // Inside the network namespace the listener must accept published traffic.
  assert.match(await readFile('source/main.ts', 'utf8'), /server\.listen\(8080, "0\.0\.0\.0"/);
});

test('destructive interactive scripts are gone and checks use temporary storage', async () => {
  await assert.rejects(access('source/reset-test.ts'), { code: 'ENOENT' });
  await assert.rejects(access('tests/seed-timeline.mjs'), { code: 'ENOENT' });
  const check = await readFile('tests/check.sh', 'utf8');
  assert.match(check, /mktemp -d \/tmp\/refainery-check-/);
  assert.doesNotMatch(check, /\/storage-repo/);
});
