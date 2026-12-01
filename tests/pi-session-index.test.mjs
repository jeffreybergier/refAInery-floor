import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiSessionIndex } from '../source/backend/pi-session-index.ts';
import { createAppServer } from '../source/server.ts';
import { entry, header, jsonl, message, piSessionsFixture, transcriptEntries } from './helpers/pi-sessions.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-sessions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, ...await piSessionsFixture(root) };
}

const byId = (sessions, id) => sessions.find(item => item.sessionId === id);
const activity = { tier: 3, errors: true, order: 'asc' };

test('indexes native sessions, pins branch snapshots, and projects unknown records as activity', async t => {
  const f = await fixture(t), index = new PiSessionIndex(f.sessions, f.cache);
  t.after(() => index.close());
  const original = await readFile(f.managed, 'utf8');
  const [sessions, concurrent] = await Promise.all([index.list(), index.list()]);
  assert.deepEqual(sessions, concurrent);
  assert.equal(sessions.length, 2);
  const managed = byId(sessions, 'managed');
  assert.equal(managed.title, 'Managed conversation');
  assert.equal(managed.managed.runId, 'run-test');
  assert.equal(byId(sessions, 'desktop').title, 'Desktop conversation');
  assert.equal(byId(sessions, 'desktop').managed, null);
  const latest = await index.detail(managed.key, null, 0, activity);
  assert.deepEqual(latest.summary, managed);
  assert.deepEqual(latest.tips.map(item => item.id), ['old', 'new']);
  assert.equal(latest.tip, latest.latest);
  assert.deepEqual(latest.entries.map(item => item.kind), ['activity', 'goal', 'activity', 'answer']);
  assert.deepEqual(JSON.parse(latest.entries[2].body[0].text), entry('unexpected_new_type', 'next', 'ask', { futureField: 'Keep me verbatim' }));
  const alternate = await index.detail(managed.key, latest.tips[0].line, 0, activity);
  assert.deepEqual(alternate.entries.map(item => item.kind), ['activity', 'goal', 'answer']);
  assert.match(alternate.entries.at(-1).body[0].html, /Alternative reply/);
  await assert.rejects(index.detail(managed.key, 100, 0, activity), { status: 400 });
  assert.equal(await readFile(f.managed, 'utf8'), original);

  const appended = jsonl(...Array.from({ length: 55 }, (_, i) => message('assistant', `a${i}`, i ? `a${i - 1}` : 'new', `Text ${i}`)));
  const pending = jsonl(entry('session_info', 'final-name', 'a54', { name: 'Renamed session' }));
  await appendFile(f.managed, appended + pending.slice(0, -1));
  assert.equal(byId(await index.list(), 'managed').title, 'Managed conversation');
  const page = await index.detail(managed.key, null, 0, activity);
  assert.equal(page.entries.length, 50);
  assert.equal(page.nextOffset, 50);
  assert.match((await index.detail(managed.key, page.tip, page.nextOffset, activity)).entries.at(-1).body[0].html, /Text 54/);
  await appendFile(f.managed, '\nINVALID\n');
  assert.equal(byId(await index.list(), 'managed').title, 'Renamed session');
  assert.equal((await index.detail(managed.key, null, 0, activity)).unreadable, 1);
  assert.deepEqual((await index.detail(managed.key, latest.tip, 0, activity)).entries, latest.entries);
  await index.close();
  assert.equal((await stat(join(f.cache, 'pi-sessions-v2.sqlite'))).mode & 0o777, 0o600);
  assert.match(byId(sessions, 'managed').revision, /:/);
  await rm(join(f.cache, 'pi-sessions-v2.sqlite'));
  assert.equal(byId(await index.list(), 'managed').title, 'Renamed session');
});

test('refresh notices replacements and deletions and skips symlinks and non-sessions', async t => {
  const f = await fixture(t), index = new PiSessionIndex(f.sessions, f.cache);
  t.after(() => index.close());
  const key = byId(await index.list(), 'desktop').key;
  await writeFile(join(f.directory, 'replace'), jsonl({ ...header('desktop'), version: 1 },
    { type: 'message', message: { role: 'user', content: 'Legacy linear entry' } }));
  await rename(join(f.directory, 'replace'), f.desktop);
  assert.equal(byId(await index.list(), 'desktop').title, 'Legacy linear entry');
  const legacy = await index.detail(key, null, 0, activity);
  assert.equal(legacy.tip, null);
  assert.match(legacy.entries[0].body[0].html, /Legacy linear entry/);
  await rm(f.desktop);
  await writeFile(join(f.root, 'other.jsonl'), jsonl(header('off-root')));
  await symlink(join(f.root, 'other.jsonl'), f.desktop);
  await assert.rejects(index.detail(key, null, 0, activity), { status: 404 });
  const hidden = join(f.root, 'elsewhere');
  await mkdir(hidden);
  await writeFile(join(hidden, 'off-root.jsonl'), jsonl(header('off-root')));
  await symlink(hidden, join(f.sessions, '--elsewhere--'));
  await writeFile(join(f.directory, 'broken.jsonl'), 'not a session\n');
  await writeFile(join(f.sessions, 'flat.jsonl'), jsonl(header('custom-root')));
  assert.deepEqual((await index.list()).map(item => item.sessionId).sort(), ['custom-root', 'managed']);
});

