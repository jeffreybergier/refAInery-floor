// Opt-in production acceptance test. Never run from CI or the offline suites.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { sessionExcerpt } from '../source/backend/session-preview.ts';
import { finalAnswer } from '../source/backend/agent-workflow.ts';

const origin = 'http://127.0.0.1:8000';
const home = homedir();
const json = async path => JSON.parse(await readFile(join(home, path), 'utf8'));
async function api(path, body) {
  const response = await fetch(origin + '/api/' + path, { redirect: 'error', signal: AbortSignal.timeout(30000),
    ...(body && { method: 'POST', headers: { origin, 'content-type': 'application/json', 'X-RefAInery-Request': 'submit' }, body: JSON.stringify(body) }) });
  assert(response.ok, `${path}: HTTP ${response.status}`);
  return response.json();
}

// @relation(RF-SYST-046, scope=range_start, role=Test)
const goal = `Gufo delegation acceptance test. Delegate two independent calculations to two separate workers, one calculation each: ALPHA is 37 times 19; BETA is 41 times 23. Ask each worker to return its label and number only. Do not use files, shell, network or external services. Wait for both actual worker answers, verify them and report ALPHA, BETA and their sum as TOTAL. Include each label and number in the final answer.`;
const [mode, key] = process.argv.slice(2);
assert(['--submit-live', '--verify'].includes(mode) && /^[a-zA-Z0-9-]+$/.test(key ?? ''),
  'Pass --submit-live <unique-operation-id> or --verify <existing-request-id>');
const db = new DatabaseSync(join(home, '.local/state/refainery/coordinator.sqlite'), { readOnly: true });
let requestId = key;
if (mode === '--submit-live') {
  const settings = await api('config?refresh=1');
  assert.equal(settings.toolCatalogVersion, 'refainery-tools-v21');
  const host = await json('.config/refainery/host.json');
  assert.equal(host.defaultModel.provider, 'gufo');
  const profile = await json('.pi/agent/models.json');
  assert.equal(new URL(profile.providers.gufo.baseUrl).origin, 'http://127.0.0.1:8080');
  for (const id of ['gufo', 'gufo-agent']) {
    const role = settings.agents.find(item => item.id === id);
    assert(role && (role.model === null || /^gufo(?:\/|$)/.test(role.model)));
    assert.deepEqual(role.allowedAgents, id === 'gufo' ? ['gufo-agent'] : []);
    assert.equal(role.availableTools.includes('update_goal'), id === 'gufo');
    assert(!role.availableTools.includes('agent_type_list'));
  }
  assert.deepEqual(await api('requests'), [], 'Do not compete with active work');
  ({ requestId } = await api('requests', { root: 'gufo', goal, operationId: key }));
  console.log('Submitted', requestId);
}
const lookup = db.prepare(`SELECT q.status, q.time_bound, r.checkpoint FROM requests q LEFT JOIN runs r ON r.id=q.run_id WHERE q.id=? AND q.prompt=?`);
let row;
for (let attempt = 0; attempt < 300; attempt++) {
  row = lookup.get(requestId, goal);
  assert(row, 'Unknown acceptance request');
  if (!['running', 'queued'].includes(row.status)) break;
  await delay(2000);
}
db.close();
assert.equal(row.status, 'completed', 'Inspect this request; the observer never cancels or retries it');
assert.equal(row.time_bound, 'unbound');
const state = JSON.parse(row.checkpoint);
const [root, ...children] = state.agents;
// The original acceptance run predates the GUFO role names.
const historical = mode === '--verify' && root.agent === 'programmer';
if (!historical) assert.equal(root.agent, 'gufo');
assert.equal(children.length, 2);
assert.equal(new Set(state.agents.map(a => a.sessionId)).size, 3);
// Accept either a bare value or the worked expression Gufo sometimes
// includes. Do not match a later label's value or a substring of a number.
function hasResult(text, label, value) {
  const normalized = text.replace(/[*`_]/g, '').replace(/(\d),(?=\d{3}\b)/g, '$1');
  return new RegExp(`\\b${label}\\b[ \\t:=–—]*(?:[\\d ×x+.-]+=[ \\t]*)?${value}\\b(?!\\.\\d)`, 'i').test(normalized);
}
const expected = new Map([['ALPHA', 703], ['BETA', 943]]);
for (const agent of state.agents) {
  assert.equal(agent.result.status, 'complete');
  const entries = (await readFile(agent.sessionFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(entries[0].id, agent.sessionId);
  const replies = entries.map(e => e.message).filter(m => m?.role === 'assistant');
  assert(replies.every(m => m.provider === 'gufo'));
  assert.equal(finalAnswer(replies.at(-1)), agent.result.report);
  const calls = replies.flatMap(m => m.content.filter(b => b.type === 'toolCall'));
  if (agent !== root) {
    assert.equal(agent.parentId, root.id);
    assert.equal(agent.agent, historical ? 'worker' : 'gufo-agent');
    assert.equal(calls.length, 0);
    const label = [...expected.keys()].find(label => hasResult(agent.result.report, label, expected.get(label)));
    assert(label, 'Missing or incorrect worker calculation');
    expected.delete(label);
    continue;
  }
  assert(calls.every(c => ['spawn_agent', 'get_goal', 'list_agents', 'wait_agent', 'update_goal'].includes(c.name)));
  assert.equal(calls.filter(c => c.name === 'spawn_agent').length, 2);
  const updates = calls.filter(c => c.name === 'update_goal');
  assert.deepEqual(updates.map(c => c.arguments), [{ status: 'complete' }]);
  const before = entries.slice(0, entries.findIndex(e => e.message?.content?.some?.(b => b.id === updates[0].id)));
  const reports = before.flatMap(e => {
    const data = (e.message ?? e).details?.result;
    return data?.event === 'agent_returned' ? data.children ?? [data] : [];
  });
  for (const child of children) assert.equal(reports.filter(r => r.agentInstanceId === child.id && r.report === child.result.report).length, 1);
  for (const [label, value] of [...expected, ['TOTAL', 1646]]) {
    assert(hasResult(agent.result.report, label, value), `Missing or incorrect ${label}`);
  }
}
assert.equal(expected.size, 0);
// HELM consumes this same session projection. Check the surfaced result,
// not just the internal workflow checkpoint. Allow the index to catch up.
const preview = sessionExcerpt(root.result.report, 320);
let visible;
for (let i = 0; i < 15; i++) {
  const { sessions } = await api('pi-sessions');
  visible = sessions.find(s => s.managed?.requestId === requestId && s.managed.isRoot);
  if (visible?.managed.report === preview) break;
  await delay(1000);
}
assert.equal(visible?.managed.report, preview);
console.log('PASS', requestId, state.runId, root.result.report);
// @relation(RF-SYST-046, scope=range_end)
