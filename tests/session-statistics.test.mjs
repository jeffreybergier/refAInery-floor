import assert from 'node:assert/strict';
import test from 'node:test';
import { combineStatistics, sessionStatistics } from '../source/backend/session-statistics.ts';

const statistics = (...usages) => sessionStatistics({}, usages.map((usage, index) => ({
  line: index + 2, entry: { type: 'message', message: { role: 'assistant', usage } },
})), 0, false);

// @relation(RF-SWT-FLOOR-070, scope=range_start, role=Test)
test('usage totals split reasoning and cache per record and keep recorded zero apart from missing', () => {
  const a = statistics({ input: 20, cacheRead: 76, cacheWrite: 4, output: 50, reasoning: 30 },
    { input: 200, cacheRead: 5, output: 10 }, { reasoning: 80 }, { output: 2, reasoning: 3 });
  assert.deepEqual(a.summary.usage.tokenMix, {
    output: { value: 32, recorded: 3 }, reasoning: { value: 30, recorded: 1 },
  });
  assert.deepEqual(a.summary.usage.metrics.input, { value: 220, recorded: 2 });
  assert.deepEqual(a.summary.usage.totalInput, { value: 305, recorded: 2 });
  assert.deepEqual(a.summary.usage.inputCache, { read: 76, total: 100, recorded: 1 });
  assert.deepEqual(a.summary.usage.metrics.output, { value: 62, recorded: 3 });
  const b = statistics({ input: 100, cacheRead: 200, cacheWrite: 0, output: 10, reasoning: 0 });
  const tree = combineStatistics([a, b]);
  assert.deepEqual(tree.usage.inputCache, { read: 276, total: 400, recorded: 2 });
  assert.deepEqual(tree.usage.tokenMix, {
    output: { value: 42, recorded: 4 }, reasoning: { value: 30, recorded: 2 },
  });
  assert.deepEqual(tree.usage.metrics.input, { value: 320, recorded: 3 });
  assert.deepEqual(tree.usage.totalInput, { value: 605, recorded: 3 });
  assert.deepEqual(statistics({ input: 100, output: 10 }).summary.usage.inputCache, { read: 0, total: 0, recorded: 0 });

  // Recorded zero stays distinct from a missing field, and only provider totals count as confirmed.
  const zero = statistics({ input: 0, output: 0, reasoning: 0 });
  assert.deepEqual(zero.summary.usage.metrics.input, { value: 0, recorded: 1 });
  assert.deepEqual(zero.summary.usage.tokenMix.reasoning, { value: 0, recorded: 1 });
  assert.deepEqual(zero.summary.usage.metrics.totalTokens, { value: null, recorded: 0 });
  assert.deepEqual(zero.summary.usage.metrics.cost, { value: null, recorded: 0 });
  assert.equal(zero.summary.usage.providerCostRecords, 0);
  assert.equal(zero.summary.usage.records, 1);

  // A saved record without any usage is still an eligible record, and only provider totals are confirmed.
  const partial = sessionStatistics({}, [
    { line: 2, entry: { type: 'message', message: { role: 'assistant', usage: { output: 10, cost: { total: 0.5, totalFromProvider: true } } } } },
    { line: 3, entry: { type: 'message', message: { role: 'assistant', usage: { output: 5, cost: { total: 0.25 } } } } },
    { line: 4, entry: { type: 'message', message: { role: 'assistant' } } },
  ], 0, false);
  assert.deepEqual(partial.summary.usage.metrics.cost, { value: 0.75, recorded: 2 });
  assert.equal(partial.summary.usage.providerCostRecords, 1);
  assert.equal(partial.summary.usage.records, 3);
});
// @relation(RF-SWT-FLOOR-070, scope=range_end)