async function listen(t, server, bind = '127.0.0.1') {
  server.listen(0, bind);
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  return { port, origin: `http://127.0.0.1:${port}` };
}

function status(port, path, headers, localAddress) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers, localAddress }, response => {
      response.resume(); resolve(response.statusCode);
    });
    req.on('error', reject); req.end();
  });
}

test('HTTP projects cumulative tiers without leaking other parts of mixed Pi records', async t => {
  const f = await fixture(t);
  const [mixed, ...rest] = transcriptEntries();
  const orphan = { ...rest.at(-1), id: 'orphan', parentId: 'old' };
  await appendFile(f.managed, jsonl(orphan, mixed, ...rest) + 'invalid\n');
  const { origin } = await listen(t, createAppServer(undefined, undefined, f.cache, f.sessions));
  const { sessions } = await fetch(origin + '/api/pi-sessions').then(r => r.json());
  const managed = `${origin}/api/pi-sessions/${byId(sessions, 'managed').key}`;
  const desktop = `${origin}/api/pi-sessions/${byId(sessions, 'desktop').key}`;
  const view = (query, base = managed) => fetch(`${base}?${query}`).then(async r => {
    assert.equal(r.status, 200);
    const raw = await r.text();
    return { raw, ...JSON.parse(raw) };
  });
  const first = await view('tier=1&errors=0');
  assert.deepEqual(first.entries.map(card => card.kind), ['goal', 'report']);
  assert.equal(first.unreadable, 0);
  assert.equal(first.entries.at(-1).context, 'blocked');
  assert.match(first.entries.at(-1).body[0].html, /<strong>saved report<\/strong>/);
  assert.doesNotMatch(first.raw, /Formatted reply|inline code|System scaffolding|Harness guidance|Unsubmitted draft|failure output|Report was rejected|Thinking|unexpected_new_type|Accepted report tool output/);
  const orphanTip = first.tips.find(item => item.id === 'orphan');
  assert.deepEqual((await view(`tier=1&errors=0&tip=${orphanTip.line}`)).entries.map(card => card.kind), ['goal']);

  const withErrors = await view('tier=1&errors=1');
  assert.equal(withErrors.unreadable, 1);
  assert.deepEqual(withErrors.entries.filter(card => card.failed).map(card => card.title),
    ['Nested tool failed', 'Harness failure', 'Response failed', 'Tool failed', 'Goal report']);
  assert.match(withErrors.raw, /Report was rejected/);
  assert.doesNotMatch(withErrors.raw, /Partial answer|Thinking before failure|Nested arguments|Successful tool output|Unsubmitted draft/);

  const conversation = await view('tier=2&errors=0');
  assert.deepEqual(conversation.entries.map(card => card.kind), ['goal', 'answer', 'answer', 'prompt', 'answer', 'report']);
  assert.match(conversation.raw, /<code>inline code<\/code>/);
  assert.doesNotMatch(conversation.raw, /Activity arguments|Harness guidance|Thinking|Response failed/);
  const markup = conversation.entries[2].body[0].html;
  assert.match(markup, /<h5>Answer notes<\/h5>/);
  assert.match(markup, /<strong>Formatted reply<\/strong>/);
  assert.match(markup, /href="https:\/\/example.org" target="_blank" rel="noopener noreferrer"/);
  assert.match(markup, /transcript-align-right/);
  assert.doesNotMatch(markup, /<img|tracker.gif|href="\/api\/pi-sessions| style=/);
  assert.match(conversation.entries[0].body[0].html, /&lt;script&gt;/);

  const activityPage = await view('tier=3&errors=0');
  assert.match(activityPage.raw, /Activity arguments/);
  assert.match(activityPage.raw, /System scaffolding/);
  assert.match(activityPage.raw, /Harness guidance/);
  assert.match(activityPage.raw, /Successful tool output/);
  assert.match(activityPage.raw, /Report was rejected/);
  assert.doesNotMatch(activityPage.raw, /opaque-signature|Thinking with|Thinking before failure/);
  const full = await view('tier=4&order=desc');
  const mixedLine = full.entries.find(card => card.context === 'fixture_tool' && card.kind === 'call').line;
  assert.deepEqual(full.entries.filter(card => card.line === mixedLine).map(card => card.kind), ['thinking', 'answer', 'call', 'thinking']);
  assert.match(full.raw, /<em>emphasis<\/em>/);
  assert.match(full.raw, /Thinking was redacted/);
  assert.doesNotMatch(full.raw, /opaque-signature|do-not-display-redacted-text/);
  assert.ok(full.entries.every(({ line }, i) => !i || line <= full.entries[i - 1].line));
  assert.equal(full.entries[0].kind, 'report');

  const unmanaged = await view('tier=1&errors=1', desktop);
  assert.deepEqual(unmanaged.entries, []);
  assert.doesNotMatch(unmanaged.raw, /Desktop conversation/);
  assert.equal((await view('tier=2', desktop)).entries[0].kind, 'prompt');
});

test('pagination applies filters and order first and pins a live branch in both orders', async t => {
  const f = await fixture(t), index = new PiSessionIndex(f.sessions, f.cache);
  t.after(() => index.close());
  const records = Array.from({ length: 52 }, (_, i) => [
    entry('model_change', `model-${i}`, i ? `reply-${i - 1}` : 'new', { provider: 'fixture', modelId: 'skipped' }),
    message('assistant', `reply-${i}`, `model-${i}`, `Paged reply ${i}`),
  ]).flat();
  await appendFile(f.managed, jsonl(...records));
  const key = byId(await index.list(), 'managed').key;
  const asc = { tier: 2, order: 'asc', errors: false }, desc = { ...asc, order: 'desc' };
  const oldest = await index.detail(key, null, 0, asc);
  const newest = await index.detail(key, null, 0, desc);
  assert.equal(oldest.entries[0].kind, 'goal');
  assert.match(newest.entries[0].body[0].html, /Paged reply 51/);
  assert.equal(oldest.nextOffset, 50);
  assert.equal(newest.nextOffset, 50);
  assert.ok(oldest.entries.every(card => card.kind !== 'activity'));
  await appendFile(f.managed, jsonl(message('assistant', 'live', 'reply-51', 'Appended live')));
  for (const [first, filters] of [[oldest, asc], [newest, desc]]) {
    const second = await index.detail(key, first.tip, first.nextOffset, filters);
    const lines = [...first.entries, ...second.entries].map(card => card.line);
    assert.equal(lines.length, 54);
    assert.equal(new Set(lines).size, lines.length);
    assert.equal(second.nextOffset, null);
    assert.notEqual(second.latest, second.tip);
    assert.doesNotMatch(JSON.stringify(second.entries), /Appended live/);
  }
  assert.match((await index.detail(key, null, 0, desc)).entries[0].body[0].html, /Appended live/);
});

test('the same page and session data are available on both binds regardless of client address', async t => {
  const f = await fixture(t);
  function make(bind) {
    const original = process.env.REFAINERY_BIND;
    process.env.REFAINERY_BIND = bind;
    try { return createAppServer(undefined, undefined, f.cache, f.sessions); }
    finally { if (original === undefined) delete process.env.REFAINERY_BIND; else process.env.REFAINERY_BIND = original; }
  }
  const local = await listen(t, make('127.0.0.1'));
  const home = await fetch(local.origin).then(r => r.text());
  assert.match(home, /id="sessions"/);
  const response = await fetch(local.origin + '/api/pi-sessions');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
  const { sessions } = await response.json();
  const managed = byId(sessions, 'managed');
  const url = `/api/pi-sessions/${managed.key}`;
  const detail = await fetch(local.origin + url);
  assert.equal(detail.status, 200);
  assert.deepEqual((await detail.json()).summary, managed);
  for (const query of ['offset=1&offset=2', 'tier=0', 'tier=5', 'tier=1&tier=2', 'order=newest', 'errors=true', 'unknown=1']) {
    assert.equal(await status(local.port, `${url}?${query}`, {}), 400, query);
  }
  for (const headers of [{ host: 'rebind.invalid' }, { origin: 'https://unrelated.invalid' },
    { 'sec-fetch-site': 'same-site' }]) {
    assert.equal(await status(local.port, url, headers), 404);
  }
  const network = await listen(t, make('0.0.0.0'), '0.0.0.0');
  assert.equal(await fetch(network.origin).then(r => r.text()), home);
  assert.deepEqual(await fetch(network.origin + '/api/pi-sessions').then(r => r.json()), { sessions });
  for (const bind of [local, network]) for (const route of ['/', '/api/pi-sessions', url]) {
    assert.equal(await status(bind.port, route, {}, '127.0.0.2'), 200);
  }
});
