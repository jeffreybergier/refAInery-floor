// Runs only inside the Compose app service, never against host paths.
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).trim().split('\n')
  .map(line => { const fields = line.split(' '); return { path: fields[4], flags: fields[5].split(',') }; });
for (const path of ['/app', '/config-repo', '/sdk-archives']) {
  assert.ok(mounts.some(mount => mount.path === path && mount.flags.includes('ro')), `${path} must be read-only`);
}
for (const path of ['/storage-repo', '/workspace', '/app/node_modules', '/cache']) {
  assert.ok(mounts.some(mount => mount.path === path && mount.flags.includes('rw')));
}
assert.ok(!mounts.some(mount => ['/root', '/home', '/var/run/docker.sock'].includes(mount.path)));
await assert.rejects(access('/var/run/docker.sock'), { code: 'ENOENT' });
await access('/altivec/README.md');
assert.equal(process.env.ALTIVEC_SDK_ARCHIVE_DIR, '/sdk-archives');
assert.equal(process.env.REFAINERY_CACHE_DIR, '/cache');
assert.ok(!process.env.OPENROUTER_API_KEY);
assert.ok(!process.env.GITHUB_TOKEN);
assert.ok(!process.env.GH_TOKEN);
for (const tool of ['node', 'npm', 'gh', 'git', 'altivec-sdk']) {
  execFileSync('sh', ['-c', `command -v ${tool}`], { stdio: 'pipe' });
}
console.log('Container layout passed: read-only code/config/SDKs, writable storage/workspace, isolated disposable viewer cache, image dependencies, no home/socket mounts or service credentials.');
