import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, appendFile, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, names } from '../source/backend/storage.ts';
import { Journal, parseJournal, readJournal, changes, applyChanges, digest } from '../source/backend/journal.ts';
import { loadRun, loadProduction, queuedRequests } from '../source/backend/workflow.ts';
import { readSession, parseSession, validatePublication } from '../source/backend/sessions.ts';
import { createAppServer } from '../source/server.ts';
import { validateCheckpoint } from '../source/backend/validation.ts';
import { branchEntries, messageBlocks } from '../source/public/session.js';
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

test('runtime v2 freezes config once and reconstructs plans without checkpoint/document files', async t => {
  const { flow, store } = await jsonlFixture(await directory(t));
  await flow.beginTurn();
  for (let i = 0; i < 5; i++) await flow.action('orchestrator', flow.state.orchestrator.sessionId, `plan-${i}`, 'update_plan', { markdown: `# Plan ${i}` });
  const saved = await loadRun(store, flow.state.runId);
  assert.deepEqual(saved.state, flow.state); assert.equal(saved.history.length, 7);
  assert.equal(saved.documents.length, 5); assert.equal(saved.documents.find(document => document.path === saved.state.plan).text, '# Plan 4');
  for (const path of ['checkpoints', 'plans', 'handovers', 'inferences', 'exports']) assert.deepEqual(await names(store.path(flow.prefix, path)), []);
  const log = await readFile(store.path(flow.prefix, 'workflow.jsonl'), 'utf8');
  assert(!log.includes('"personalities"')); assert(!log.includes('"sdkVersion"'));
  await writeFile(store.path(flow.prefix, 'config/frozen.json'), JSON.stringify({ ...flow.state.configuration, id: 'changed' }));
  await assert.rejects(loadRun(store, flow.state.runId), /configuration changed/);
});

test('execution provenance supports native containers and historical sandbox records', async t => {
  for (const type of ['execution', 'sandbox']) {
    const { flow, store } = await jsonlFixture(await directory(t));
    const data = type === 'execution'
      ? { mode: 'shared-container', tools: 'pi-built-in', workspace: '/storage-repo/test/workspaces/request-test' }
      : { image: 'historical-image', network: 'none', workspace: '/old/workspace' };
    await flow.journal.append(type, data);
    const saved = await loadRun(store, flow.state.runId);
    assert.deepEqual(saved[type], data);
    assert.equal(saved[type === 'execution' ? 'sandbox' : 'execution'], null);
    await flow.journal.append(type === 'execution' ? 'sandbox' : 'execution', data);
    await assert.rejects(loadRun(store, flow.state.runId), /execution record/);
  }
});

test('control projections preserve session, assignment, receipt and decision identities', async t => {
  const { flow } = await jsonlFixture(await directory(t));
  await flow.beginTurn();
  await flow.action('orchestrator', flow.state.orchestrator.sessionId, 'assign', 'spawn_subagent', {
    personality: 'worker', model: 'default', title: 'Task', assignment: 'Original assignment', rationale: 'Proceed',
  });
  const previous = structuredClone(flow.state);
  for (const mutate of [
    state => { state.orchestrator.sessionId = 'different'; },
    state => { state.tasks[0].assignment = 'Changed assignment'; },
    state => { state.tasks.push(structuredClone(state.tasks[0])); },
    state => { state.decisions[0].summary = 'Rewritten history'; },
    state => { Object.values(state.receipts)[0].argsHash = '0'.repeat(64); },
  ]) {
    const next = structuredClone(previous); next.number++; mutate(next);
    assert.throws(() => validateCheckpoint(next, previous), /Changed|Duplicate|Lost/);
  }
});

test('unpublished partial native writes are invisible; published corruption is fatal', async t => {
  const { flow, store, session, publish, manager } = await jsonlFixture(await directory(t));
  const first = flow.publications.get('sessions/orchestrator.jsonl');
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

test('incomplete journal tail is explicit and blocks dispatch; complete invalid records fail closed', async t => {
  const { flow, store } = await jsonlFixture(await directory(t));
  await flow.beginTurn();
  await flow.action('orchestrator', flow.state.orchestrator.sessionId, 'finish', 'finish_request', { outcome: 'success', summary: 'Done', rationale: 'Verified' });
  await flow.endTurn();
  flow.state.orchestrator.transcript = { state: 'saved', path: 'sessions/orchestrator.jsonl', error: null };
  await flow.finishRequest();
  assert.deepEqual(await queuedRequests(store), []);
  const path = store.path(flow.prefix, 'workflow.jsonl');
  await appendFile(path, '{"sequence":');
  assert.equal((await loadRun(store, flow.state.runId)).journal.incomplete, true);
  await assert.rejects(queuedRequests(store), /recovery/);
  await appendFile(path, '\n');
  await assert.rejects(loadProduction(store));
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
  assert.deepEqual(branchEntries(native.entries, active).map(e => e.id), [userId, custom, active]);
  assert.equal(branchEntries(native.entries, active, true).length, 4);
  assert.throws(() => branchEntries(native.entries, 'missing'));
  assert(!manager.buildSessionProjection().messages.some(message => message.customType === 'refainery.probe'));
  assert.deepEqual(messageBlocks({ content: [{ type: 'text', text: 'Public' }, { type: 'thinking', thinking: 'Private' }] }).map(b => b.type), ['text']);
});

test('publication validation rejects truncated files, symlinks, malformed trees and pending messages', async t => {
  const { flow, store, session } = await jsonlFixture(await directory(t));
  const publication = flow.publications.get('sessions/orchestrator.jsonl');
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
  const url = `http://127.0.0.1:${server.address().port}/api/v2/sessions/${flow.state.runId}/${flow.state.orchestrator.sessionId}`;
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
