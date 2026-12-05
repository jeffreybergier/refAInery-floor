import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiSessionIndex } from '../source/backend/pi-session-index.ts';
import { createAppServer } from '../source/server.ts';
import { entry, header, jsonl, message, piSessionsFixture, sampleUsage, transcriptEntries } from './helpers/pi-sessions.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-sessions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, ...await piSessionsFixture(root) };
}

const byId = (sessions, id) => sessions.find(item => item.sessionId === id);
const activity = { tier: 3, errors: true, usage: false, order: 'asc' };

// @relation(RF-SWT-FLOOR-034, RF-SWT-FLOOR-058, scope=line, role=Test)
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
  assert.equal((await stat(join(f.cache, 'pi-sessions-v3.sqlite'))).mode & 0o777, 0o600);
  assert.match(byId(sessions, 'managed').revision, /:/);
  await rm(join(f.cache, 'pi-sessions-v3.sqlite'));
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
  assert.deepEqual(unmanaged.byTool, [{ name: 'read', calls: 2 }, { name: 'update_goal', calls: 1 }, { name: 'search', calls: 1 }]);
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

// @relation(RF-SWT-FLOOR-006, RF-SWT-FLOOR-009, RF-SWT-FLOOR-014, scope=line, role=Test)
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

// @relation(RF-SWT-FLOOR-007, RF-SWT-FLOOR-009, scope=line, role=Test)
test('usage belongs to the highest tier of its saved record and the override does not reveal other content', async t => {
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
  const tier2 = await view(2);
  assert.deepEqual(input(tier2), [4220]);
  const [summary] = usage(tier2);
  const { cost, ...tokens } = sampleUsage;
  assert.deepEqual(summary.usage, { tokens, cost, durationMs: 2750, stopReason: 'toolUse' });
  assert.deepEqual(tier2.filter(card => card.line === summary.line).map(card => card.kind), ['answer', 'usage']);
  assert.deepEqual(input(await view(3)), [4220, 31, 32, 34, undefined, 35, 36]);
  const tier4 = await view(4, '&order=desc');
  assert.deepEqual(input(tier4), [36, 35, undefined, 34, 33, 32, 31, 4220]);
  assert.deepEqual(tier4.filter(card => card.line === summary.line).map(card => card.kind), ['usage', 'thinking', 'answer', 'call', 'thinking']);
  for (const [value, kinds] of [[33, ['usage', 'thinking']], [31, ['usage', 'result']], [35, ['usage', 'activity']]]) {
    const { line } = usage(tier4).find(card => card.usage.tokens.input === value);
    assert.deepEqual(tier4.filter(card => card.line === line).map(card => card.kind), kinds);
  }
  assert.deepEqual(usage(tier4).find(card => card.title === 'Cache warming usage').usage.tokens, { cacheRead: 1000, output: 0 });
  const forced = await view(1, '&usage=1');
  assert.deepEqual(input(forced), [4220, 31, 32, 33, 34, undefined, 35, 36]);
  assert.ok(forced.slice(1).every(card => card.kind === 'usage' && card.body.length === 0));
  assert.doesNotMatch(JSON.stringify(forced), /Formatted reply|Private |Provider failed|not displayed|99999/);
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
    const filters = { tier: 2, order, errors: false, usage: false };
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
