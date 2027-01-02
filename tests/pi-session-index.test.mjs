import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiSessionIndex, cursorPattern } from '../source/backend/pi-session-index.ts';
import { createAppServer } from '../source/server.ts';
import { entry, header, jsonl, marker, message, piSessionsFixture, sampleUsage, transcriptEntries } from './helpers/pi-sessions.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-sessions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, ...await piSessionsFixture(root) };
}

const byId = (sessions, id) => sessions.find(item => item.sessionId === id);
const activity = { tier: 3, errors: true, usage: false, order: 'asc' };

// @relation(RF-SWT-FLOOR-034, RF-SWT-FLOOR-058, RF-SWT-FLOOR-100, scope=line, role=Test)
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
  const marked = await index.readPosition(managed.key);
  const alternate = await index.detail(managed.key, latest.tips[0].line, 0, activity, undefined,
    {includeResponseStop:true, seen:marked.anchor});
  assert.equal(alternate.seenLine, undefined, 'do not move a flag to a different branch');
  assert.deepEqual(alternate.entries.map(item => item.kind), ['activity', 'goal', 'answer']);
  assert.match(alternate.entries.at(-1).body[0].html, /Alternative reply/);
  await assert.rejects(index.detail(managed.key, 100, 0, activity), { status: 400 });
  assert.equal(await readFile(f.managed, 'utf8'), original);

  const appended = jsonl(...Array.from({ length: 55 }, (_, i) => message('assistant', `a${i}`, i ? `a${i - 1}` : 'new', `Text ${i}`)));
  const pending = jsonl(entry('session_info', 'final-name', 'a54', { name: 'Renamed session' }));
  await appendFile(f.managed, appended + pending.slice(0, -1));
  assert.equal(byId(await index.list(), 'managed').title, 'Managed conversation');
  const page = await index.detail(managed.key, null, 0, activity, undefined, {includeResponseStop:true, seen:marked.anchor});
  assert.equal(page.seenLine, latest.entries.at(-1).line, 'appends preserve the exact prior position');
  assert.equal(page.seenKind, 'answer');
  assert.equal(page.entries.length, 50);
  assert.equal(page.nextOffset, 50);
  assert.match((await index.detail(managed.key, page.tip, page.nextOffset, activity)).entries.at(-1).body[0].html, /Text 54/);
  await appendFile(f.managed, '\nINVALID\n');
  assert.equal(byId(await index.list(), 'managed').title, 'Renamed session');
  assert.equal((await index.detail(managed.key, null, 0, activity)).unreadable, 1);
  assert.deepEqual((await index.detail(managed.key, latest.tip, 0, activity)).entries, latest.entries);
  await index.close();
  // @relation(RF-SWT-FLOOR-182, scope=line, role=Test)
  assert.equal((await stat(join(f.cache, 'pi-sessions-v5.sqlite'))).mode & 0o777, 0o600);
  assert.match(byId(sessions, 'managed').revision, /:/);
  await rm(join(f.cache, 'pi-sessions-v5.sqlite'));
  assert.equal(byId(await index.list(), 'managed').title, 'Renamed session');
});

test('indexes bounded Pi previews from the current branch without including incomplete replies', async t => {
  const f = await fixture(t), index = new PiSessionIndex(f.sessions, f.cache);
  t.after(() => index.close());
  const partial = message('assistant', 'partial', 'return', 'Do not preview this partial answer');
  partial.message.stopReason = 'length';
  await appendFile(f.desktop, jsonl(
    message('assistant', 'saved', 'ask', '## Result\n\n**Fixed** [the issue](https://example.org). ' + 'x'.repeat(400)),
    message('assistant', 'alternate', 'ask', 'Wrong branch'),
    entry('session_info', 'return', 'saved', { name: 'My named session' }), partial,
  ) + jsonl(message('assistant', 'pending', 'partial', 'Missing newline')).trimEnd());
  const desktop = byId(await index.list(), 'desktop');
  assert.equal(desktop.hasCustomTitle, true);
  assert.equal(desktop.promptPreview, 'Desktop conversation');
  assert.match(desktop.answerPreview, /^Result Fixed the issue\. x+…$/);
  assert.equal(desktop.answerPreview.length, 320);
  assert.deepEqual(byId(await index.list(), 'desktop'), desktop);
});

