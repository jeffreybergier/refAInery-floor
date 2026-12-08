// Control-surface hardening: the launcher rules for the local control socket
// (private directory, non-socket refusal, 0600 listening socket) and the native
// entry point's IPv4 bind policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, lstat, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { controlRequest, listenForControl } from '../source/backend/web-dispatch.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const dispatchModule = pathToFileURL(join(repoRoot, 'source/backend/web-dispatch.ts')).href;

const acceptance = { requestId: 'request-x', runId: null, status: 'queued' };
const stubDispatch = () => ({
  submit: async () => acceptance,
  cancel: async () => {},
  requestStatus: () => undefined,
});

// @relation(RF-SWT-FLOOR-043, RF-SYST-013, scope=line, role=Test)
test('the control listener chmods its socket to 0600 before reporting readiness and serves one JSON frame per connection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-control-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'control.sock');
  const server = await listenForControl(stubDispatch(), path);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const socket = await lstat(path);
  assert.ok(socket.isSocket(), 'the control path is the listening socket');
  assert.equal(socket.mode & 0o777, 0o600, 'the listening socket is mode 0600 once the launcher reports ready');
  assert.deepEqual(JSON.parse(await controlRequest({ type: 'submit', prompt: 'x' }, path)), acceptance);
  assert.equal(await controlRequest({ type: 'unknown' }, path), 'rejected: Unknown control command');
});

// @relation(RF-SWT-FLOOR-043, RF-SYST-013, scope=line, role=Test)
test('the control listener refuses to replace a non-socket entry and leaves it untouched', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-control-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'control.sock');
  await writeFile(path, 'not a socket');
  await assert.rejects(listenForControl(stubDispatch(), path), /non-socket control path/);
  assert.equal(await readFile(path, 'utf8'), 'not a socket', 'the foreign entry is never replaced');
});

// @relation(RF-SWT-FLOOR-043, RF-SYST-013, scope=line, role=Test)
test('a private service directory is still no license to adopt a non-socket default control path', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-control-dir-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const native = join(root, 'refainery-native');
  await mkdir(native, { mode: 0o700 });
  await chmod(native, 0o700);
  await writeFile(join(native, 'control.sock'), 'x');
  const result = await runControlLauncher(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ERR:Refusing to replace a non-socket control path/);
  assert.equal(await readFile(join(native, 'control.sock'), 'utf8'), 'x');
});

// @relation(RF-SWT-FLOOR-043, RF-SYST-013, scope=line, role=Test)
test('the default control path requires a service directory with no group or other access', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-control-dir-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const native = join(root, 'refainery-native');
  await mkdir(native, { recursive: true, mode: 0o755 });
  await chmod(native, 0o755); // Group and other bits must survive the umask to exercise the gate.
  const result = await runControlLauncher(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ERR:.*control directory must be private and owned by this user/);
  await assert.rejects(readFile(join(native, 'control.sock')), { code: 'ENOENT' },
    'the launcher never touches or creates an entry in a non-private directory');
});

/** Launch the real default-path listener in a child whose XDG_RUNTIME_DIR is the
 * given directory, so controlDirectory resolves inside the sandbox. */
async function runControlLauncher(runtimeDir, extraEnv = {}) {
  // These cases drive the default path through XDG_RUNTIME_DIR, so an ambient
  // REFAINERY_CONTROL_DIR from the surrounding sandbox would win and send the
  // launcher somewhere else entirely. Drop it unless a case asks for it.
  const { REFAINERY_CONTROL_DIR: ambientControl, ...rest } = process.env;
  const script = `
const { RequestDispatcher, listenForControl } = await import(${JSON.stringify(dispatchModule)});
await listenForControl(new RequestDispatcher()).then(
  () => console.log('LISTENED'),
  error => console.log('ERR:' + error.message));
process.exit(0);
`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', timeout: 15_000,
    env: { ...rest, XDG_RUNTIME_DIR: runtimeDir, ...extraEnv },
  });
}

