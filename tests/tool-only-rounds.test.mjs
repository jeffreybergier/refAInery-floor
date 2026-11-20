import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { ToolOnlyRounds, toolOnlyRoundInterval } from '../source/backend/tool-only-rounds.ts';
import { PiAdapter } from '../source/backend/pi.ts';
import { digest } from '../source/backend/journal.ts';
import { testConfiguration, testWorkflow, boundAgent } from './helpers/catalog.mjs';
import { workflowText } from '../source/extensions/workflow.ts';
import { ScriptedResponses } from '../source/backend/scenario.ts';
import { runOnce } from '../source/backend/runner.ts';
import { Store } from '../source/backend/storage.ts';
import { loadProduction, loadRun } from '../source/backend/workflow.ts';
import { readSession } from '../source/backend/sessions.ts';
import { nativeItem } from '../source/backend/timeline-record.ts';
import { summarize } from '../source/backend/timeline-summary.ts';

const { toolOnlyLoopPrompt } = workflowText;
const round = (extra = [], options = {}) => fauxAssistantMessage([
  ...extra, fauxToolCall('get_goal', {}, { id: 'call-a' }), fauxToolCall('get_goal', {}, { id: 'call-b' }),
], { stopReason: 'toolUse', ...options });
const work = (agent = 'root', text) => ({ agent, tool: 'get_goal', arguments: {}, ...(text === undefined ? {} : { text }) });
const finish = (agent = 'root') => ({ agent, tool: 'update_goal', arguments: { status: 'complete', report: `${agent} completed.` } });
const spawn = text => ({ agent: 'root', ...(text ? { text } : {}), tool: 'spawn_agent',
  arguments: { kind: 'worker', title: 'Child work', goal: 'Complete your assignment.' } });
const repeat = (n, agent = 'root') => Array.from({ length: n }, () => work(agent));
const textOf = message => typeof message.content === 'string' ? message.content
  : (message.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');
const hasPrompt = context => context.messages.some(m => m.role === 'user' && textOf(m) === toolOnlyLoopPrompt);
const checks = entries => entries.filter(e => e.type === 'custom_message' && e.customType === 'refainery-tool-loop-check');

async function setup(t, responses, mutate = message => message) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-tool-only-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'config'), storage = join(dir, 'storage');
  await mkdir(join(config, 'agents'), { recursive: true }); await mkdir(storage);
  await writeFile(join(config, 'agents.json'), JSON.stringify({ schemaVersion: 3, rootAgent: 'root', agents: ['root', 'worker'] }));
  for (const id of ['root', 'worker']) {
    await writeFile(join(config, 'agents', `${id}.yaml`), stringify({ schemaVersion: 3, id, name: id,
      extends: 'builtin:agent', availableTools: ['get_goal', 'update_goal', ...(id === 'root' ? ['spawn_agent'] : [])],
      allowedAgents: id === 'root' ? ['worker'] : [],
      prompts: {
        firstPrompt: { text: 'Do the assigned work.', tools: ['get_goal', 'get_goal'] },
        firstReply: { text: 'Harness seed, not model output.', tools: ['get_goal'] },
        spawnFinished: { text: 'Review the child report.', tools: ['get_goal'] },
      } }));
  }
  const model = JSON.parse(await readFile('/app/tests/fixtures/config/model.json', 'utf8'));
  const contexts = [];
  const original = ScriptedResponses.prototype.bind;
  t.mock.method(ScriptedResponses.prototype, 'bind', function(faux) {
    const set = faux.setResponses.bind(faux);
    return original.call(this, { ...faux, setResponses: values => set(values.map((response, index) => context => {
      contexts.push(structuredClone(context));
      return mutate(response(context), index);
    })) });
  });
  const options = { config, storage, prompt: 'Offline loop-check goal', apiKey: '', selectedModel: model.model,
    registryURL: join('/app/tests/fixtures/config', model.registry),
    scenario: { prompt: 'Offline loop-check goal', responses } };
  const saved = async () => {
    const store = new Store(storage), data = await loadProduction(store);
    const run = await loadRun(store, data.runs[0].id);
    const sessions = await Promise.all(run.sessions.map(p => readSession(store, `runs/${run.state.runId}`, p)));
    return { ...run, sessions };
  };
  return { options, contexts, saved };
}