// @relation(RF-SWT-FLOOR-058, scope=line, role=Test)
// @relation(RF-SWT-FLOOR-182, scope=range_start, role=Test)
test('managed rows keep their latest own answer and only the timing needed by the list', async t => {
  const f = await fixture(t), index = new PiSessionIndex(f.sessions, f.cache);
  t.after(() => index.close());
  // The fixture's managed transcript holds two branch answers ('old' and the
  // file-order latest 'new'). Append a tool round and a final answer, each at
  // its own timestamp to distinguish the list's timing from detail analytics.
  const at = (iso, fields) => ({ timestamp: iso, ...fields });
  const stamped = message('assistant', 'tool-round', 'new', '');
  stamped.timestamp = '2026-11-29T16:05:00Z';
  stamped.message.content = [{ type: 'toolCall', name: 'bash', id: 'call-1', arguments: {} }];
  const failed = entry('message', 'tool-fail', 'tool-round', at('2026-11-29T16:06:00Z',
    { message: { role: 'toolResult', toolName: 'bash', toolCallId: 'call-1', content: [{ type: 'text', text: 'boom' }], isError: true } }));
  const final = message('assistant', 'final', 'tool-fail', 'All checks pass; the index is rebuilt.');
  final.timestamp = '2026-11-29T16:20:00Z';
  await appendFile(f.managed, jsonl(stamped, failed, final));
  const [managed, desktop] = await Promise.all([
    byId(await index.list(), 'managed'), byId(await index.list(), 'desktop'),
  ]);
  // The latest saved answer is the agent's own final statement on the current
  // branch — not the file-order answer and never a subagent's.
  assert.equal(managed.lastAnswer, 'All checks pass; the index is rebuilt.');
  assert.deepEqual(managed.digest, {
    firstActivity: '2026-11-29T16:03:00.000Z',
    lastActivity: '2026-11-29T16:20:00.000Z',
  }, 'the list no longer stores chart data or activity counts');
  const stats = await index.statistics(managed.key);
  assert.equal(stats.assistantResponses, 4);
  assert.equal(stats.toolCalls, 1);
  assert.equal(stats.activity.buckets.reduce((sum, bucket) => sum + bucket.toolErrors, 0), 1);
  // The digest is a managed-row projection: an ordinary session carries neither.
  assert.equal('digest' in desktop, false);
  assert.equal('lastAnswer' in desktop, false);
  // The detail summary stays byte-identical to the list row.
  const detail = await index.detail(managed.key, null, 0, activity);
  assert.deepEqual(detail.summary, managed);
  const { DatabaseSync } = await import('node:sqlite');
  const { prepare, exec } = DatabaseSync.prototype;
  const reads = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) { return prepare.call(this, sql); });
  const commands = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) { return exec.call(this, sql); });
  try {
    assert.deepEqual(byId(await index.list(), 'managed'), managed);
    assert.equal(reads.mock.callCount(), 1, 'a warm scan uses one SELECT for the entire index');
    assert.match(reads.mock.calls[0].arguments[0], /^SELECT\b/);
    assert.equal(commands.mock.callCount(), 0, 'a warm scan does not start a write transaction');
  } finally { reads.mock.restore(); commands.mock.restore(); }
  // A legacy linear managed file falls back to the file-order answer and an
  // untimed answer does not extend the recorded span.
  const linear = { type: 'custom', id: 'mark2', parentId: null, timestamp: '2026-11-29T16:03:00Z',
    customType: 'refainery.session', data: { v: 1, sessionId: 'linear-managed', runId: 'run-test', agentId: 'agent-001' } };
  await writeFile(join(f.directory, 'linear.jsonl'), jsonl({ ...header('linear-managed') }, linear,
    { type: 'message', message: { role: 'user', content: 'Legacy question' } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Legacy answer' }] } }));
  const legacy = byId(await index.list(), 'linear-managed');
  assert.equal(legacy.lastAnswer, 'Legacy answer');
  assert.deepEqual(legacy.digest, {
    firstActivity: '2026-11-29T16:03:00.000Z',
    lastActivity: '2026-11-29T16:03:00.000Z',
  });
});
// @relation(RF-SWT-FLOOR-182, scope=range_end)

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

test('statistics account for saved branches and background usage without assuming missing metrics are zero', async t => {
  const f = await fixture(t);
  const response = (id, parent, details, timestamp) => entry('message', id, parent, { timestamp,
    message: { role: 'assistant', content: [], ...details } });
  const call = (name, id) => ({ type: 'toolCall', name, id, arguments: { input: 'private-tool-arguments' } });
  const at = seconds => `2026-11-29T16:03:${seconds}.000Z`;
  const first = response('a', 'ask', { provider: 'one', model: 'first', content: [call('read', '1')],
    usage: { input: 10, output: 8, reasoning: 4, cacheRead: 70, cacheWrite: 0, totalTokens: 88,
      cost: { total: 0, totalFromProvider: true } } }, at('01'));
  const alternate = response('b', 'a', { provider: 'two', model: 'second', content: [call('read', '2'), call('update_goal', '3')],
    usage: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5 }, stopReason: 'length' }, at('04'));
  const otherBranch = response('c', 'a', { content: [call('search', '4')], timestamp: Date.parse(at('02')) });
  const compact = entry('compaction', 'd', 'c', { timestamp: at('08'), summary: 'private-compaction',
    usage: { input: 12, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.25 } } });
  await writeFile(f.managed, jsonl(header('managed'), entry('custom', 'm', null, { customType: 'refainery.session',
    data: { v: 1, sessionId: 'managed', runId: 'run-test', agentId: 'agent-001' } }),
    message('user', 'ask', 'm', 'private-prompt'), first, alternate, otherBranch, first, compact) + 'INVALID\n' +
    jsonl(response('in-flight', 'd', {}, at('59'))).trimEnd());
  await appendFile(f.desktop, jsonl(first, alternate, otherBranch, compact));
  const index = new PiSessionIndex(f.sessions, f.cache);
  t.after(() => index.close());
  const { key } = byId(await index.list(), 'managed');
  const detail = await index.detail(key, null, 0, activity);
  assert.equal(detail.summary.managed.agentId, 'agent-001');
  const stats = await index.statistics(key);
  assert.deepEqual([stats.firstActivity, stats.lastActivity, stats.spanMs], [at('00'), at('08'), 8000]);
  assert.deepEqual([stats.assistantResponses, stats.toolCalls, stats.unreadable], [3, 4, 1]);
  assert.equal(stats.activity.widthMs, 1000);
  assert.deepEqual(stats.activity.buckets.flatMap(({ responses, toolCalls }, i) => responses ? [[i, responses, toolCalls]] : []),
    [[1, 1, 1], [2, 1, 1], [4, 1, 2]]);
  assert.equal(stats.activity.buckets.length, 9);
  assert.equal(stats.activity.buckets[8].compactions, 1);
  const emptyBucket = { responses: 0, toolCalls: 0, toolErrors: 0, compactions: 0, subagentSpawns: 0, subagentReturns: 0 };
  assert.deepEqual(stats.activity.undated, emptyBucket);
  assert.equal(stats.usage.records, 4);
  assert.deepEqual(stats.usage.metrics.totalTokens, { value: 108, recorded: 3 });
  assert.deepEqual(stats.usage.metrics.reasoning, { value: 4, recorded: 1 });
  assert.deepEqual(stats.usage.metrics.cacheWrite, { value: 0, recorded: 3 });
  assert.deepEqual(stats.usage.metrics.cost, { value: 0.25, recorded: 2 });
  assert.equal(stats.usage.providerCostRecords, 1);
  assert.deepEqual(stats.assistantUsage.metrics.cost, { value: 0, recorded: 1 });
  assert.equal(stats.assistantUsage.metrics.totalTokens.value, 93);
  assert.equal(stats.otherUsage.metrics.totalTokens.value, 15);
  await index.detail(key, detail.tips.find(tip => tip.id === 'b').line, 0, { ...activity, tier: 1 });
  assert.deepEqual(await index.statistics(key), stats);
  await index.close();
  assert.deepEqual(await index.statistics(key), stats);
  const desktop = byId(await index.list(), 'desktop');
  assert.equal(desktop.managed, null);
  const unmanaged = await index.statistics(desktop.key);
  assert.deepEqual(unmanaged.byModel.map(({ provider, model, usage }) => [provider, model, usage.metrics.totalTokens.value]),
    [['one', 'first', 88], ['two', 'second', 5], [null, null, 15]]);
  assert.deepEqual(unmanaged.byTool, [{ name: 'read', calls: 2, errors: 0 }, { name: 'update_goal', calls: 1, errors: 0 }, { name: 'search', calls: 1, errors: 0 }]);
  const responses = await index.responseUsage(desktop.key, 0);
  assert.deepEqual(responses.responses.map(({ model, usage, timestamp }) => [model, usage?.tokens.totalTokens ?? null, timestamp]),
    [['first', 88, at('01')], ['second', 5, at('04')], [null, null, at('02')]]);
  await appendFile(f.managed, '\n' + jsonl(response('undated', 'in-flight', { content: [call('read', '5')] })));
  const appended = await index.statistics(key);
  assert.equal(appended.assistantResponses, 5);
  assert.equal(appended.activity.buckets.length, 20);
  assert.deepEqual(appended.activity.buckets.at(-1), { ...emptyBucket, responses: 1 });
  assert.deepEqual(appended.activity.undated, { ...emptyBucket, responses: 1, toolCalls: 1 });
});

