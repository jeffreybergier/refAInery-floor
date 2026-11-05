import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { RequestQueue, readQueue } from '../source/backend/request-queue.ts';
import { Store } from '../source/backend/storage.ts';
import { GitPublisher } from '../source/backend/git-publisher.ts';

async function fixture(t, publisher) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-queue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root); await store.acquire();
  let failures = 0;
  const queue = new RequestQueue(store, publisher, () => failures++);
  await queue.open();
  return { root, store, queue, get failures() { return failures; } };
}
const submission = { prompt: 'An immutable goal.\n', rootAgent: 'worker', source: 'web', sourceRequestId: 'same' };

test('concurrent idempotent submissions share one durable identity and changed work conflicts', async t => {
  const f = await fixture(t);
  const items = await Promise.all(Array.from({ length: 15 }, () => f.queue.submit(submission)));
  assert.equal(new Set(items.map(i => i.request.id)).size, 1);
  assert.equal((await readQueue(f.store)).length, 1);
  assert.equal(items[0].request.priority, 'user-initiated');
  for (const changed of [{ prompt: 'different' }, { rootAgent: 'other' }, { priority: 'background' }]) {
    await assert.rejects(f.queue.submit({ ...submission, ...changed }), /different work/);
  }
  const otherSource = await f.queue.submit({ ...submission, source: 'cli' });
  assert.notEqual(otherSource.request.id, items[0].request.id);
  await f.queue.transition(items[0].request.id, 'starting');
  await assert.rejects(f.queue.transition(items[0].request.id, 'running'), /run identity/);
  await f.queue.transition(items[0].request.id, 'running', 'run-example');
  await assert.rejects(f.queue.transition(items[0].request.id, 'completed', 'run-changed'), /run identity/);
  await f.queue.transition(items[0].request.id, 'completed');
  const reopened = new RequestQueue(f.store); await reopened.open();
  assert.equal((await reopened.submit(submission)).status, 'completed');
  await assert.rejects(reopened.transition(items[0].request.id, 'starting'), /transition/);
  assert.equal(f.failures, 0);
});

test('incomplete/tampered journals and changed immutable requests fail closed without repair', async t => {
  const f = await fixture(t); const item = await f.queue.submit(submission);
  const path = f.store.path('queue/workflow.jsonl'); const original = await readFile(path, 'utf8');
  for (const value of [original + '{', original.split('\n').slice(0, 1).join('\n') + '\n', original.replace('intake', 'changed')]) {
    await writeFile(path, value);
    await assert.rejects(readQueue(f.store));
    await assert.rejects(new RequestQueue(f.store).open());
    assert.equal(await readFile(path, 'utf8'), value);
  }
  await writeFile(path, original);
  const request = f.store.path(`requests/${item.request.id}.json`);
  await writeFile(request, JSON.stringify({ ...item.request, prompt: 'changed without authorization' }));
  await assert.rejects(readQueue(f.store), /Changed queue request/);
});

test('failed publication never acknowledges and degrades admission; explicit reopen republishes before use', async t => {
  const publisher = { publish: async () => { throw new Error('disk publication unavailable'); } };
  const f = await fixture(t, publisher);
  await assert.rejects(f.queue.submit(submission), /publication unavailable/);
  assert.equal(f.failures, 1); assert.equal(f.queue.degraded, true);
  await assert.rejects(f.queue.submit({ ...submission, sourceRequestId: 'another' }), /halted/);
  assert.equal((await readQueue(f.store)).length, 1); // durable but unacknowledged
  const published = [];
  const recovered = new RequestQueue(f.store, { publish: async files => published.push(files.map(f => f.path)) });
  await recovered.open(); assert.equal(published.length, 1);
  const retry = await recovered.submit(submission);
  assert.equal(published.length, 1); assert.equal(retry.status, 'queued');
  assert.deepEqual(published[0].sort(), ['queue/workflow.jsonl', `requests/${retry.request.id}.json`].sort());
});

test('scoped local Git publication commits intake before acknowledgment and preserves unrelated staged changes', async t => {
  const f = await fixture(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Strappy', '-c', 'user.email=strappy@jeffburg.com', ...args], { cwd: f.root, encoding: 'utf8' }).trim();
  git('init', '-q'); git('commit', '--allow-empty', '-qm', 'test: initialize fixture');
  await writeFile(join(f.root, 'unrelated'), 'operator change'); git('add', 'unrelated');
  const queue = new RequestQueue(f.store, new GitPublisher(f.root)); await queue.open();
  const item = await queue.submit(submission);
  assert.equal(JSON.parse(git('show', `HEAD:requests/${item.request.id}.json`)).prompt, submission.prompt);
  assert(git('show', 'HEAD:queue/workflow.jsonl').includes('intake'));
  assert.equal(git('diff', '--cached', '--name-only'), 'unrelated');
  await queue.transition(item.request.id, 'starting');
  await queue.transition(item.request.id, 'interrupted');
  assert(git('show', 'HEAD:queue/workflow.jsonl').includes('interrupted'));
  assert.equal(git('diff', '--cached', '--name-only'), 'unrelated');
});