test('counter counts rounds, ignores thinking/whitespace, and resets after prompting', () => {
  assert.equal(toolOnlyRoundInterval, 20);
  assert.match(toolOnlyLoopPrompt, /\S/, 'the shipped loop-check prompt is authored, not blank');
  const counter = new ToolOnlyRounds();
  for (let i = 0; i < 19; i++) counter.observe(round([fauxThinking('Thinking is not an answer.'), fauxText(' \n\t')]));
  assert.equal(counter.due, false, '38 tool calls are only 19 rounds');
  counter.observe(round()); assert.equal(counter.due, true);
  counter.prompted(); assert.equal(counter.due, false);
  for (let i = 0; i < 19; i++) counter.observe(round());
  assert.equal(counter.due, false);
  counter.observe(round()); assert.equal(counter.due, true);
});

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

test('real Pi injects after the full twentieth batch, persists before inference, and does not cancel', async t => {
  const { options, contexts, saved } = await setup(t, [...repeat(20), finish()], (message, index) => {
    if (index < 20) message.content.push(fauxThinking('Reasoning'), fauxText(' \n'),
      fauxToolCall('get_goal', {}, { id: `extra-${index}` }));
    return message;
  });
  await runOnce(options);
  assert(contexts.slice(0, 20).every(c => !hasPrompt(c)));
  const run = await saved(), entries = run.sessions[0].entries;
  assert(hasPrompt(contexts[20]));
  assert.equal(run.state.status, 'completed'); assert.equal(run.inferences.length, 21);
  assert.equal(checks(entries).length, 1);
  assert.equal(checks(entries)[0].content, toolOnlyLoopPrompt);
  const index = entries.findIndex(e => e.customType === 'refainery-tool-loop-check');
  assert.equal(entries[index - 1].message.role, 'toolResult');
  assert.equal(entries[index - 1].message.toolCallId, 'extra-19', 'waits for the second tool result');
  assert.equal(entries.slice(0, index).filter(e => e.message?.role === 'assistant' && e.message.provider !== 'refainery').length, 20);
  const nextInference = run.journalEntries.find(e => e.type === 'inference' && e.data.id === run.inferences[20].id);
  const priorPublications = run.journalEntries.filter(e => e.type === 'session' && e.sequence < nextInference.sequence);
  assert(priorPublications.at(-1).data.entries > entries.indexOf(checks(entries)[0]),
    'steering must be durably published before the next inference intent');
  const card = nativeItem(checks(entries)[0]);
  assert.equal(card.title, 'Tool-only Loop Check');
  assert.equal(summarize(card).level, 2); assert.equal(card.isError, undefined);
});

test('injected prompt and harness seeds do not reset the next twenty-round streak', async t => {
  const { options, contexts, saved } = await setup(t, [...repeat(40), finish()]);
  await runOnce(options);
  assert(contexts.slice(0, 20).every(c => !hasPrompt(c)));
  assert(hasPrompt(contexts[20]));
  const run = await saved(), entries = run.sessions[0].entries;
  assert.equal(checks(entries).length, 2);
  const rounds = checks(entries).map(check => entries.slice(0, entries.indexOf(check))
    .filter(e => e.message?.role === 'assistant' && e.message.provider !== 'refainery').length);
  assert.deepEqual(rounds, [20, 40]); assert.equal(run.inferences.length, 41);
});

test('one character of answer text mixed with tools resets the real counter', async t => {
  const { options, contexts, saved } = await setup(t, [...repeat(19), work('root', '.'), ...repeat(20), finish()]);
  await runOnce(options);
  assert(contexts.slice(0, 40).every(c => !hasPrompt(c)));
  assert(hasPrompt(contexts[40]));
  assert.equal(checks((await saved()).sessions[0].entries).length, 1);
});

test('a twentieth-round goal submission never queues an extra prompt or model call', async t => {
  const { options, contexts, saved } = await setup(t, [...repeat(19), finish()]);
  await runOnce(options);
  const run = await saved();
  assert.equal(run.state.status, 'completed'); assert.equal(run.inferences.length, 20);
  assert(contexts.every(c => !hasPrompt(c))); assert.equal(checks(run.sessions[0].entries).length, 0);
});

test('empty 400 error after nineteen tool rounds is not counted and never prompts/retries', async t => {
  const { options, contexts, saved } = await setup(t, [...repeat(19), { agent: 'root', error: 'invalid request (400)' }]);
  await assert.rejects(runOnce(options));
  const run = await saved();
  assert.equal(run.state.status, 'interrupted'); assert.equal(run.inferences.length, 20);
  assert(contexts.every(c => !hasPrompt(c))); assert.equal(checks(run.sessions[0].entries).length, 0);
});