// @relation(RF-SWT-FLOOR-095, scope=line, role=Test)
test('statistics endpoints return metadata only and page saved responses', async t => {
  const f = await fixture(t);
  await appendFile(f.desktop, jsonl(...Array.from({ length: 52 }, (_, i) =>
    message('assistant', `r${i}`, i ? `r${i - 1}` : 'ask', 'private-response'))));
  const { origin } = await listen(t, createAppServer(undefined, undefined, f.cache, f.sessions));
  const { sessions } = await fetch(origin + '/api/pi-sessions').then(r => r.json());
  const path = `${origin}/api/pi-sessions/${byId(sessions, 'desktop').key}/statistics`;
  const get = async suffix => {
    const response = await fetch(path + suffix);
    assert.equal(response.status, 200);
    const raw = await response.text();
    assert.doesNotMatch(raw, /private-response|Desktop conversation|\/test\/project/);
    return JSON.parse(raw);
  };
  const summary = await get('');
  assert.equal(summary.assistantResponses, 52);
  assert.deepEqual(summary.usage.metrics.totalTokens, { value: null, recorded: 0 });
  const first = await get('/responses');
  const second = await get(`/responses?offset=${first.nextOffset}`);
  assert.equal(first.revision, summary.revision);
  assert.deepEqual([first.responses.length, second.responses.length, second.nextOffset], [50, 2, null]);
  assert.equal(new Set([...first.responses, ...second.responses].map(response => response.line)).size, 52);
  for (const query of ['?tier=1', '/responses?offset=-1', '/responses?offset=0&offset=1']) {
    assert.equal((await fetch(path + query)).status, 400);
  }
  assert.equal((await fetch(path, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 404);
});

// @relation(RF-SWT-FLOOR-006, RF-SWT-FLOOR-009, RF-SWT-FLOOR-014, RF-SWT-FLOOR-101, scope=line, role=Test)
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
  assert.equal(first.summary.title, 'Managed conversation');
  assert.equal(first.summary.promptPreview, undefined);
  assert.equal(first.summary.answerPreview, undefined);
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
  for (const tier of [1, 2, 3, 4]) {
    for (const suffix of ['', '&errors=0', '&errors=1']) {
      const page = await view(`tier=${tier}${suffix}`);
      assert.equal(page.entries.some(card => card.failed && card.kind !== 'report'), suffix === '&errors=1');
      assert.equal(page.unreadable, suffix === '&errors=1' ? 1 : 0);
    }
  }
  assert.doesNotMatch(activityPage.raw, /Report was rejected/);
  assert.ok(activityPage.entries.some(card => card.kind === 'report' && card.failed));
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
  assert.equal(unmanaged.summary.title, 'Untitled session');
  assert.equal(unmanaged.summary.promptPreview, undefined);
  assert.doesNotMatch(unmanaged.raw, /Desktop conversation/);
  assert.equal((await view('tier=2', desktop)).entries[0].kind, 'prompt');
});

