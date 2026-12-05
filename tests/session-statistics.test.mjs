import assert from 'node:assert/strict';
import test from 'node:test';
import { combineStatistics, sessionStatistics } from '../source/backend/session-statistics.ts';

const statistics = (...usages) => sessionStatistics({}, usages.map((usage, index) => ({
  line: index + 2, entry: { type: 'message', message: { role: 'assistant', usage } },
})), 0, false);

test('the token mix splits reasoning per response and the cache rate uses matching complete records', () => {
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
});
