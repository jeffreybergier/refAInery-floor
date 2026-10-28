import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, appendFile, symlink, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../source/backend/storage.ts';
import { archiveRun } from '../source/backend/archive.ts';
import { loadRun, loadProduction, queuedRequests, enqueue } from '../source/backend/workflow.ts';
import { workflowPresentation } from '../source/public/workflow.js';
import { jsonlFixture } from './helpers/jsonl.mjs';

async function fixture(t, interrupted = true) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await jsonlFixture(root);
  if (interrupted) {
    result.flow.state.status = 'interrupted';
    result.flow.state.phase = 'recovery-required';
    result.flow.state.failure = 'Stopped for test';
    await result.flow.save();
  }
  return result;
}

test('archive preserves interrupted history and unblocks fresh intake without replay', async t => {
  const { store, flow } = await fixture(t);
  const path = store.path(flow.prefix, 'workflow.jsonl');
  const before = await readFile(path, 'utf8');
  assert.equal((await loadRun(store, flow.state.runId)).metadata.isArchived, false);
  await assert.rejects(queuedRequests(store), /requires explicit recovery/);
  const result = await archiveRun(store, flow.state.runId);
  assert.equal(result.isArchived, true);
  assert.equal(await readFile(path, 'utf8'), before);
  await writeFile(store.path('runs', '.DS_Store'), 'Finder metadata');
  const saved = await loadProduction(store);
  assert.equal(saved.runs.length, 1);
  assert.equal(saved.runs[0].metadata.isArchived, true);
  assert.equal(saved.runs[0].checkpoints[0].status, 'interrupted');
  assert.match(workflowPresentation(saved).runs[0].title, /\(archived\)$/);
  assert.deepEqual(await queuedRequests(store), []);
  assert.deepEqual(await archiveRun(store, flow.state.runId), result);
  const fresh = await enqueue(store, 'Same request again');
  assert.notEqual(fresh.id, flow.state.requestId);
  assert.deepEqual((await queuedRequests(store)).map(r => r.id), [fresh.id]);
  await assert.rejects(lstat(store.path('.writer-lock')), { code: 'ENOENT' });
});

test('archive refuses active runs and existing writer locks', async t => {
  const { store, flow } = await fixture(t, false);
  await assert.rejects(archiveRun(store, flow.state.runId), /Active run/);
  await store.acquire();
  await assert.rejects(archiveRun(new Store(store.root), flow.state.runId), { code: 'EEXIST' });
  assert((await lstat(store.path('.writer-lock'))).isDirectory());
  await store.release();
  await assert.rejects(lstat(store.path(flow.prefix, 'metadata.json')), { code: 'ENOENT' });
});

test('archive refuses incomplete or corrupt journals and invalid run IDs', async t => {
  const { store, flow } = await fixture(t);
  for (const id of ['../escape', 'run-missing']) await assert.rejects(archiveRun(store, id));
  await writeFile(store.path('runs', 'unexpected'), 'Not a run');
  await assert.rejects(queuedRequests(store), /Invalid run directory/);
  await rm(store.path('runs', 'unexpected'));
  const path = store.path(flow.prefix, 'workflow.jsonl');
  const before = await readFile(path, 'utf8');
  await appendFile(path, '{');
  await assert.rejects(archiveRun(store, flow.state.runId), /Incomplete journal/);
  await writeFile(path, before.replace('checkpoint', 'corruption'));
  await assert.rejects(archiveRun(store, flow.state.runId), /Invalid workflow journal/);
});

test('invalid metadata, symlinks, and post-archive journal changes fail closed', async t => {
  const { store, flow } = await fixture(t);
  const path = store.path(flow.prefix, 'metadata.json');
  await archiveRun(store, flow.state.runId);
  const metadata = await readFile(path, 'utf8');
  for (const value of ['{', '{"isArchived":"true"}', metadata.replace('true', 'false')]) {
    await writeFile(path, value);
    await assert.rejects(queuedRequests(store));
  }
  await rm(path); await symlink(store.path('missing'), path);
  await assert.rejects(queuedRequests(store), /Invalid run metadata/);
  await rm(path); await writeFile(path, metadata);
  await flow.save();
  await assert.rejects(queuedRequests(store), /Archived run has active or changed history/);
});

test('archive publication is scoped; failure retains the writer lock', async t => {
  const { store, flow } = await fixture(t);
  const publisher = {
    async preflight() {},
    async publish(files, message) {
      assert.deepEqual(files, [{ path: `${flow.prefix}/metadata.json`, source: store.path(flow.prefix, 'metadata.json') }]);
      assert.match(message, /^chore\(storage\): archive /);
      throw new Error('Publication failed');
    },
  };
  await assert.rejects(archiveRun(store, flow.state.runId, publisher), /Publication failed/);
  assert((await lstat(store.path('.writer-lock'))).isDirectory());
  await assert.rejects(archiveRun(new Store(store.root), flow.state.runId), { code: 'EEXIST' });
});
