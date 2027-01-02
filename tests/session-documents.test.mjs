import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import MarkdownIt from 'markdown-it';
import { transcriptPage, workflowReceipts } from '../source/backend/session-transcript.ts';
import { renderSessionMarkdown } from '../source/backend/session-markdown.ts';
import { boxTableFixture, entry, header, message } from './helpers/pi-sessions.mjs';

const fixture = name => JSON.parse(readFileSync(new URL(`../../refAInery-spec/fixtures/document-read/${name}.json`, import.meta.url)));
const source = fixture('sources').floor;
const wire = fixture('wire').exchanges.floor;
const filters = { tier: 4, order: 'asc', errors: true, usage: false, documents: true };
const managed = { agentId: 'agent-001' };
const project = (entries, overrides, owner = managed) => {
  const branch = entries.map((entry, i) => ({ entry, line: i + 2 }));
  return transcriptPage(branch, owner, owner ? 2 : undefined, { ...filters, ...overrides }, 0,
    workflowReceipts(branch, owner, new Map([['delegate', 'agent-002']]))).entries;
};
const bodies = card => card.body.map(({ document }) => document?.markdown);
const markdown = new MarkdownIt({ html: false, linkify: true });

// @relation(RF-SW-TEST-FLOOR-DOC-001, scope=range_start, role=Test)
test('authored projection preserves saved goal, follow-up, steering, delegation, returned report and summary', () => {
  const [goal, followup, steer, report, summary] = source.authored;
  const saved = [message('user', 'goal', null, goal), message('user', 'follow', 'goal', followup),
    entry('custom', 'steer', 'follow', { customType: 'refainery-steering', data: { message: steer } }),
    entry('message', 'delegate', 'steer', { message: { role: 'assistant', content: [{ type: 'toolCall', name: 'spawn_agent',
      id: 'delegate', arguments: { message: report, agent_type: 'reader' } }] } }),
    entry('message', 'receipt', 'delegate', { message: { role: 'toolResult', toolName: 'spawn_agent', toolCallId: 'delegate',
      details: { status: 'staged', title: 'Read', agentID: 'agent-002' } } }),
    entry('custom_message', 'return', 'receipt', { customType: 'refainery-child-result', content: 'RAW DELIVERY', details: {
      source: 'harness-event', event: 'agent_returned', result: { event: 'agent_returned', children: [
        { agentInstanceId: 'agent-002', agent: 'reader', title: 'Read', status: 'failed', report },
      ] },
    } }),
    entry('compaction', 'compact', 'return', { summary }),
  ];
  const original = structuredClone(saved);
  const cards = project(saved, { tier: 2, errors: false });
  assert.deepEqual(cards.map(card => card.kind), ['goal', 'prompt', 'steering', 'spawn', 'report']);
  assert.deepEqual(cards.flatMap(bodies), [goal, followup, steer, report, report]);
  assert.equal(cards[3].delegationId, 'agent-002');
  assert.equal(cards[4].failed, true);
  assert.equal(cards[4].returnedBy, 'agent-002');
  assert.equal(cards[4].actor, 'agent');
  assert.equal(cards[2].actor, 'user');
  assert.equal(cards[3].actor, 'agent');
  const activity = project(saved);
  assert.ok(!activity.some(c => c.title === 'Harness message' || c.context === 'spawn_agent'));
  assert.equal(project(saved, {}, { agentId: 'agent-002' })[0].actor, 'agent');
  const restarted = structuredClone(saved);
  restarted[5].details.harnessPrompt = 'Restart guidance';
  for (const tier of [2, 3, 4]) {
    const notices = project(restarted, { tier }).filter(c => c.title === 'Harness message');
    assert.deepEqual(notices.flatMap(bodies), ['Restart guidance']);
  }
  const notice = entry('custom_message', 'notice', null, { customType: 'restart', content: 'Restart guidance' });
  assert.deepEqual(project([notice]).flatMap(bodies), ['Restart guidance']);
  assert.deepEqual(bodies(project(saved).at(-1)), [summary]);
  const outcome = message('assistant', 'final', 'compact', 'Final report');
  outcome.message.stopReason = 'stop';
  const goalView = [...saved, entry('custom', 'time', 'compact', { customType: 'refainery-budget', data: { text: 'Budget' } }),
    entry('message', 'submit', 'time', { message: { role: 'assistant', content: [{ type: 'toolCall', name: 'update_goal', id: 'finish' }] } }),
    entry('message', 'saved', 'submit', { message: { role: 'toolResult', toolName: 'update_goal', toolCallId: 'finish',
      details: { saved: true, instanceId: 'agent-001', status: 'complete' } } }), { ...outcome, parentId: 'saved' }];
  for (const errors of [false, true]) {
    const entries = project(goalView, { tier: 1, errors });
    assert.deepEqual(entries.map(c => c.kind), ['goal', 'prompt', 'steering', 'agent-activity', 'report']);
    assert.equal(entries[3].context, '1 Delegated · 1 Failed');
    assert.equal(entries[3].line, cards[3].line);
    assert.deepEqual(entries.flatMap(bodies), [goal, followup, steer, 'Final report']);
  }
  assert.deepEqual(saved, original);
});
// @relation(RF-SW-TEST-FLOOR-DOC-001, scope=range_end)

