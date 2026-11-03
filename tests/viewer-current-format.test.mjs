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
import { jsonlFixture } from './helpers/jsonl.mjs';
import { currentConfiguration, currentJsonlFixture } from './helpers/current-run.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-current-viewer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source'), cache = join(root, 'cache');
  await mkdir(source);
  return { root, source, cache, store: new Store(source) };
}

for (const protocol of ['two-role', 'refainery-tools-v12', 'refainery-tools-v13']) {
  test(`all chat read routes reject ${protocol} without migration or source writes`, async t => {
    const f = await setup(t);
    let flow;
    if (protocol === 'two-role') ({ flow } = await jsonlFixture(f.source));
    else {
      const config = currentConfiguration(); config.toolCatalogVersion = protocol;
      for (const agent of config.agents) {
        agent.prompts.contextLimit = { text: '', tools: [] };
        agent.prompts.contextResume = { text: '', tools: [] };
      }
      flow = new AgentWorkflow(f.store, await enqueue(f.store, 'Old run', 'orchestrator'), config);
      await flow.save();
    }
    const run = flow.state.runId;
    // It is well-formed old data, not a corruption test. Non-chat legacy APIs
    // are deliberately outside this change's scope.
    assert.equal((await loadRun(f.store, run)).state.runId, run);
    const path = f.store.path(flow.prefix, 'workflow.jsonl'), before = await readFile(path);
    for (const read of [loadCurrentRun, loadTimeline]) {
      await assert.rejects(read(f.store, run), { status: 422, message: /Unsupported run format/ });
    }
    const index = await TimelineIndex.open(f.store, f.cache);
    try {
      await assert.rejects(index.page(run, { level: 4, q: '', order: 'asc', limit: 100 }), { status: 422 });
      assert.equal(index.reader.prepare('SELECT count(*) AS count FROM runs').get().count, 0);
    } finally { index.close(); }
    const server = createAppServer(undefined, f.store, 'test');
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      for (const suffix of ['', '/snapshot', '/timeline', `/records/item-1?revision=${'a'.repeat(64)}`]) {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/jobs/${run}${suffix}`);
        assert.equal(response.status, 422, suffix);
        assert.match((await response.json()).error, /requires storage v3 with refainery-tools-v14/);
      }
    } finally { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); }
    assert.deepEqual(await readFile(path), before);
  });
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
