import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-sdk-boot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'altivec-sdk'), `#!/bin/sh
printf '%s %s %s %s\\n' "$1" "$ALTIVEC_SDK_SHARED_DIR" "$ALTIVEC_SDK_PROJECT_DIR" "$ALTIVEC_SDK_ARCHIVE_DIR" >> "$BOOT_LOG"
if [ "$1" = "$FAIL_STEP" ]; then echo 'SDK archive missing or invalid' >&2; exit 27; fi
`, { mode: 0o700 });
  await writeFile(join(root, 'node'), '#!/bin/sh\nprintf "node %s\\n" "$*" >> "$BOOT_LOG"\n', { mode: 0o700 });
  return {
    start: fail => spawnSync('bash', ['scripts/start-app.sh'], { encoding: 'utf8',
      env: { ...process.env, PATH: `${root}:${process.env.PATH}`, BOOT_LOG: join(root, 'log'),
        FAIL_STEP: fail ?? '', ALTIVEC_SDK_SHARED_DIR: '/untrusted-home-copy',
        ALTIVEC_SDK_PROJECT_DIR: '/untrusted-project-copy', ALTIVEC_SDK_ARCHIVE_DIR: '/wrong' } }),
    log: () => readFile(join(root, 'log'), 'utf8'),
  };
}

test('every boot validates mounted archives, installs at runtime, then starts Node', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 2; i++) assert.equal(f.start().status, 0);
  assert.equal(await f.log(), ('preflight /sdk-archives /sdk-archives /sdk-archives\n' +
    'install /sdk-archives /sdk-archives /sdk-archives\nnode source/main.ts\n').repeat(2));
});

for (const step of ['preflight', 'install']) {
  test(`failed SDK ${step} exits nonzero without starting the server`, async t => {
    const f = await fixture(t), result = f.start(step);
    assert.equal(result.status, 27);
    assert.match(result.stderr, /SDK archive missing or invalid/);
    assert.doesNotMatch(await f.log(), /node /);
    if (step === 'preflight') assert.doesNotMatch(await f.log(), /install /);
  });
}

test('real Altivec preflight rejects missing or corrupt archives despite installed SDKs', {
  skip: !existsSync('/altivec/bin/altivec-sdk') && 'requires legacy Compose toolchain',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-sdk-missing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, ALTIVEC_SDK_SHARED_DIR: root,
    ALTIVEC_SDK_PROJECT_DIR: root, ALTIVEC_SDK_ARCHIVE_DIR: root };
  const missing = spawnSync('/altivec/bin/altivec-sdk', ['preflight'], { env, encoding: 'utf8' });
  assert.equal(missing.error, undefined);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /SDK archive missing/);
  await writeFile(join(root, 'MacOSX10.5.sdk.tar.xz'), 'not an SDK');
  const corrupt = spawnSync('/altivec/bin/altivec-sdk', ['preflight'], { env, encoding: 'utf8' });
  assert.notEqual(corrupt.status, 0);
  assert.match(corrupt.stderr, /SDK size mismatch/);
});

test('Compose gates startup health and has no persistent SDK install volumes', async () => {
  const compose = await readFile('compose.yaml', 'utf8');
  const dockerfile = await readFile('Dockerfile', 'utf8');
  assert.match(compose, /command: \["bash", "scripts\/start-app.sh"\]/);
  assert.match(compose, /healthcheck:/);
  assert.match(compose, /127\.0\.0\.1:8080/);
  assert.doesNotMatch(compose, /target:.*(?:\/osxcross|\/root)/);
  assert.match(dockerfile, /CMD \["bash", "scripts\/start-app.sh"\]/);
  assert.doesNotMatch(dockerfile, /RUN[^\n]*altivec-sdk.*install/);
});