// @relation(RF-SWT-FLOOR-007, RF-SWT-FLOOR-009, scope=line, role=Test)
test('usage is tier 3 information except for thinking-only responses, and the override does not reveal other content', async t => {
  const f = await fixture(t);
  const [mixed] = transcriptEntries();
  Object.assign(mixed.message, { usage: { ...sampleUsage, unrecognized: 'not displayed' }, durationMs: 2750, stopReason: 'toolUse' });
  const thinking = { type: 'thinking', thinking: 'Private thinking' };
  const tool = { type: 'toolCall', name: 'second_tool', arguments: { input: 'Private tool input' } };
  const assistant = (id, parentId, content, input, other) => entry('message', id, parentId,
    { message: { role: 'assistant', content, usage: { input, output: 0 }, ...other } });
  await appendFile(f.managed, jsonl(
    assistant('other-branch', 'old', [], 99999), mixed,
    entry('message', 'result', 'mixed', { message: { role: 'toolResult', toolName: 'fixture_tool', content: 'Private tool output', usage: { input: 31 } } }),
    assistant('tools', 'result', [thinking, tool], 32), assistant('thoughts', 'tools', [thinking], 33),
    assistant('no-content', 'thoughts', [], 34, { stopReason: 'error', errorMessage: 'Provider failed' }),
    entry('usage', 'warm', 'no-content', { kind: 'cache_warm', usage: { input: -1, cacheRead: 1000, output: 0, stray: 'not displayed' } }),
    entry('compaction', 'compacted', 'warm', { summary: 'Private compaction summary', usage: { input: 35 } }),
    entry('branch_summary', 'summarized', 'compacted', { summary: 'Private branch summary', usage: { input: 36 } }),
  ));
  const { origin } = await listen(t, createAppServer(undefined, undefined, f.cache, f.sessions));
  const { sessions } = await fetch(`${origin}/api/pi-sessions`).then(r => r.json());
  const url = `${origin}/api/pi-sessions/${byId(sessions, 'managed').key}`;
  const view = async (tier, query = '') => {
    const response = await fetch(`${url}?tier=${tier}&errors=0${query}`);
    assert.equal(response.status, 200);
    return (await response.json()).entries;
  };
  const usage = cards => cards.filter(card => card.kind === 'usage');
  const input = cards => usage(cards).map(card => card.usage.tokens.input);
  assert.deepEqual(input(await view(1)), []);
  // A reply's usage is not conversation-tier detail: tier 2 carries no usage card at all.
  const tier2 = await view(2);
  assert.deepEqual(input(tier2), []);
  const tier3 = await view(3);
  assert.deepEqual(input(tier3), [4220, 31, 32, 34, undefined, 35, 36]);
  const [summary] = usage(tier3);
  const { cost, ...tokens } = sampleUsage;
  assert.deepEqual(summary.usage, { tokens, cost, durationMs: 2750, stopReason: 'toolUse' });
  assert.deepEqual(tier3.filter(card => card.line === summary.line).map(card => card.kind), ['answer', 'call', 'usage']);
  const tier4 = await view(4, '&order=desc');
  assert.deepEqual(input(tier4), [36, 35, undefined, 34, 33, 32, 31, 4220]);
  // A response whose only content is thinking keeps its usage at the thinking tier.
  assert.ok(!input(tier3).includes(33), 'the thinking-only response leaked its usage to tier 3');
  assert.ok(input(tier4).includes(33), 'the thinking-only response lost its usage at tier 4');
  assert.deepEqual(tier4.filter(card => card.line === summary.line).map(card => card.kind), ['usage', 'thinking', 'answer', 'call', 'thinking']);
  for (const [value, kinds] of [[33, ['usage', 'thinking']], [31, ['usage', 'result']], [35, ['usage', 'activity']]]) {
    const { line } = usage(tier4).find(card => card.usage.tokens.input === value);
    assert.deepEqual(tier4.filter(card => card.line === line).map(card => card.kind), kinds);
  }
  assert.deepEqual(usage(tier4).find(card => card.title === 'Cache warming usage').usage.tokens, { cacheRead: 1000, output: 0 });
  // The override still reveals every usage card below its tier, and reveals nothing else.
  const revealed = [4220, 31, 32, 33, 34, undefined, 35, 36];
  const forced = await view(1, '&usage=1'), overridden = await view(2, '&usage=1');
  assert.deepEqual(input(forced), revealed);
  assert.deepEqual(input(overridden), revealed);
  assert.ok(forced.slice(1).every(card => card.kind === 'usage' && card.body.length === 0));
  assert.doesNotMatch(JSON.stringify(forced), /Formatted reply|Private |Provider failed|not displayed|99999/);
  // Tier 2 shows replies anyway; the override must still reveal nothing else the
  // tier hides — thinking, tool input, saved failures or unrecognized usage fields.
  assert.doesNotMatch(JSON.stringify(overridden), /Private |Provider failed|not displayed|99999/);
});

