import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Registry } from '../source/backend/registry.ts';
import { GitPublisher } from '../source/backend/git-publisher.ts';
import { Store, names, readJSON } from '../source/backend/storage.ts';

const execute = promisify(execFile);
const source = 'https://openrouter.ai/api/v1/models';
const catalog = { data: [{ id: 'fixture', context_length: 64000,
  supported_parameters: ['tools'], pricing: { prompt: '0.000001', completion: '0.000002' } }] };
const fetcher = async () => Response.json(catalog);
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-registry-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = async (...args) => (await execute('git', ['-c', 'user.name=Strappy',
    '-c', 'user.email=strappy@jeffburg.com', ...args], { cwd: root })).stdout.trim();
  await git('init', '-b', 'main');
  await writeFile(join(root, 'README.md'), 'Fixture');
  await git('add', 'README.md'); await git('commit', '-m', 'chore: initialize fixture');
  const store = new Store(root), publisher = new GitPublisher(root);
  const snapshots = () => names(store.path('registry/snapshots'));
  const status = () => readJSON(store.path('registry/status.json'));
  return { root, git, store, publisher, snapshots, status };
}

test('every snapshot is committed before becoming current, without a run or unrelated staged files', async t => {
  const { root, git, store, publisher, snapshots, status } = await fixture(t);
  await writeFile(join(root, 'operator.txt'), 'Staged work'); await git('add', 'operator.txt');
  const staged = await git('diff', '--cached');
  await writeFile(join(root, 'README.md'), 'Unstaged work');
  const head = await git('rev-parse', 'HEAD');
  let previous = null, published = 0;
  const reg = new Registry(store, source, fetcher, 'openrouter', {
    preflight: () => publisher.preflight(),
    publish: async (files, message) => {
      // Recovery of an already committed cached snapshot is a no-op.
      const saved = await readJSON(files[0].source);
      if (saved.id !== previous) {
        assert.equal(reg.current?.id ?? null, previous);
        assert.equal((await git('ls-files', '--', files[0].path)), '');
        published++;
      }
      await publisher.publish(files, message);
      await git('cat-file', '-e', `HEAD:${files[0].path}`);
    },
  });
  await reg.refresh(); previous = reg.current.id;
  await reg.refresh();
  assert.notEqual(reg.current.id, previous);
  assert.equal(published, 2);
  assert.equal((await snapshots()).length, 2);
  assert.equal(await git('rev-list', '--count', `${head}..HEAD`), '2');
  assert.equal(await git('diff', '--cached'), staged);
  assert.equal(await readFile(join(root, 'README.md'), 'utf8'), 'Unstaged work');
  assert.equal((await status()).snapshotId, reg.current.id);
  assert.equal((await status()).error, null);
  assert.equal(await git('ls-files', 'registry/status.json'), '');
  assert.deepEqual(await names(store.path('runs')), []);
  assert.equal(await git('ls-files', '--others', '--exclude-standard', 'registry/snapshots'), '');
});

test('failed commits retain one pending file, never expose it, and recover before fetching more after restart', async t => {
  const { git, store, publisher, snapshots, status } = await fixture(t);
  let fail = false, calls = 0;
  const guarded = {
    preflight: () => publisher.preflight(),
    publish: async (files, message) => {
      if (fail && !(await git('ls-files', '--', files[0].path))) throw Error('Injected commit failure');
      await publisher.publish(files, message);
    },
  };
  const fetch = async () => { calls++; return fetcher(); };
  const reg = new Registry(store, source, fetch, 'openrouter', guarded);
  await reg.refresh(); const first = reg.current.id;
  fail = true; await reg.refresh();
  assert.equal(reg.current.id, first);
  assert.equal((await status()).snapshotId, first);
  assert.equal((await status()).error, 'registry-publication-failed');
  const pending = await git('ls-files', '--others', '--exclude-standard', 'registry/snapshots');
  assert.equal(pending.split('\n').length, 1);
  await reg.refresh();
  assert.equal(calls, 2); assert.equal((await snapshots()).length, 2);
  const restarted = new Registry(store, source, fetch, 'openrouter', guarded);
  await restarted.start(); t.after(() => restarted.stop());
  assert.equal(restarted.current, null);
  assert.equal((await status()).error, 'registry-publication-failed');
  assert.equal(calls, 2); assert.equal((await snapshots()).length, 2);
  fail = false; await restarted.refresh();
  await git('cat-file', '-e', `HEAD:${pending}`);
  assert.equal(calls, 3);
  assert.equal((await snapshots()).length, 3);
  assert.equal(await git('ls-files', '--others', '--exclude-standard', 'registry/snapshots'), '');
  assert.equal((await status()).snapshotId, restarted.current.id);
  assert.equal((await status()).error, null);
});

test('restart commits a saved snapshot before using it as an offline fallback', async t => {
  const { store, git, publisher, status } = await fixture(t);
  const legacy = new Registry(store, source, fetcher);
  await legacy.refresh();
  const pending = await git('ls-files', '--others', '--exclude-standard', 'registry/snapshots');
  const reg = new Registry(store, source, async () => { throw Error('offline'); }, 'openrouter', publisher);
  await reg.start(); t.after(() => reg.stop());
  assert.equal(reg.current.id, legacy.current.id);
  await git('cat-file', '-e', `HEAD:${pending}`);
  assert.equal((await status()).error, 'registry-refresh-failed');
});

test('Git preflight failure prevents fetching or saving a snapshot', async t => {
  const { store, status, snapshots } = await fixture(t);
  let called = false;
  const reg = new Registry(store, source, async () => { called = true; return fetcher(); }, 'openrouter', {
    preflight: async () => { throw Error('Repository unavailable'); },
    publish: async () => { throw Error('Must not reach publication'); },
  });
  await reg.refresh();
  assert.equal(called, false); assert.equal(reg.current, null);
  assert.deepEqual(await snapshots(), []);
  assert.equal((await status()).error, 'registry-publication-failed');
});

test('status persistence failure leaves the snapshot committed and recoverable', async t => {
  const { git, store, publisher, snapshots } = await fixture(t);
  const reg = new Registry(store, source, fetcher, 'openrouter', publisher);
  const replace = store.replaceIndex.bind(store);
  store.replaceIndex = async () => { throw Error('Status write failed'); };
  await assert.rejects(reg.refresh(), /Status write failed/);
  const [file] = await snapshots();
  await git('cat-file', '-e', `HEAD:registry/snapshots/${file}`);
  store.replaceIndex = replace;
  const restarted = new Registry(store, source, async () => { throw Error('offline'); }, 'openrouter', publisher);
  await restarted.start(); t.after(() => restarted.stop());
  assert.equal(restarted.current.id, reg.current.id);
});
