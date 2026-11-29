import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, access, cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const invoke = (entry, mode, extra = '', { execution = 'host', config = resolve('tests/fixtures/config') } = {}) => {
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
    env: { ...process.env, REFAINERY_EXECUTION: execution, REFAINERY_CONFIG_DIR: config,
      REFAINERY_BIND: '127.0.0.1', REFAINERY_MODE: mode, OPENROUTER_API_KEY: 'fake', GITHUB_TOKEN: 'fake' },
    timeout: 15000,
  });
};

test('execution permission never changes roots in either backend', () => {
  for (const execution of ['host', 'sdk']) for (const mode of ['test', 'prod']) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { configRoot, storageRoot, workspaceRoot } from './source/environment.ts';
       console.log(JSON.stringify([configRoot, storageRoot, workspaceRoot]));`], {
      encoding: 'utf8', env: { PATH: process.env.PATH, REFAINERY_MODE: mode, REFAINERY_EXECUTION: execution },
    });
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), execution === 'host'
      ? ['../config', '../storage', '../workspace'].map(path => resolve(path)) : ['/config-repo', '/storage-repo', '/workspace']);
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

const viewerStub = 'import { EventEmitter } from "node:events"; export const createAppServer = () => Object.assign(new EventEmitter(), {listen() { queueMicrotask(() => this.emit("listening")); }, close() {}});';

test('test boot never constructs the registry refresher or activation listener', () => {
  const result = invoke('main', 'test', `
    if (url.endsWith('/source/backend/registry.ts')) return { format: 'module', shortCircuit: true,
      source: 'export class Registry { constructor() { throw Error("REGISTRY_REFRESH_REACHED"); } }' };
    if (url.endsWith('/source/backend/web-dispatch.ts')) return { format: 'module', shortCircuit: true,
      source: 'export class RequestDispatcher { enable() { throw Error("ENABLE_REACHED"); } stop() {} } export const listenForActivation = () => { throw Error("ACTIVATION_REACHED"); };' };
    if (url.endsWith('/source/server.ts')) return { format: 'module', shortCircuit: true,
      source: ${JSON.stringify(viewerStub)} };
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /execution disabled in test mode/);
});

test('legacy production does not discover models or initialize execution before credential hand-off', async t => {
  const config = await mkdtemp(join(tmpdir(), 'refainery-legacy-startup-'));
  t.after(() => rm(config, { recursive: true, force: true }));
  await cp('tests/fixtures/config', config, { recursive: true });
  await cp('examples/providers.json', join(config, 'providers.json'));
  const result = invoke('main', 'prod', `
    if (url.endsWith('/source/backend/registry.ts')) return { format: 'module', shortCircuit: true,
      source: 'export class Registry { constructor() { throw Error("REGISTRY_DISCOVERY_BEFORE_AUTHORIZATION"); } }' };
    if (url.endsWith('/source/backend/web-dispatch.ts')) return { format: 'module', shortCircuit: true,
      source: 'export class RequestDispatcher { enable() { throw Error("ENABLE_REACHED"); } stop() {} } export const listenForActivation = async () => ({ close() {} });' };
    if (url.endsWith('/source/server.ts')) return { format: 'module', shortCircuit: true,
      source: ${JSON.stringify(viewerStub)} };
  `, { execution: 'sdk', config });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /execution requires authorization/);
});

test('destructive interactive scripts are gone and checks use temporary storage', async () => {
  await assert.rejects(access('source/reset-test.ts'), { code: 'ENOENT' });
  await assert.rejects(access('tests/seed-timeline.mjs'), { code: 'ENOENT' });
  const check = await readFile('tests/check.sh', 'utf8');
  assert.match(check, /mktemp -d \/tmp\/refainery-check-/);
  assert.doesNotMatch(check, /\/storage-repo/);
});