test('projects cache miss notices on the usage card that paid for them', async t => {
  const f = await fixture(t), index = new PiSessionIndex(f.sessions, f.cache);
  t.after(() => index.close());
  const T0 = Date.parse('2026-11-29T16:03:00Z');
  const cost = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, totalFromProvider: false };
  const reply = (id, parentId, usage, offsetMs, model = 'test-model') => entry('message', id, parentId, { message: {
    role: 'assistant', provider: 'fixture', model, timestamp: T0 + offsetMs,
    content: [{ type: 'text', text: `Reply ${id}` }], usage } });
  await appendFile(f.managed, jsonl(
    // The first request establishes the prompt and reports cache activity.
    reply('cm-first', 'new', { input: 100, cacheRead: 20_000, cacheWrite: 0, totalTokens: 20_100, cost: { ...cost, cacheRead: 0.002 } }, 0),
    // 20k of the previous prompt re-billed after six idle minutes: above the notice threshold.
    reply('cm-miss', 'cm-first', { input: 25_000, cacheRead: 100, cacheWrite: 0, totalTokens: 25_100, cost: { ...cost, input: 0.05, cacheRead: 0.0001 } }, 6 * 60 * 1000),
    // A re-bill at or below the noise floor is not counted.
    reply('cm-small', 'cm-miss', { input: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 500, cost }, 6 * 60 * 1000 + 1000),
    entry('compaction', 'cm-compacted', 'cm-small', { summary: 'Compacted context' }),
    // After compaction the next request is new content, not a re-bill; it re-establishes cache activity.
    reply('cm-after', 'cm-compacted', { input: 500, cacheRead: 29_500, cacheWrite: 0, totalTokens: 30_000, cost: { ...cost, cacheRead: 0.003 } }, 7 * 60 * 1000),
    // A model switch re-bills the full prompt: counted and labelled as a switch.
    reply('cm-switch', 'cm-after', { input: 29_000, cacheRead: 0, cacheWrite: 0, totalTokens: 29_000, cost }, 7 * 60 * 1000 + 1000, 'other-model'),
  ));
  // A provider that never reports cache activity yields no counted miss (Pi's semantics).
  await appendFile(f.desktop, jsonl(
    reply('cm-never-a', 'ask', { input: 15_000, cacheRead: 0, cacheWrite: 0, totalTokens: 15_000, cost }, 0),
    reply('cm-never-b', 'cm-never-a', { input: 30_000, cacheRead: 0, cacheWrite: 0, totalTokens: 30_000, cost }, 1000),
  ));
  const filters = { tier: 3, errors: false, usage: false, order: 'asc' };
  const page = await index.detail(byId(await index.list(), 'managed').key, null, 0, filters);
  const notices = page.entries.filter(card => card.cacheMiss).map(card => card.cacheMiss);
  assert.equal(notices.length, 2);
  assert.equal(notices[0].missedTokens, 20_000);
  assert.ok(Math.abs(notices[0].missedCost - 0.02) < 1e-9);
  assert.equal(notices[0].idleMs, 6 * 60 * 1000);
  assert.equal(notices[0].modelChanged, false);
  assert.deepEqual(notices[1], { missedTokens: 29_000, missedCost: 0, idleMs: 1000, modelChanged: true });
  // The notice rides on the usage card of the message that paid for the miss.
  const missCard = page.entries.find(card => card.cacheMiss === notices[0]);
  assert.equal(missCard.kind, 'usage');
  assert.equal(missCard.title, 'Model usage');
  assert.equal(missCard.context, 'fixture / test-model');
  const desktop = byId(await index.list(), 'desktop');
  const never = await index.detail(desktop.key, null, 0, filters);
  assert.ok(never.entries.some(card => card.kind === 'usage'));
  assert.ok(never.entries.every(card => card.cacheMiss === undefined));
});

// @relation(RF-SWT-FLOOR-008, scope=line, role=Test)
test('pagination keeps usage with its record in both directions', async t => {
  const f = await fixture(t), index = new PiSessionIndex(f.sessions);
  t.after(() => index.close());
  const before = Array.from({ length: 47 }, (_, i) => message('assistant', `before-${i}`, i ? `before-${i - 1}` : 'new', 'Before'));
  const metered = message('assistant', 'metered', 'before-46', 'Metered reply');
  metered.message.usage = sampleUsage;
  const after = Array.from({ length: 49 }, (_, i) => message('assistant', `after-${i}`, i ? `after-${i - 1}` : 'metered', 'After'));
  await appendFile(f.managed, jsonl(...before, metered, ...after));
  const key = byId(await index.list(), 'managed').key;
  for (const order of ['asc', 'desc']) {
    // Model usage is tier 3 information, so the conversation tier reaches these
    // usage cards through the usage override instead of by default.
    const filters = { tier: 2, order, errors: false, usage: true };
    const first = await index.detail(key, null, 0, filters);
    assert.equal(first.entries.length, 49);
    assert.equal(first.nextOffset, 49);
    assert.ok(first.entries.every(card => card.kind !== 'usage'));
    const second = await index.detail(key, first.tip, first.nextOffset, filters);
    const sides = second.entries.slice(0, 2);
    assert.deepEqual(sides.map(card => card.kind), order === 'asc' ? ['answer', 'usage'] : ['usage', 'answer']);
    assert.equal(sides[0].line, sides[1].line);
    const last = await index.detail(key, first.tip, second.nextOffset, filters);
    assert.equal(last.entries.length, 1);
    assert.equal(last.nextOffset, null);
    assert.equal(new Set([...first.entries, ...second.entries, ...last.entries].map(card => card.line)).size, 99);
  }
});