test('Goal summarizes direct delegations once in either order, excluding unlinked outcomes', () => {
  const saved = [message('user', 'goal', null, 'Goal')];
  const summarize = (order, outcomes) => {
    const branch = saved.map((entry, i) => ({ entry, line: i + 2 }));
    const receipts = workflowReceipts(branch, managed, undefined, outcomes);
    return transcriptPage(branch, managed, 2, { ...filters, tier: 1, order }, 0, receipts).entries
      .filter(c => c.kind === 'agent-activity');
  };
  assert.deepEqual(summarize('asc'), []);
  const outcomes = new Map([['unrelated', 'failed']]);
  for (let i = 0; i < 88; i++) {
    const id = `child${i}`;
    outcomes.set(id, i < 85 ? 'complete' : 'interrupted');
    saved.push(entry('message', id, saved.at(-1).id, { message: { role: 'assistant', content: [
      { type: 'toolCall', name: 'spawn_agent', id, arguments: { message: 'Task', agent_type: 'reader' } }] } }),
    entry('message', `ack${i}`, id, { message: { role: 'toolResult', toolName: 'spawn_agent', toolCallId: id,
      details: { status: 'staged', title: 'Review', agentID: id } } }));
  }
  for (const order of ['asc', 'desc']) {
    const summary = summarize(order, outcomes);
    assert.equal(summary.length, 1);
    assert.equal(summary[0].line, 4);
    assert.equal(summary[0].context, '88 Delegated · 85 Completed\n3 Interrupted');
  }
  outcomes.set('child87', 'running');
  assert.match(summarize('asc', outcomes)[0].context, /2 Interrupted · 1 Running/);
  outcomes.set('child86', 'queued');
  outcomes.set('child85', 'waiting');
  outcomes.set('child84', 'skipped');
  assert.equal(summarize('asc', outcomes)[0].context,
    '88 Delegated · 84 Completed\n1 Cancelled · 1 Queued\n1 Running · 1 Waiting');
});

test('managed documents carry stable part keys and never carry private thinking', () => {
  const saved = [entry('message', 'mixed', null, { message: { role: 'assistant', usage: { input: 1 }, content: [
    { type: 'thinking', thinking: 'SECRET' }, { type: 'text', text: 'public' }] } }),
    entry('custom', 'notice', 'mixed', { customType: 'refainery-budget', data: { text: 'Operator steering' } })];
  const all = project(saved, { order: 'desc' });
  assert.doesNotMatch(JSON.stringify(all), /SECRET/);
  assert.equal(all.find(c => c.kind === 'steering').actor, 'harness');
  assert.equal(all.find(c => c.kind === 'thinking').characters, 6);
  const answer = all.find(c => c.kind === 'answer');
  assert.ok(answer.partKey);
  assert.equal(answer.partKey, project(saved, { tier: 2 })[0].partKey);
});

// @relation(RF-SW-TEST-FLOOR-DOC-002, RF-SW-TEST-FLOOR-DOC-003, RF-SW-TEST-DOC-002, scope=range_start, role=Test)
test('ordered cards preserve text, image slots and tool boundaries; literal Markdown copies exactly', () => {
  const [command, output, diff, diagnostic] = source.literal;
  const other = '**A reply**';
  const saved = [entry('message', 'mix', null, { message: { role: 'assistant', provider: 'demo', model: 'agent', content: [
    { type: 'text', text: source.authored[0] }, { type: 'toolCall', name: 'demo', arguments: { command } },
    { type: 'image', mimeType: 'image/png', data: 'do-not-transfer' }, { type: 'text', text: other },
    { type: 'thinking', redacted: true, thinking: 'do-not-disclose' },
  ], usage: { input: 1 }, errorMessage: diagnostic } }),
  entry('message', 'tool', 'mix', { message: { role: 'toolResult', toolName: 'demo', content: [{ type: 'text', text: output }, { type: 'text', text: diff }] } }),
  entry('message', 'shell', 'tool', { message: { role: 'bashExecution', command, output: output + '\r\n\r', exitCode: 0 } })];
  const cards = project(saved);
  assert.deepEqual(cards.map(card => card.kind), ['answer', 'call', 'answer', 'thinking', 'error', 'usage', 'result', 'result']);
  assert.equal(cards[2].line, cards[0].line);
  assert.equal(cards[2].timestamp, header('').timestamp);
  assert.deepEqual(cards[0].body[0], wire.result.entries[0].body[0]);
  assert.deepEqual(cards[2].body, wire.result.entries[0].body.slice(2));
  assert.deepEqual(cards[6].body[0], wire.result.entries[0].body[1]);
  assert.equal(cards[2].context, 'demo / agent');
  const literal = card => bodies(card).map(value => {
    const [code] = markdown.parse(value, {});
    assert.equal(code.type, 'fence');
    assert.equal(code.info, '');
    return code.content.slice(0, -1); // Strip only the structural LF before the closing fence.
  });
  assert.deepEqual(literal(cards[1]), [JSON.stringify({ command }, null, 2)]);
  assert.deepEqual(literal(cards[4]), [diagnostic]);
  assert.deepEqual(literal(cards[6]), [output, diff]);
  assert.deepEqual(literal(cards[7]), [command, output + '\n\n']);
  assert.deepEqual(project(saved, { order: 'desc' }).map(card => card.kind),
    ['result', 'result', 'usage', 'answer', 'call', 'answer', 'thinking', 'error']);
  assert.deepEqual(project(saved, { tier: 2, errors: false }).map(card => card.kind), ['answer']);
  assert.doesNotMatch(JSON.stringify(cards), /do-not-(transfer|disclose)/);
});
// @relation(RF-SW-TEST-FLOOR-DOC-002, RF-SW-TEST-FLOOR-DOC-003, RF-SW-TEST-DOC-002, scope=range_end)