// @relation(RF-SWT-FLOOR-071, scope=range_start, role=Test)
test('the span ends at the last counted event, a repeated id is counted once and buckets floor at one second', () => {
  const rows = [
    { line: 1, entry: { id: 'early', timestamp: '2026-01-05T10:00:00Z', type: 'message',
      message: { role: 'assistant', content: [{ type: 'toolCall', name: 'read', id: 'c1' }] } } },
    { line: 2, entry: { id: 'early', timestamp: '2026-01-05T23:00:00Z', type: 'message', message: { role: 'assistant' } } },
    { line: 3, entry: { timestamp: '2026-01-05T11:00:00Z', type: 'message', message: { role: 'assistant' } } },
    { line: 4, entry: { timestamp: 'nonsense', type: 'message', message: { role: 'assistant' } } },
  ];
  const { summary } = sessionStatistics({ timestamp: '2026-01-05T09:00:00Z' }, rows, 2, false);
  assert.equal(summary.firstActivity, '2026-01-05T09:00:00.000Z');
  // The duplicate id is skipped before its later stamp can widen the span or add a response.
  assert.equal(summary.lastActivity, '2026-01-05T11:00:00.000Z');
  assert.equal(summary.spanMs, 2 * 60 * 60 * 1000);
  assert.equal(summary.assistantResponses, 3);
  assert.equal(summary.toolCalls, 1);
  assert.equal(summary.unreadable, 2);
  // A session without a parseable stamp reports no span rather than a zero span.
  const blank = sessionStatistics({}, [{ line: 1, entry: { timestamp: 'nonsense', type: 'message', message: { role: 'user' } } }], 0, false);
  assert.equal(blank.summary.firstActivity, null);
  assert.equal(blank.summary.lastActivity, null);
  assert.equal(blank.summary.spanMs, null);
  assert.deepEqual(blank.summary.activity.buckets, []);
  assert.equal(blank.summary.activity.widthMs, null);

  // Timeline buckets spread the recorded span, floor at one second and keep undated events apart.
  const stamp = second => `2026-01-05T10:00:${String(second).padStart(2, '0')}Z`;
  const activity = (id, timestamp, entry) => ({ line: 0, entry: { id, timestamp, ...entry } });
  const timeline = sessionStatistics({ timestamp: stamp(0) }, [
    activity('a', stamp(0), { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'read', id: 'c' }] } }),
    activity('b', stamp(19), { type: 'message', message: { role: 'toolResult', isError: true } }),
    activity('c', stamp(20), { type: 'compaction' }),
    activity('d', undefined, { type: 'message', message: { role: 'assistant' } }),
  ], 0, false);
  const { widthMs, buckets, undated } = timeline.summary.activity;
  assert.equal(widthMs, 1001);
  assert.equal(buckets.length, 20);
  assert.equal(buckets[0].responses, 1);
  assert.equal(buckets[0].toolCalls, 1);
  assert.equal(buckets[18].toolErrors, 1);
  assert.equal(buckets[19].compactions, 1);
  assert.equal(buckets.reduce((sum, bucket) => sum + bucket.responses, 0) + undated.responses, timeline.summary.assistantResponses);
  assert.deepEqual(undated, { responses: 1, toolCalls: 0, toolErrors: 0, compactions: 0, subagentSpawns: 0, subagentReturns: 0 });
  // A single recorded instant gets the one-second minimum width, never a zero-width window.
  const point = sessionStatistics({ timestamp: stamp(0) }, [], 0, false);
  assert.equal(point.summary.activity.widthMs, 1000);
  assert.equal(point.summary.activity.buckets.length, 1);
});
// @relation(RF-SWT-FLOOR-071, scope=range_end)

