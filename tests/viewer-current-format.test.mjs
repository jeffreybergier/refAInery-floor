import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Store } from '../source/backend/storage.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { enqueue, loadRun, loadCurrentRun } from '../source/backend/workflow.ts';
import { loadTimeline } from '../source/backend/timeline.ts';
import { TimelineIndex } from '../source/backend/timeline-index.ts';
import { createAppServer } from '../source/server.ts';
import { currentConfiguration, currentJsonlFixture } from './helpers/current-run.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-current-viewer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source'), cache = join(root, 'cache');
  await mkdir(source);
  return { root, source, cache, store: new Store(source) };
}

test('current runs have no legacy projection fields and pre-cutoff caches are discarded', async t => {
  const f = await setup(t), { flow } = await currentJsonlFixture(f.source);
  let index = await TimelineIndex.open(f.store, f.cache);
  const query = { level: 4, q: '', order: 'asc', limit: 100 };
  try {
    const first = await index.page(flow.state.runId, query);
    assert.equal(Object.hasOwn(first, 'legacy'), false);
    index.writer.exec('PRAGMA user_version = 5');
    index.close(); index = await TimelineIndex.open(f.store, f.cache);
    assert.equal(index.reader.prepare('SELECT count(*) AS count FROM runs').get().count, 0);
    const rebuilt = await index.page(flow.state.runId, query);
    assert.deepEqual(rebuilt, first);
    const path = f.store.path(flow.prefix, 'config/frozen.json'), original = await readFile(path);
    await writeFile(path, original.toString().replace('refainery-tools-v14', 'refainery-tools-v13'));
    await assert.rejects(index.page(flow.state.runId, query), { status: 422 });
    await assert.rejects(index.detail(flow.state.runId, 'item-1', first.revision), { status: 422 });
    await writeFile(path, original);
    assert.deepEqual(await index.page(flow.state.runId, query), first);
  } finally { index.close(); }
});