// @relation(RF-SWT-FLOOR-008, scope=line, role=Test)
test('pagination applies filters and order first and pins a live branch in both orders', async t => {
  const f = await fixture(t), index = new PiSessionIndex(f.sessions, f.cache);
  t.after(() => index.close());
  const records = Array.from({ length: 52 }, (_, i) => [
    entry('model_change', `model-${i}`, i ? `reply-${i - 1}` : 'new', { provider: 'fixture', modelId: 'skipped' }),
    message('assistant', `reply-${i}`, `model-${i}`, `Paged reply ${i}`),
  ]).flat();
  await appendFile(f.managed, jsonl(...records));
  const key = byId(await index.list(), 'managed').key;
  const asc = { tier: 2, order: 'asc', errors: false, usage: false }, desc = { ...asc, order: 'desc' };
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

// @relation(RF-SWT-FLOOR-096, scope=line, role=Test)
test('indexes only newline-terminated records and counts the damaged ones', async t => {
  const f = await fixture(t), index = new PiSessionIndex(f.sessions, f.cache);
  t.after(() => index.close());
  const directory = join(f.sessions, 'framing');
  await mkdir(directory);
  const file = join(directory, 'framing.jsonl');
  const managedKey = byId(await index.list(), 'managed').key;
  await writeFile(file, jsonl(header('framing')) +
    `${JSON.stringify(message('user', 'ask', null, 'Question \u2028 with a separator'))}\n` +
    '{"type":"broken"\n\n   \n[1,2,3]\n' +
    jsonl(message('assistant', 'reply', 'ask', 'Answer before the tail')) +
    jsonl(message('assistant', 'tail', 'reply', 'Half-written reply')).trimEnd());
  const row = byId(await index.list(), 'framing');
  assert.equal(row.title, 'Question with a separator');
  assert.equal(row.answerPreview, 'Answer before the tail');
  const view = await index.detail(row.key, null, 0, activity);
  assert.equal(view.unreadable, 2);
  assert.deepEqual(view.entries.map(card => card.line), [2, 7]);
  assert.deepEqual(view.tips.map(tip => tip.id), ['reply']);
  assert.deepEqual([view.tip, view.latest, view.pageTip], [7, 7, 7]);
  assert.match(row.revision, /^\d+:\d+:\d+:\d+:\d+$/);
  assert.match(view.cursor, cursorPattern);
  assert.equal((await index.detail(row.key, null, 0, { tier: 1, errors: false, usage: false, order: 'asc' })).unreadable, 0);

  await appendFile(file, '\n');
  assert.equal(byId(await index.list(), 'framing').answerPreview, 'Half-written reply');
  const completed = await index.detail(row.key, null, 0, activity);
  assert.deepEqual(completed.entries.map(card => card.line), [2, 7, 8]);
  assert.equal(completed.unreadable, 2);

  await writeFile(join(directory, 'empty.jsonl'), '');
  await writeFile(join(directory, 'not-json.jsonl'), 'nope\n');
  await writeFile(join(directory, 'no-header.jsonl'), jsonl(message('user', 'x', null, 'Stored before any header')));
  await writeFile(join(directory, 'no-identity.jsonl'), '{"type":"session","version":3}\n');
  assert.deepEqual((await index.list()).map(session => session.sessionId).sort(), ['desktop', 'framing', 'managed']);
  await writeFile(join(directory, 'empty.jsonl'), jsonl(header('later')));
  assert.ok((await index.list()).some(session => session.sessionId === 'later'));
  await writeFile(f.managed, jsonl(message('user', 'x', null, 'Header removed')) + jsonl(...transcriptEntries().slice(1)));
  assert.equal((await index.list()).some(session => session.sessionId === 'managed'), false);
  await assert.rejects(index.detail(managedKey, null, 0, activity), { status: 404 });
});

// @relation(RF-SWT-FLOOR-097, scope=line, role=Test)
test('accepts a managed marker only when it names this session and links it to its request', async t => {
  const f = await fixture(t);
  const directory = join(f.sessions, 'markers');
  await mkdir(directory);
  const file = join(directory, 'marker.jsonl');
  const stamp = (data, id = 'mark', parentId = null) => entry('custom', id, parentId, { customType: marker.customType, data });
  const valid = { v: 1, sessionId: 'marker', runId: 'run-marker', agentId: 'agent-001' };
  const index = new PiSessionIndex(f.sessions, f.cache);
  t.after(() => index.close());
  const row = async () => (await index.list()).find(session => session.sessionId === 'marker');
  await writeFile(file, jsonl(header('marker'),
    stamp({ ...valid, v: 2 }), stamp({ ...valid, sessionId: 'another-session' }),
    stamp({ ...valid, runId: 7 }), stamp({ ...valid, agentId: true }),
    entry('custom', 'other-kind', null, { customType: 'some-other-marker', data: valid })));
  assert.equal((await row()).managed, null);
  assert.equal((await row()).title, 'Untitled session');

  const spawn = (callId, agentId, title, accepted, parent) => {
    const call = entry('message', `${callId}-call`, parent, { message: { role: 'assistant', content: [
      { type: 'toolCall', name: 'spawn_agent', id: callId, arguments: { title, kind: 'worker', goal: `Goal: ${title}` } }] } });
    const result = { role: 'toolResult', toolCallId: callId, toolName: 'spawn_agent',
      ...(accepted ? { details: { agentID: agentId, status: 'staged', title } }
        : { isError: true, content: [{ type: 'text', text: 'Spawn rejected' }] }) };
    return [call, entry('message', `${callId}-ack`, `${callId}-call`, { message: result })];
  };
  await writeFile(file, jsonl(header('marker'), stamp({ ...valid, requestId: 'request-1' }),
    entry('session_info', 'named', 'mark', { name: '  Orchestrated run  ' }),
    message('user', 'goal', 'named', 'Marker goal'),
    ...spawn('spawn-child', 'agent-002', 'Child task', true, 'goal'),
    ...spawn('spawn-orphan', 'agent-004', 'Rejected task', false, 'spawn-child-ack'),
    message('assistant', 'done', 'spawn-orphan-ack', 'Marker answer')));
  const managed = await row();
  assert.deepEqual(managed.managed, { ...valid, requestId: 'request-1' });
  assert.equal(managed.title, 'Orchestrated run');
  assert.equal(managed.hasCustomTitle, undefined);
  assert.equal(managed.promptPreview, undefined);
  assert.equal(managed.answerPreview, undefined);
  const detail = await index.detail(managed.key, null, 0, activity);
  assert.deepEqual(detail.entries.filter(card => card.kind === 'goal').map(card => card.line), [4]);
  assert.deepEqual(detail.tips.map(tip => tip.id), ['done']);
  await assert.rejects(index.followupTarget(managed.key), { status: 409 });

  const run = {
    runId: 'run-marker', requestId: 'request-1', objective: 'Goal', status: 'running', pending: {},
    agents: [{ id: 'agent-001', sessionId: 'marker', parentId: null, agent: 'root', title: 'Request', status: 'waiting' },
      { id: 'agent-002', sessionId: 'child-session', parentId: 'agent-001', agent: 'worker', title: 'Child task', status: 'running' },
      { id: 'agent-004', sessionId: null, parentId: 'agent-001', agent: 'worker', title: 'Rejected task', status: 'ready' }],
    receipts: { 'marker:spawn-child': { action: 'spawn_agent', result: { agentID: 'agent-002' } },
      'marker:spawn-orphan': { action: 'spawn_agent', result: { agentID: 'agent-004' } } },
  };
  const linked = new PiSessionIndex(f.sessions, join(f.root, 'linked-cache'), id => id === run.runId ? run : undefined);
  t.after(() => linked.close());
  const linkedKey = (await linked.list()).find(session => session.sessionId === 'marker').key;
  const spawned = await linked.detail(linkedKey, null, 0, activity);
  assert.deepEqual(spawned.delegations.map(({ id, transcript }) => [id, transcript]), [['agent-002', null]]);
  assert.deepEqual(spawned.entries.filter(card => card.kind === 'spawn').map(card => [card.line, card.delegationId]),
    [[6, 'agent-002']]);
  assert.deepEqual((await linked.statistics(linkedKey)).rollup.agents.map(agent => [agent.id, agent.key]),
    [['agent-001', linkedKey], ['agent-002', null], ['agent-004', null]]);

  const childFile = join(directory, 'child.jsonl');
  const childHeader = { ...header('child-session'), cwd: '/test/child' };
  await writeFile(childFile, jsonl(childHeader,
    stamp({ ...valid, sessionId: 'child-session', agentId: 'agent-002' }, 'child-mark'),
    message('user', 'child-goal', 'child-mark', 'Child assignment with no request')));
  assert.equal((await linked.list()).find(session => session.sessionId === 'child-session').managed.requestId, undefined);
  assert.equal((await linked.statistics(linkedKey)).rollup.agents.find(agent => agent.id === 'agent-002').key, null);
  await writeFile(childFile, jsonl(childHeader,
    stamp({ ...valid, sessionId: 'child-session', agentId: 'agent-002', requestId: 'request-1' }, 'child-mark'),
    message('user', 'child-goal', 'child-mark', 'Child assignment'),
    entry('message', 'child-reply', 'child-goal', { timestamp: '2026-11-29T16:03:05Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Child answer' }], usage: { totalTokens: 77 } } })));
  const childKey = (await linked.list()).find(session => session.sessionId === 'child-session').key;
  assert.notEqual(childKey, linkedKey);
  assert.equal((await linked.statistics(linkedKey)).rollup.agents.find(agent => agent.id === 'agent-002').key, childKey);
  const bound = (await linked.detail(linkedKey, null, 0, activity)).delegations;
  assert.deepEqual(bound.map(({ id, status, transcript: { key, sessionId } }) => [id, status, key, sessionId]),
    [['agent-002', 'running', childKey, 'child-session']]);
  assert.match(bound[0].transcript.revision, /^[A-Za-z0-9_-]{43}$/);

  const { DatabaseSync } = await import('node:sqlite');
  const { prepare } = DatabaseSync.prototype;
  const queries = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) { return prepare.call(this, sql); });
  try {
    const { summary } = await linked.detail(linkedKey, null, 0, activity);
    assert.equal(linked.runView(summary).run.agent, 'root');
    assert.equal((await linked.statistics(linkedKey)).rollup.agents.find(agent => agent.id === 'agent-002').key, childKey);
    const sql = queries.mock.calls.map(call => call.arguments[0]);
    assert.ok(sql.every(query => !query.includes('SELECT key, path, fingerprint, summary')), 'detail does not scan the full index');
    assert.equal(sql.filter(query => query === 'SELECT path FROM sessions WHERE key = ?').length, 2,
      'one root lookup per request; child paths come from the run query');
  } finally { queries.mock.restore(); }

  const copy = join(directory, 'child-copy.jsonl');
  await writeFile(copy, await readFile(childFile, 'utf8'));
  const stale = await linked.statistics(linkedKey);
  assert.equal(stale.rollup.agents.find(agent => agent.id === 'agent-002').key, childKey);
  await linked.list();
  const duplicate = await linked.statistics(linkedKey);
  assert.equal(duplicate.rollup.agents.find(agent => agent.id === 'agent-002').key, null);
  assert.equal(duplicate.rollup.missing, 1);
  assert.equal(duplicate.rollup.usage.metrics.totalTokens.value, null);
  await rm(copy);
  await linked.list();
  assert.equal((await linked.statistics(linkedKey)).rollup.agents.find(agent => agent.id === 'agent-002').key, childKey);

  await writeFile(join(directory, 'other-run.jsonl'), jsonl({ ...header('other-run'), cwd: '/test/other' },
    stamp({ v: 1, sessionId: 'other-run', runId: 'run-other', agentId: 'agent-001', requestId: 'request-1' }, 'other-mark'),
    message('user', 'other-goal', 'other-mark', 'A different run with the same agent id')));
  const outsider = await linked.statistics(linkedKey);
  assert.equal(outsider.rollup.usage.metrics.totalTokens.value, 77);
  assert.equal(outsider.rollup.agents.length, 3);
});