// @relation(RF-SWT-FLOOR-072, scope=range_start, role=Test)
test('only managed sessions project subagent spans and subagent activity counts', () => {
  const spawn = (id, agentId, title, timestamp) => ({ line: 0, entry: { id, timestamp, type: 'message',
    message: { role: 'toolResult', toolName: 'spawn_agent', isError: false,
      details: { agentID: agentId, title, status: 'staged' } } } });
  const returned = (id, agentId, timestamp) => ({ line: 0, entry: { id, timestamp, type: 'custom_message',
    customType: 'refainery-child-result', details: { source: 'harness-event', event: 'spawnFinished',
      result: { event: 'spawnFinished', agentInstanceId: agentId, title: 'Inspect', agent: 'worker',
        status: 'complete', report: 'Done' } } } });
  const rows = [
    spawn('s1', 'agent-002', 'Inspect', '2026-01-05T10:00:01Z'),
    spawn('s2', 'agent-002', 'Inspect renamed', '2026-01-05T10:00:02Z'),
    returned('r1', 'agent-002', '2026-01-05T10:00:09Z'),
    returned('r2', 'agent-002', '2026-01-05T10:00:11Z'),
    returned('r3', undefined, '2026-01-05T10:00:12Z'),
  ];
  const managed = sessionStatistics({ timestamp: '2026-01-05T10:00:00Z' }, rows, 0, true);
  // The first recorded title and the first recorded start and return stamps win for each agent id.
  assert.deepEqual(managed.summary.activity.delegations, [{ title: 'Inspect',
    startMs: Date.parse('2026-01-05T10:00:01Z'), endMs: Date.parse('2026-01-05T10:00:09Z') }]);
  const events = managed.events;
  assert.deepEqual(events.filter(event => event[1] === 'subagentSpawns').map(event => event[2]), [1, 1]);
  assert.equal(events.filter(event => event[1] === 'subagentReturns').length, 3);
  // The same saved records for an unmanaged session yield no delegation detail or subagent counts.
  const plain = sessionStatistics({ timestamp: '2026-01-05T10:00:00Z' }, rows, 0, false);
  assert.deepEqual(plain.summary.activity.delegations, []);
  assert.equal(plain.events.length, 0);
});
// @relation(RF-SWT-FLOOR-072, scope=range_end)

// @relation(RF-SWT-FLOOR-073, scope=range_start, role=Test)
test('tool calls and usage are broken down by their recorded name, provider and model', () => {
  const tallies = sessionStatistics({}, [{ line: 1, entry: { id: 'r1', type: 'message', message: { role: 'assistant', content: [
    { type: 'toolCall', name: 'read_file' }, { type: 'toolCall', name: 'read_file' }, { type: 'toolCall', name: '   ' },
    { type: 'toolCall' }, { type: 'text', text: 'prose' }, 'not-an-object', null,
  ] } } }, { line: 2, entry: { id: 'r2', type: 'message', message: { role: 'user', content: [
    { type: 'toolCall', name: 'read_file' },
  ] } } }], 0, false);
  assert.deepEqual(tallies.summary.byTool, [{ name: 'read_file', calls: 2, errors: 0 }, { name: null, calls: 2, errors: 0 }]);
  assert.equal(tallies.summary.toolCalls, 4);

  const stats = sessionStatistics({}, [
    { line: 4, entry: { type: 'message', message: { role: 'assistant', provider: 'alpha', responseModel: 'm-1',
      model: 'stale', timestamp: '2026-01-05T10:00:00Z', usage: { totalTokens: 10, cost: { total: 0.1 } } } } },
    { line: 5, entry: { type: 'message', message: { role: 'assistant', provider: 'other', model: 'm-2',
      usage: { totalTokens: 5 } } } },
    { line: 6, entry: { type: 'message', message: { role: 'assistant', provider: '   ', usage: { totalTokens: 1 } } } },
    { line: 7, entry: { type: 'message', message: { role: 'toolResult', provider: 'other', model: 'm-2',
      usage: { totalTokens: 2 } } } },
    { line: 8, entry: { type: 'message', message: { role: 'user', provider: 'other', model: 'm-2',
      usage: { totalTokens: 99 } } } },
  ], 0, false);
  // Only assistant responses are retained per-response and the recorded response model wins.
  assert.deepEqual(stats.responses.map(({ line, timestamp, provider, model, usage }) =>
    [line, timestamp, provider, model, usage?.tokens ?? null]), [
    [4, '2026-01-05T10:00:00.000Z', 'alpha', 'm-1', { totalTokens: 10 }],
    [5, null, 'other', 'm-2', { totalTokens: 5 }],
    [6, null, null, null, { totalTokens: 1 }],
  ]);
  assert.deepEqual(stats.summary.byModel.map(group => [group.provider, group.model,
    group.usage.metrics.totalTokens, group.usage.records]), [
    ['alpha', 'm-1', { value: 10, recorded: 1 }, 1],
    ['other', 'm-2', { value: 7, recorded: 2 }, 2],
    [null, null, { value: 1, recorded: 1 }, 1],
  ]);
  // The breakdowns reconcile to the session totals and the assistant split; other roles stay out.
  assert.deepEqual(stats.summary.usage.metrics.totalTokens, { value: 18, recorded: 4 });
  assert.deepEqual(stats.summary.assistantUsage.metrics.totalTokens, { value: 16, recorded: 3 });
  assert.deepEqual(stats.summary.otherUsage.metrics.totalTokens, { value: 2, recorded: 1 });
  assert.equal(stats.summary.usage.records, 4);
  assert.deepEqual(stats.pricingRecords.map(record => [record.provider, record.model, record.tokens.totalTokens]), [
    ['alpha', 'm-1', 10], ['other', 'm-2', 5], [null, null, 1], ['other', 'm-2', 2],
  ]);
});
// @relation(RF-SWT-FLOOR-073, scope=range_end)

