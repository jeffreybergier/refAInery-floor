import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, appendFile, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, names } from '../source/backend/storage.ts';
import { Journal, parseJournal, readJournal, changes, applyChanges, digest } from '../source/backend/journal.ts';
import { loadRun } from '../source/backend/workflow.ts';
import { readSession, parseSession, validatePublication } from '../source/backend/sessions.ts';
import { createAppServer } from '../source/server.ts';
import { jsonlFixture, assistant } from './helpers/jsonl.mjs';
async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-journal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('journal serializes concurrent appends, captures data and frames only on LF', async t => {
  const store = new Store(await directory(t)), journal = new Journal(store, 'runs/run-test');
  const original = { text: 'LF\nCR\rUnicode\u2028separator\u2029data' };
  const first = journal.append('document', original); original.text = 'mutated';
  await Promise.all([first, ...Array.from({ length: 30 }, (_, index) => journal.append('document', { index }))]);
  const text = await readFile(store.path('runs/run-test/workflow.jsonl'), 'utf8');
  const parsed = parseJournal(text);
  assert.equal(parsed.entries.length, 31); assert.equal(parsed.incomplete, false);
  assert.match(parsed.entries[0].data.text, /Unicode\u2028separator\u2029data/);
  assert.deepEqual(parsed.entries.slice(1).map(e => e.data.index), Array.from({ length: 30 }, (_, i) => i));
  assert.equal(parseJournal(text + '{"schemaVersion":').incomplete, true);
  const withoutLastMarker = text.split('\n').slice(0, -2).join('\n') + '\n';
  assert.equal(parseJournal(withoutLastMarker).entries.length, 30);
  assert.equal(parseJournal(withoutLastMarker).incomplete, true);
  for (const bad of [text + '{}\n', text + '\n', text.replace('separator', 'changed'), text.split('\n').slice(1).join('\n')]) {
    assert.throws(() => parseJournal(bad));
  }
});

test('checkpoint deltas append only changes, preserve originals and reject unsafe paths', () => {
  const before = { tasks: [{ id: 'one', status: 'running' }], receipts: {} };
  const after = { tasks: [{ id: 'one', status: 'done' }, { id: 'two' }], receipts: { 'session:call': { saved: true } } };
  const delta = changes(before, after);
  assert.deepEqual(applyChanges(before, delta), after);
  assert.equal(before.tasks[0].status, 'running');
  assert(!JSON.stringify(delta).includes('"one"'));
  assert.deepEqual(changes(after, after), []);
  for (const path of [['__proto__'], ['constructor'], ['receipts', 'prototype'], ['missing', 'nested'], ['tasks', '99']]) {
    assert.throws(() => applyChanges(before, [{ path, value: {} }]));
  }
  assert.equal({}.polluted, undefined);
});

test('journal write failure poisons all later writes instead of continuing with a gap', async t => {
  const store = new Store(await directory(t)), journal = new Journal(store, 'runs/run-test');
  await journal.append('document', { first: true });
  await rm(store.path(journal.path)); await mkdir(store.path(journal.path));
  await assert.rejects(journal.append('document', { second: true }));
  await assert.rejects(journal.append('document', { third: true }), /degraded/);
});

test('execution provenance records the shared container exactly once', async t => {
  const { flow, store } = await jsonlFixture(await directory(t));
  const data = { mode: 'shared-container', tools: 'pi-built-in', workspace: '/storage-repo/test/workspaces/request-test' };
  await flow.journal.append('execution', data);
  const saved = await loadRun(store, flow.state.runId);
  assert.deepEqual(saved.execution, data);
  await flow.journal.append('execution', data);
  await assert.rejects(loadRun(store, flow.state.runId), /execution record/);
});