// @relation(RF-SWT-FLOOR-098, scope=line, role=Test)
test('reconciles delegated transcript revisions and refuses unsafe follow-up targets', async t => {
  const f = await fixture(t), index = new PiSessionIndex(f.sessions, f.cache);
  t.after(() => index.close());
  const ordinary = byId(await index.list(), 'desktop');
  assert.deepEqual(await index.followupTarget(ordinary.key), { file: f.desktop, cwd: '/test/project' });
  await assert.rejects(index.followupTarget(byId(await index.list(), 'managed').key), { status: 409 });
  for (const cwd of ['relative/project', 'bad\u0000cwd']) {
    await writeFile(f.desktop, jsonl({ ...header('desktop'), cwd }, message('user', 'ask', null, 'Desktop conversation')));
    await assert.rejects(index.followupTarget(ordinary.key), { status: 409 }, cwd);
  }
  await writeFile(f.desktop, jsonl(header('desktop'), message('user', 'ask', null, 'Desktop conversation'), 'broken\n'));
  await assert.rejects(index.followupTarget(ordinary.key), { status: 409 });

  const run = {
    runId: 'run-tree', requestId: 'request-tree', objective: 'Goal', status: 'running', pending: {},
    agents: [{ id: 'agent-001', sessionId: 'tree-root', parentId: null, agent: 'root', title: 'Request', status: 'waiting' },
      { id: 'agent-002', sessionId: 'tree-child', parentId: 'agent-001', agent: 'worker', title: 'Child task', status: 'running' }],
    receipts: { 'tree-root:spawn-child': { action: 'spawn_agent', result: { agentID: 'agent-002' } } },
  };
  const tree = new PiSessionIndex(f.sessions, join(f.root, 'tree-cache'), id => id === run.runId ? run : undefined);
  t.after(() => tree.close());
  const directory = join(f.sessions, 'nested');
  await mkdir(directory);
  const head = sessionId => ({ ...header(sessionId), cwd: '/test/tree' });
  const stamp = (sessionId, agentId) => entry('custom', `mark-${sessionId}`, null,
    { customType: marker.customType, data: { v: 1, sessionId, runId: run.runId, agentId, requestId: run.requestId } });
  await writeFile(join(directory, 'root.jsonl'), jsonl(head('tree-root'), stamp('tree-root', 'agent-001'),
    message('user', 'root-goal', 'mark-tree-root', 'Root assignment')));
  const rootKey = (await tree.list()).find(session => session.sessionId === 'tree-root').key;
  const withoutChild = await tree.statistics(rootKey);
  assert.deepEqual(withoutChild.rollup.agents.map(agent => [agent.id, agent.key === null]), [['agent-001', false], ['agent-002', true]]);
  assert.equal(withoutChild.rollup.missing, 1);

  const childFile = join(directory, 'child.jsonl');
  await writeFile(childFile, jsonl(head('tree-child'), stamp('tree-child', 'agent-002'),
    message('user', 'child-goal', 'mark-tree-child', 'Child assignment')));
  assert.equal((await tree.statistics(rootKey)).rollup.missing, 1);
  await tree.list();
  const withChild = await tree.statistics(rootKey);
  assert.deepEqual(withChild.rollup.agents.map(agent => [agent.id, agent.key === null]), [['agent-001', false], ['agent-002', false]]);
  assert.equal(withChild.rollup.missing, 0);
  assert.notEqual(withChild.revision, withoutChild.revision);
  const childKey = (await tree.list()).find(session => session.sessionId === 'tree-child').key;
  const childRow = (await tree.list()).find(session => session.sessionId === 'tree-child');
  assert.equal(await tree.revision(childKey), childRow.revision);

  await appendFile(childFile, jsonl(message('assistant', 'late', 'child-goal', 'Child persisted more work')));
  const appended = await tree.statistics(rootKey);
  assert.notEqual(appended.revision, withChild.revision);
  // @relation(RF-SWT-FLOOR-184, scope=range_start, role=Test)
  const own = await tree.statistics(childKey);
  assert.equal(own.assistantResponses, 1);
  for (const field of ['firstActivity', 'spanMs', 'toolCalls', 'toolErrors', 'assistantResponses']) {
    assert.equal(withoutChild.rollup.agents[1][field], null);
    assert.equal(appended.rollup.agents[0][field], appended[field]);
    assert.equal(appended.rollup.agents[1][field], own[field]);
  }
  // @relation(RF-SWT-FLOOR-184, scope=range_end)
  await rm(childFile);
  const vanished = await tree.statistics(rootKey);
  assert.equal(vanished.rollup.missing, 1);
  assert.equal(vanished.rollup.agents.find(agent => agent.id === 'agent-002').key, null);
  assert.notEqual(vanished.revision, appended.revision);
  assert.equal(await tree.revision(childKey), null);
});