test('threshold on delegation waits for parent resumption; child text and harness messages cannot reset it', async t => {
  const { options, contexts, saved } = await setup(t,
    [...repeat(19), spawn(), work('worker', 'Child answer output.'), finish('worker'), finish()]);
  await runOnce(options);
  assert(contexts.slice(0, 22).every(c => !hasPrompt(c)), 'no wakeup of suspended parent or prompt in child');
  assert(hasPrompt(contexts[22]));
  const run = await saved();
  assert.equal(run.state.status, 'completed'); assert.equal(run.inferences.length, 23);
  assert.equal(checks(run.sessions[0].entries).length, 1);
  assert.equal(checks(run.sessions[1].entries).length, 0);
  const parent = run.sessions[0].entries, injected = parent.indexOf(checks(parent)[0]);
  assert(parent.slice(0, injected).some(e => e.customType === 'refainery-child-result'));
});

test('sibling instances of the same definition have independent counters', async t => {
  const { options, contexts, saved } = await setup(t, [spawn(), ...repeat(19, 'worker'), finish('worker'),
    spawn(), ...repeat(20, 'worker'), finish('worker'), finish()]);
  await runOnce(options);
  const run = await saved();
  assert.equal(run.state.status, 'completed'); assert.equal(run.sessions.length, 3);
  assert.deepEqual(run.sessions.map(s => checks(s.entries).length), [0, 0, 1]);
  assert(contexts.slice(0, 42).every(c => !hasPrompt(c)));
  assert(hasPrompt(contexts[42]));
});

test('the prompt comes from the frozen workflow extension, not a hardcoded adapter string', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-frozen-loop-prompt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = await testConfiguration(root), store = new Store(root);
  const extension = config.extensions.find(e => e.name === 'workflow');
  const frozenPrompt = 'A separately authored frozen loop-check prompt.';
  const authored = `toolOnlyLoopPrompt: ${JSON.stringify(toolOnlyLoopPrompt)},`;
  assert.ok(extension.code.includes(authored), 'fixture must match the live authored prompt');
  extension.code = extension.code.replace(authored, `toolOnlyLoopPrompt: ${JSON.stringify(frozenPrompt)},`);
  assert.ok(extension.code.includes(frozenPrompt), 'frozen prompt replacement must take effect');
  extension.sha256 = digest(extension.code);
  const flow = await testWorkflow(store, config, 'Frozen prompt fixture', 'probe');
  const workspace = store.path('workspaces', flow.state.requestId); await mkdir(workspace, { recursive: true });
  const contexts = [];
  const scripted = { bind(faux) {
    faux.setResponses(Array.from({ length: 21 }, (_, index) => context => {
      contexts.push(structuredClone(context));
      return index < 20 ? fauxAssistantMessage(fauxToolCall('get_goal', {}, { id: `probe-${index}` }), { stopReason: 'toolUse' })
        : fauxAssistantMessage('Done.', { stopReason: 'stop' });
    }));
  } };
  const registry = { current: { models: [{ id: 'probe', context_length: 250000, supported_parameters: ['tools'] }] },
    reference: () => ({ registrySnapshotId: null, registryFreshness: 'fresh' }) };
  const adapter = new PiAdapter(store, flow, registry, 'probe', '', workspace, 0, scripted);
  await adapter.initialize();
  const agent = await boundAgent(adapter, flow, config.agents[0]);
  t.after(() => adapter.dispose(agent.session));
  await agent.prompt('Work.');
  assert.equal(contexts.length, 21);
  assert(contexts[20].messages.some(m => m.role === 'user' && textOf(m) === frozenPrompt));
  const entry = checks(agent.session.sessionManager.getEntries())[0];
  assert.equal(entry.content, frozenPrompt);
});

test('native compaction and summary text preserve the tool-only streak', async t => {
  const responses = [...repeat(19), { agent: 'root', text: 'Summary of prior tool work.' }, work(), finish()];
  const { options, contexts, saved } = await setup(t, responses, (message, index) => {
    if (index === 17 || index === 18) message.content.push(fauxThinking('Working detail. '.repeat(4000)));
    return message;
  });
  options.contextWindow = 48000; options.compactionReserveTokens = 20000;
  await runOnce(options);
  const run = await saved(), entries = run.sessions[0].entries;
  assert.equal(run.state.status, 'completed');
  assert.equal(run.inferences.filter(i => i.purpose === 'compaction').length, 1);
  assert.equal(entries.filter(e => e.type === 'compaction').length, 1);
  assert.equal(checks(entries).length, 1);
  assert(contexts.slice(0, 21).every(c => !hasPrompt(c)));
  assert(hasPrompt(contexts[21]));
  assert.equal(run.state.agents[0].sessions.length, 1);
});