test('unpublished partial native writes are invisible; published corruption is fatal', async t => {
  const { flow, store, session, publish, manager } = await jsonlFixture(await directory(t));
  const first = flow.publications.get('sessions/agent-001-001.jsonl');
  manager.appendMessage(assistant('Completed response'));
  assert.equal((await readSession(store, flow.prefix, first)).entries.length, 1);
  await publish();
  const second = flow.publications.get(first.path);
  await appendFile(session.sessionFile, '{"type":"message"');
  assert.equal((await loadRun(store, flow.state.runId)).sessions[0].entries, 2);
  assert.equal((await readSession(store, flow.prefix, second)).entries.length, 2);
  const text = await readFile(session.sessionFile, 'utf8');
  await writeFile(session.sessionFile, text.replace('Completed response', 'Corrupted response'));
  await assert.rejects(loadRun(store, flow.state.runId), /Changed published session/);
});

test('native full-tree history retains abandoned branches and opaque custom entries', async t => {
  const { flow, store, manager, userId, publish } = await jsonlFixture(await directory(t));
  const abandoned = manager.appendMessage(assistant('Abandoned answer'));
  await publish();
  manager.branch(userId);
  const custom = manager.appendCustomEntry('refainery.probe', { marker: true });
  const active = manager.appendMessage(assistant('Active answer'));
  const publication = await publish();
  const native = await readSession(store, flow.prefix, publication);
  assert(native.entries.some(e => e.id === abandoned));
  assert.equal(native.entries.length, 4);
  assert.equal(native.entries.find(entry => entry.id === custom).parentId, userId);
  assert.equal(native.entries.find(entry => entry.id === active).parentId, custom);
  assert.equal(publication.leafId, active);
  assert(!manager.buildSessionProjection().messages.some(message => message.customType === 'refainery.probe'));
});

test('publication validation rejects truncated files, symlinks, malformed trees and pending messages', async t => {
  const { flow, store, session } = await jsonlFixture(await directory(t));
  const publication = flow.publications.get('sessions/agent-001-001.jsonl');
  for (const value of [{ ...publication, bytes: -1 }, { ...publication, path: '../secret.jsonl' }, { ...publication, sha256: 'bad' }]) assert.throws(() => validatePublication(value));
  await writeFile(session.sessionFile, '');
  await assert.rejects(readSession(store, flow.prefix, publication), /Truncated/);
  await rm(session.sessionFile); await symlink('/etc/passwd', session.sessionFile);
  await assert.rejects(readSession(store, flow.prefix, publication), /location/);
  const header = { type: 'session', version: 3, id: publication.sessionId };
  const message = { type: 'message', id: 'entry', parentId: null, timestamp: new Date().toISOString(), message: assistant('Text') };
  const text = records => records.map(JSON.stringify).join('\n') + '\n';
  for (const entry of [{ ...message, parentId: 'missing' }, { ...message, message: assistant('Partial', 'pending') }]) {
    assert.throws(() => parseSession(text([header, entry]), { ...publication, entries: 1, leafId: 'entry' }));
  }
  assert.throws(() => parseSession(text([header, message, message]), { ...publication, entries: 2, leafId: 'entry' }));
});

test('HTTP pagination is bounded and revision-pinned while a live session grows', async t => {
  const { flow, store, manager, publish } = await jsonlFixture(await directory(t));
  for (let i = 0; i < 205; i++) manager.appendMessage(assistant(`Message ${i}`));
  await publish();
  const server = createAppServer(undefined, store, 'test');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}/api/v2/sessions/${flow.state.runId}/${flow.state.agents[0].sessions[0].sessionId}`;
  const first = await (await fetch(url)).json();
  assert.equal(first.entries.length, 100); assert.equal(first.nextOffset, 100);
  const second = await (await fetch(`${url}?offset=100&revision=${first.publication.sha256}`)).json();
  assert.equal(second.entries.length, 100); assert.equal(second.nextOffset, 200);
  const third = await (await fetch(`${url}?offset=200&revision=${first.publication.sha256}`)).json();
  assert.equal(third.entries.length, 6); assert.equal(third.nextOffset, null);
  manager.appendMessage(assistant('New saved progress')); await publish();
  assert.equal((await fetch(`${url}?offset=100&revision=${first.publication.sha256}`)).status, 409);
  const next = await (await fetch(`${url}?offset=206`)).json();
  assert.equal(next.entries.length, 1); assert.equal(next.entries[0].message.content[0].text, 'New saved progress');
});