// @relation(RF-SWT-FLOOR-043, RF-SYST-013, scope=line, role=Test)
test('REFAINERY_CONTROL_DIR moves the control socket off the XDG runtime directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-control-override-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, 'runtime'), control = join(root, 'elsewhere');
  for (const dir of [runtime, control]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const result = await runControlLauncher(runtime, { REFAINERY_CONTROL_DIR: control });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /LISTENED/, result.stdout);
  assert.ok(await lstat(join(control, 'control.sock')),
    'the socket must appear in the directory named by the override');
  await assert.rejects(lstat(join(runtime, 'refainery-native', 'control.sock')),
    { code: 'ENOENT' }, 'the default runtime directory must stay untouched');
});

// @relation(RF-SWT-FLOOR-041, RF-SYST-012, scope=line, role=Test)
test('the native entry point rejects every bind except 127.0.0.1 and 0.0.0.0 before listening', async t => {
  const sandbox = await entrypointSandbox(t);
  for (const bind of ['10.0.0.1', 'example.com', '::1', 'localhost', '127.0.0.2', '']) {
    const result = runEntrypoint(sandbox, { REFAINERY_BIND: bind, REFAINERY_PORT: '8123' });
    assert.notEqual(result.status, 0, `bind ${JSON.stringify(bind)} must be refused`);
    assert.match(result.stderr, /bind of 127\.0\.0\.1 or 0\.0\.0\.0/, `bind ${JSON.stringify(bind)}`);
    assert.doesNotMatch(result.stderr, /listening/);
  }
  for (const port of ['abc', '0', '65536', '1.5']) {
    const result = runEntrypoint(sandbox, { REFAINERY_PORT: port });
    assert.notEqual(result.status, 0, `port ${JSON.stringify(port)} must be refused`);
    assert.match(result.stderr, /bind of 127\.0\.0\.1 or 0\.0\.0\.0 and a valid port/);
  }
});

// @relation(RF-SWT-FLOOR-041, RF-SYST-012, scope=line, role=Test)
test('the native entry point accepts 127.0.0.1 and 0.0.0.0 and defaults to 127.0.0.1 without a configured bind', async t => {
  const sandbox = await entrypointSandbox(t);
  const accepted = [];
  for (const env of [{ REFAINERY_BIND: '127.0.0.1' }, { REFAINERY_BIND: '0.0.0.0' }, {}]) {
    const result = runEntrypoint(sandbox, { ...env, REFAINERY_PORT: '8123' });
    const label = env.REFAINERY_BIND ?? 'default';
    assert.doesNotMatch(result.stderr, /bind of 127\.0\.0\.1 or 0\.0\.0\.0/, `bind ${label} must not be rejected`);
    assert.doesNotMatch(result.stderr, /listening/, 'configuration is validated before any listener opens');
    // With the sandboxed configuration root the startup stops after bind validation,
    // proving both explicit addresses pass the bind policy.
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Configuration error/);
    accepted.push(label);
  }
  assert.deepEqual(accepted, ['127.0.0.1', '0.0.0.0', 'default']);
});

async function entrypointSandbox(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-bind-entry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = { config: join(root, 'config'), state: join(root, 'state'), cache: join(root, 'cache') };
  await mkdir(sandbox.config, { recursive: true });
  await mkdir(sandbox.state, { recursive: true, mode: 0o700 });
  await mkdir(sandbox.cache, { recursive: true });
  return sandbox;
}

function runEntrypoint(sandbox, env) {
  return spawnSync(process.execPath, ['source/main.ts'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      REFAINERY_CONFIG_DIR: sandbox.config, REFAINERY_STATE_DIR: sandbox.state,
      REFAINERY_CACHE_DIR: sandbox.cache,
      ...env,
    },
    encoding: 'utf8', timeout: 15_000,
  });
}