// @relation(RF-SWT-FLOOR-074, scope=range_start, role=Test)
test('combining sessions spans the members and never invents missing coverage', () => {
  const session = (first, last) => sessionStatistics({ timestamp: first }, [{ line: 1, entry: {
    timestamp: last, type: 'message', message: { role: 'assistant', provider: 'p', model: 'm', content: [
      { type: 'toolCall', name: 'read_file', id: 'c' }] } } }], 0, false);
  const a = session('2026-01-05T10:00:00Z', '2026-01-05T10:10:00Z');
  const b = session('2026-01-05T09:00:00Z', '2026-01-05T09:30:00Z');
  const combined = combineStatistics([a, b]);
  assert.equal(combined.firstActivity, '2026-01-05T09:00:00.000Z');
  assert.equal(combined.lastActivity, '2026-01-05T10:10:00.000Z');
  // Overlapping members are measured first-start to last-end, not by summing their spans.
  assert.equal(combined.spanMs, 70 * 60 * 1000);
  assert.notEqual(combined.spanMs, a.summary.spanMs + b.summary.spanMs);
  assert.equal(combined.assistantResponses, 2);
  assert.equal(combined.toolCalls, 2);
  assert.deepEqual(combined.byModel.map(group => [group.provider, group.model, group.usage.records]), [['p', 'm', 2]]);
  assert.deepEqual(combined.byTool, [{ name: 'read_file', calls: 2, errors: 0 }]);
  // Nothing recorded stays missing rather than becoming a zero total.
  assert.deepEqual(combined.usage.metrics.cost, { value: null, recorded: 0 });
  assert.deepEqual(combined.usage.metrics.totalTokens, { value: null, recorded: 0 });
  assert.equal(combineStatistics([]).spanMs, null);
  assert.deepEqual(combineStatistics([]).byTool, []);
});

// @relation(RF-SWT-FLOOR-184, scope=range_start, role=Test)
test('failed results count once, independent of requested calls and recorded time', () => {
  const record = (id, message) => ({ line: 1, entry: { type: 'message', id, message } });
  const failed = { role: 'toolResult', isError: true, toolName: 'read' };
  const a = sessionStatistics({}, [record('a', { role: 'assistant', content: [
    { type: 'toolCall', name: 'read' }, { type: 'toolCall', name: 'write' }] }),
    record('b', failed), record('b', failed), record('c', { ...failed, toolName: ' ' })], 0, true);
  const b = sessionStatistics({}, [record('b', failed), record('d', { ...failed, isError: false })], 0, true);
  const total = combineStatistics([a, b]);
  assert.equal(total.toolErrors, 3);
  assert.equal(total.activity.undated.toolErrors, 3);
  assert.deepEqual(total.byTool, [{ name: 'read', calls: 1, errors: 2 },
    { name: 'write', calls: 1, errors: 0 }, { name: null, calls: 0, errors: 1 }]);
});
// @relation(RF-SWT-FLOOR-184, scope=range_end)
// @relation(RF-SWT-FLOOR-074, scope=range_end)
