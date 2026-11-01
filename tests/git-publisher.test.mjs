import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile, chmod, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { GitPublisher } from '../source/backend/git-publisher.ts';
const execute = promisify(execFile);
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-git-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = async (...args) => (await execute('git', ['-c', 'user.name=Strappy', '-c', 'user.email=strappy@jeffburg.com', ...args], { cwd: root })).stdout.trim();
  await git('init', '-b', 'main');
  await writeFile(join(root, 'README.md'), 'Fixture\n');
  await writeFile(join(root, '.gitignore'), 'runs/\n');
  await git('add', 'README.md', '.gitignore'); await git('commit', '-m', 'chore: initialize fixture');
  const path = 'runs/run-fixture/workflow.jsonl';
  await mkdir(join(root, 'runs/run-fixture'), { recursive: true });
  await writeFile(join(root, path), '{"fixture":true}\n');
  const publisher = new GitPublisher(root);
  await publisher.preflight();
  return { root, git, publisher, path, files: [{ path, source: join(root, path) }] };
}

test('checkpoint Git commits use exact owned files and preserve unrelated index and working changes', async t => {
  const { root, git, publisher, files, path } = await fixture(t);
  await writeFile(join(root, 'staged.txt'), 'User staged work\n'); await git('add', 'staged.txt');
  await writeFile(join(root, 'README.md'), 'User unstaged work\n');
  await writeFile(join(root, 'runs/run-fixture/secret.txt'), 'Not a publication artifact');
  const staged = await git('diff', '--cached');
  await publisher.publish(files, 'chore(storage): fixture checkpoint');
  assert.equal(await git('show', '--format=', '--name-only', 'HEAD'), path);
  assert.equal(await git('diff', '--cached'), staged);
  assert.equal(await readFile(join(root, 'README.md'), 'utf8'), 'User unstaged work\n');
  assert.equal(await git('show', '-s', '--format=%an <%ae>|%cn <%ce>'), 'Strappy <strappy@jeffburg.com>|Strappy <strappy@jeffburg.com>');
  await assert.rejects(git('cat-file', '-e', 'HEAD:staged.txt'));
  await assert.rejects(git('cat-file', '-e', 'HEAD:runs/run-fixture/secret.txt'));
  const head = await git('rev-parse', 'HEAD');
  await publisher.publish(files, 'chore(storage): unchanged checkpoint');
  assert.equal(await git('rev-parse', 'HEAD'), head);
});

test('archive metadata is an allowed scoped Git publication', async t => {
  const { root, git, publisher } = await fixture(t);
  const path = 'runs/run-fixture/metadata.json';
  const source = join(root, path);
  await writeFile(source, JSON.stringify({ schemaVersion: 1, isArchived: true }));
  await publisher.publish([{ path, source }], 'chore(storage): archive fixture');
  assert.equal(await git('show', '--format=', '--name-only', 'HEAD'), path);
});

test('publisher never executes repository hooks or requires a signing credential', async t => {
  const { root, git, publisher, files } = await fixture(t);
  const hook = join(root, '.git/hooks/pre-commit');
  await writeFile(hook, '#!/bin/sh\ntouch should-not-exist\nexit 1\n'); await chmod(hook, 0o755);
  await git('config', 'commit.gpgSign', 'true');
  await publisher.publish(files, 'chore(storage): safe fixture checkpoint');
  await assert.rejects(readFile(join(root, 'should-not-exist')));
  assert.equal(await git('config', 'commit.gpgSign'), 'true');
});

test('publisher rejects managed operator staging, foreign files, source mismatch and symlinks', async t => {
  const { root, git, publisher, files, path } = await fixture(t);
  const head = await git('rev-parse', 'HEAD');
  await git('add', '-f', path);
  await assert.rejects(publisher.publish(files, 'chore: refuse staging'), /operator-staged/);
  await git('reset', '-q', 'HEAD', '--', path);
  await assert.rejects(publisher.publish([{ path: '../README.md', source: join(root, 'README.md') }], 'chore: refuse escape'), /Forbidden/);
  await assert.rejects(publisher.publish([{ path, source: join(root, 'README.md') }], 'chore: refuse mismatch'), /mismatch/);
  await rm(files[0].source); await symlink(join(root, 'README.md'), files[0].source);
  await assert.rejects(publisher.publish(files, 'chore: refuse symlink'), /mismatch/);
  assert.equal(await git('rev-parse', 'HEAD'), head);
});

test('uncertain publisher lock blocks publication without deleting another owner lock', async t => {
  const { root, publisher, files } = await fixture(t);
  const lock = join(root, '.git/refainery-publisher-lock');
  await mkdir(lock); await writeFile(join(lock, 'owner'), 'prior writer');
  await assert.rejects(new GitPublisher(root, 20).publish(files, 'chore: blocked'), /lock is busy/);
  assert.equal(await readFile(join(lock, 'owner'), 'utf8'), 'prior writer');
});

test('registry and checkpoint commits serialize across processes and preserve operator staging', async t => {
  const { root, git, publisher, files } = await fixture(t);
  await writeFile(join(root, 'operator.txt'), 'staged'); await git('add', 'operator.txt');
  const staged = await git('diff', '--cached');
  const snapshot = 'registry/snapshots/catalog-fixture.json';
  await mkdir(join(root, 'registry/snapshots'), { recursive: true });
  await writeFile(join(root, snapshot), '{}');
  const head = await git('rev-parse', 'HEAD');
  const lock = join(root, '.git/refainery-publisher-lock');
  await mkdir(lock);
  const code = `import { GitPublisher } from ${JSON.stringify(new URL('../source/backend/git-publisher.ts', import.meta.url).href)};
    const root = process.argv[1], path = process.argv[2];
    await new GitPublisher(root).publish([{ path, source: root + '/' + path }], 'chore(registry): fixture');`;
  const registry = execute(process.execPath, ['--input-type=module', '-e', code, root, snapshot]);
  const checkpoint = publisher.publish(files, 'chore(storage): checkpoint');
  // Both processes must wait rather than failing on ordinary contention.
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(await git('rev-parse', 'HEAD'), head);
  await rm(lock, { recursive: true });
  await Promise.all([registry, checkpoint]);
  assert.equal(await git('rev-list', '--count', `${head}..HEAD`), '2');
  assert.equal(await git('diff', '--cached'), staged);
  await git('cat-file', '-e', `HEAD:${snapshot}`);
  await git('cat-file', '-e', `HEAD:${files[0].path}`);
  await assert.rejects(readFile(join(lock, 'owner')), { code: 'ENOENT' });
});

test('Git preflight rejects missing repository and detached HEAD', async t => {
  const { root, git, publisher } = await fixture(t);
  await git('checkout', '--detach');
  await assert.rejects(publisher.preflight());
  await assert.rejects(new GitPublisher(join(root, 'runs')).preflight(), /mismatch/);
});
