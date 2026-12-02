import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureGuidance } from './helpers/guidance.mjs';
import { ToolOnlyRounds, toolOnlyRoundInterval } from '../source/backend/tool-only-rounds.ts';
const { toolOnlyLoopPrompt } = fixtureGuidance;
const fauxText = text => ({ type: 'text', text });
const fauxThinking = thinking => ({ type: 'thinking', thinking });
const fauxAssistantMessage = (content, options = {}) => ({ role: 'assistant', provider: 'fixture',
  stopReason: 'toolUse', content: typeof content === 'string' ? [fauxText(content)] : content, ...options });
const round = (extra = [], options = {}) => fauxAssistantMessage([
  ...extra, { type: 'toolCall', name: 'get_goal' }, { type: 'toolCall', name: 'agent_type_list' },
], options);

// @relation(RF-SWT-FLOOR-061, scope=line, role=Test)
test('counter counts rounds, ignores thinking/whitespace, and resets after prompting', () => {
  assert.equal(toolOnlyRoundInterval, 20);
  assert.equal(typeof toolOnlyLoopPrompt, 'string');
  assert(toolOnlyLoopPrompt.trim());
  const counter = new ToolOnlyRounds();
  for (let i = 0; i < 19; i++) counter.observe(round([fauxThinking('Thinking is not an answer.'), fauxText(' \n\t')]));
  assert.equal(counter.due, false, '38 tool calls are only 19 rounds');
  counter.observe(round()); assert.equal(counter.due, true);
  counter.prompted(); assert.equal(counter.due, false);
  for (let i = 0; i < 19; i++) counter.observe(round());
  assert.equal(counter.due, false);
  counter.observe(round()); assert.equal(counter.due, true);
});

// @relation(RF-SWT-FLOOR-061, scope=line, role=Test)
test('any non-whitespace model text resets, including text mixed with tools', () => {
  for (const message of [round([fauxText('.')]), fauxAssistantMessage('Answer', { stopReason: 'stop' })]) {
    const counter = new ToolOnlyRounds();
    for (let i = 0; i < 19; i++) counter.observe(round());
    counter.observe(message);
    for (let i = 0; i < 19; i++) counter.observe(round());
    assert.equal(counter.due, false);
    counter.observe(round()); assert.equal(counter.due, true);
  }
});

// @relation(RF-SWT-FLOOR-061, scope=line, role=Test)
test('harness text/tools, empty replies, thinking-only replies, and failed attempts do not advance/reset the streak', () => {
  const counter = new ToolOnlyRounds();
  for (let i = 0; i < 19; i++) counter.observe(round());
  counter.observe({ ...round([fauxText('Harness message')]), provider: 'refainery' });
  counter.observe(fauxAssistantMessage([], { stopReason: 'stop' }));
  counter.observe(fauxAssistantMessage([fauxThinking('Reasoning only')], { stopReason: 'stop' }));
  for (const stopReason of ['error', 'aborted', 'length']) counter.observe(round([], { stopReason }));
  assert.equal(counter.due, false);
  counter.observe(round()); assert.equal(counter.due, true);
});