// @relation(RF-SWT-FLOOR-099, scope=line, role=Test)
test('keys each session by its own path and stops serving detail once that identity is gone', async t => {
  const f = await fixture(t), index = new PiSessionIndex(f.sessions, f.cache);
  t.after(() => index.close());
  const before = Object.fromEntries((await index.list()).map(session => [session.sessionId, session]));
  const other = join(f.sessions, '--other-project--');
  await mkdir(other);
  await rename(join(f.directory, 'desktop.jsonl'), join(other, 'desktop.jsonl'));
  const moved = byId(await index.list(), 'desktop');
  assert.notEqual(moved.key, before.desktop.key);
  assert.equal(moved.sessionId, 'desktop');
  await assert.rejects(index.detail(before.desktop.key, null, 0, activity), { status: 404 });
  assert.equal(await index.revision(before.desktop.key), null);
  assert.equal((await index.detail(moved.key, null, 0, activity)).summary.sessionId, 'desktop');
  assert.match(await index.revision(moved.key), /^\d+:\d+:\d+:\d+:\d+$/);
  await rename(join(other, 'desktop.jsonl'), join(f.directory, 'desktop.jsonl'));
  assert.equal(byId(await index.list(), 'desktop').key, before.desktop.key);
  const identity = value => value.split(':').slice(0, 3).join(':');
  assert.equal(identity(await index.revision(before.desktop.key)), identity(before.desktop.revision));

  await rm(f.managed);
  assert.deepEqual((await index.list()).map(session => session.sessionId), ['desktop']);
  await assert.rejects(index.detail(before.managed.key, null, 0, activity), { status: 404 });
  assert.equal(await index.revision(before.managed.key), null);
  await rm(f.directory, { recursive: true, force: true });
  assert.deepEqual(await index.list(), []);
  await assert.rejects(index.detail(before.desktop.key, null, 0, activity), { status: 404 });
  assert.equal(await index.revision(before.desktop.key), null);
  const missingRoot = new PiSessionIndex(join(f.root, 'no-such-root'), join(f.root, 'absent-cache'));
  t.after(() => missingRoot.close());
  assert.deepEqual(await missingRoot.list(), []);
  await assert.rejects(missingRoot.detail(before.desktop.key, null, 0, activity), { status: 404 });
  assert.equal(await missingRoot.revision(before.desktop.key), null);
});

// @relation(RF-SYST-012, scope=line, role=Test)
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
  for (const query of ['offset=1&offset=2', 'tier=0', 'tier=5', 'tier=1&tier=2', 'order=newest', 'errors=true',
    'usage=true', 'usage=0&usage=1', 'unknown=1']) {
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