// @relation(RF-SW-TEST-FLOOR-DOC-002, RF-SW-TEST-FLOOR-DOC-003, RF-SW-TEST-DOC-002, scope=line, role=Test)
test('wire normalization replaces invalid scalars without losing real emoji or exact literal spacing', () => {
  const text = '  \t日\r\n😀\ud800\0\r' + '`'.repeat(100) + '  \n';
  const normalized = '  \t日\n😀\ufffd\ufffd\n' + '`'.repeat(100) + '  \n';
  const [answer, tool] = project([message('assistant', 'a', null, text),
    entry('message', 'b', 'a', { message: { role: 'toolResult', content: text } })]);
  assert.equal(bodies(answer)[0], normalized);
  const [code] = markdown.parse(bodies(tool)[0], {});
  assert.equal(code.markup.length, 101);
  assert.equal(code.content, normalized + '\n');
});

// @relation(RF-SW-TEST-FLOOR-DOC-004, scope=range_start, role=Test)
test('only complete aligned prose frames turn into portable pipe tables', () => {
  const pipe = '| Authored | **Value** |\n| --- | --- |\n| Tea | 500 |';
  const misaligned = source.frames[0].input.replace('│ Tea  │ 500   │', '│ Tea │ 500    │');
  const nested = source.frames[0].input.replace(/^/gm, '> ');
  const inputs = [...source.frames, { input: misaligned, table: false }, { input: pipe, table: true },
    { input: boxTableFixture, table: true }, { input: nested, table: true }];
  for (const { input, table } of inputs) {
    const [card] = project([message('user', 'frame', null, input)]);
    const [value] = bodies(card);
    assert.equal(markdown.parse(value, {}).some(token => token.type === 'table_open'), table, input);
    if (!table || input === pipe) assert.equal(value, input);
  }
  const [card] = project([message('user', 'frame', null, `Before:\n${source.frames[0].input}\nAfter.`)]);
  const html = markdown.render(bodies(card)[0]);
  assert.match(html, /<p>Before:<\/p>\s*<table>/);
  assert.match(html, /<td>Tea<\/td>\s*<td>500<\/td>/);
  assert.match(html, /<\/table>\s*<p>After\.<\/p>/);
  const [indented] = project([message('user', 'frame', null, `Before:\n${boxTableFixture}\nAfter.`)]);
  assert.match(markdown.render(bodies(indented)[0]), /<p>Before:<\/p>\s*<table>/);
  const [tool] = project([entry('message', 'tool', null, { message: { role: 'toolResult', content: source.frames[0].input } })]);
  assert.equal(markdown.parse(bodies(tool)[0], {})[0].type, 'fence');
});
// @relation(RF-SW-TEST-FLOOR-DOC-004, scope=range_end)

// @relation(RF-SW-TEST-FLOOR-DOC-005, scope=range_start, role=Test)
test('forged image and action markup has no FLOOR resource or action authority', () => {
  const text = `${source.inert}\n\n<form action="/api/goals"><button>Submit</button></form>`;
  const [card] = project([message('user', 'inert', null, text)]);
  assert.deepEqual(card.body.map(piece => [piece.format, piece.document.assets]), [['document', []]]);
  assert.equal(bodies(card)[0], text); // rf-md-1 image syntax is descriptive for non-REC owners.
  const html = renderSessionMarkdown(text);
  assert.match(html, /\[Image: remote\]/);
  assert.doesNotMatch(html, /<img|<form|<button|href=|src=/);
});
// @relation(RF-SW-TEST-FLOOR-DOC-005, scope=range_end)
