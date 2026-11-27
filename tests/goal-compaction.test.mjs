import test from 'node:test';
import { writeGuidance } from './helpers/guidance.mjs';
import { stringify } from 'yaml';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { runOnce } from '../source/backend/runner.ts';
import { AgentWorkflow } from '../source/backend/agent-workflow.ts';
import { ScriptedResponses } from '../source/backend/scenario.ts';
import { Store, requestIdentity, now } from '../source/backend/storage.ts';
import { ProviderScheduler } from '../source/backend/scheduler.ts';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { until } from './helpers/scheduled-workshop.mjs';
import { loadRun, loadProduction } from '../source/backend/workflow.ts';

const report = 'Submitted report, not the compaction summary.';
const summary = 'Summary: the same assigned goal remains active. Continue verification.';
const progress = () => ({ agent: 'root', text: 'Working detail. '.repeat(4000), tool: 'get_goal', arguments: {} });
async function setup(t, summaryStop) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-native-compaction-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'config'), storage = join(dir, 'storage');
  await mkdir(join(config, 'agents'), { recursive: true }); await mkdir(storage);
  await writeGuidance(config);
  await writeFile(join(config, 'agents.json'), JSON.stringify({ schemaVersion: 3, rootAgent: 'root', agents: ['root'] }));
  await writeFile(join(config, 'agents/root.yaml'), stringify({ schemaVersion: 3, id: 'root', name: 'Root',
    extends: 'builtin:agent', availableTools: ['get_goal', 'update_goal'],
    prompts: { firstPrompt: { text: 'Work on your goal.' } } }));
  const model = JSON.parse(await readFile('/app/tests/fixtures/config/model.json', 'utf8'));
  const options = { config, storage, prompt: 'Immutable original goal', apiKey: '', selectedModel: model.model,
    // Two ~15k-token replies cross the 28k threshold; one stays below it.
    // Pi 1.5 no longer double-counts faux cache-write tokens as input tokens.
    contextWindow: 48000, compactionReserveTokens: 20000,
    registryURL: join('/app/tests/fixtures/config', model.registry), scenario: { prompt: 'Immutable original goal', responses: [
      progress(), progress(), { agent: 'root', text: summary },
      { agent: 'root', tool: 'get_goal', arguments: {} },
      { agent: 'root', tool: 'update_goal', arguments: { status: 'complete', report } },
    ] } };
  const contexts = [], original = ScriptedResponses.prototype.bind;
  t.mock.method(ScriptedResponses.prototype, 'bind', function(faux) {
    const set = faux.setResponses.bind(faux);
    return original.call(this, { ...faux, setResponses: responses => set(responses.map((response, index) => (context, _options, _state, model) => {
      contexts.push({ ...structuredClone(context), maxOutputTokens: model.maxTokens });
      const message = response(context);
      return index === 2 && summaryStop ? { ...message, stopReason: summaryStop } : message;
    })) });
  });
  const saved = async () => {
    const store = new Store(storage), data = await loadProduction(store);
    const run = await loadRun(store, data.runs[0].id);
    const manager = SessionManager.open(store.path(`runs/${run.state.runId}`, run.sessions[0].path));
    return { ...run, entries: manager.getEntries(), messages: manager.buildSessionContext().messages };
  };
  return { options, contexts, config, saved };
}

test('native compaction continues the same session; summary calls are accounted and never become reports', async t => {
  const { options, contexts, saved } = await setup(t);
  await runOnce(options);
  const run = await saved();
  assert.equal(run.state.status, 'completed'); assert.equal(run.state.resultSummary, report);
  assert.equal(run.state.agents.length, 1); assert.equal(run.state.agents[0].sessions.length, 1);
  assert.equal(run.state.agents[0].sessions[0].stopReason, 'goal-submitted');
  assert.equal(run.inferences.length, options.scenario.responses.length);
  const summaries = run.inferences.filter(i => i.purpose === 'compaction');
  assert.equal(summaries.length, 1); assert(summaries.every(i => i.revision === 2 && i.status === 'stop' && i.normalizedUsage));
  assert(run.inferences.every(i => i.sessionId === run.sessions[0].sessionId));
  const compacted = run.entries.filter(e => e.type === 'compaction');
  assert.equal(compacted.length, 1); assert(compacted[0].summary.includes(summary)); assert(compacted[0].usage);
  assert(run.entries.some(e => e.message?.content?.some?.(c => c.text?.includes('Working detail.'))), 'original history retained');
  assert(contexts[3].messages.some(m => JSON.stringify(m).includes(summary)), 'summary reaches the continuing model');
  assert(!run.entries.some(e => e.customType === 'refainery-context-handback'));
  assert.deepEqual(run.documents.map(d => d.text), [report]);
  const goal = run.messages.filter(m => m.role === 'toolResult' && m.toolName === 'get_goal').at(-1);
  assert.equal(JSON.parse(goal.content[0].text).objective, 'Immutable original goal');
  assert.equal(JSON.parse(goal.content[0].text).status, 'active');
});

for (const recovery of [false, true]) test(`scheduled native ${recovery ? 'overflow recovery' : 'threshold compaction'} cannot bypass occupied provider capacity`, async t => {
  const { options, contexts, saved } = await setup(t);
  if (recovery) options.scenario.responses = [{ ...progress(), text: 'Working detail. '.repeat(6000) },
    { agent: 'root', error: 'maximum context length exceeded' }, { agent: 'root', text: summary },
    { agent: 'root', tool: 'get_goal', arguments: {} }, { agent: 'root', tool: 'update_goal', arguments: { status: 'complete', report } }];
  const store = new Store(options.storage); await store.acquire();
  const request = { schemaVersion: 2, id: requestIdentity(), receivedAt: now(), prompt: options.prompt,
    rootAgent: 'root', source: 'offline-test', priority: 'user-initiated' };
  await store.save(`requests/${request.id}.json`, request);
  let rounds = 0, competitor, taken = false, waiting = false;
  const scheduler = new ProviderScheduler({ faux: 1 }, undefined, event => {
    if (event.requestId !== request.id) return;
    if (event.reason === 'model-finished') rounds++;
    if (rounds === 2 && event.reason === 'model-boundary' && !taken) {
      taken = true; void competitor.beforeModel();
    }
    if (taken && event.reason === 'waiting-for-capacity') waiting = true;
  });
  competitor = scheduler.session({ requestId: 'request-interactive', agentId: 'agent-interactive',
    provider: 'faux', model: options.selectedModel, priority: 'user-interactive' });
  options.managed = { request, configuration: await loadAgentConfiguration(options.config), models: [{ id: 'default',
    provider: 'faux', modelId: options.selectedModel, contextWindow: options.contextWindow,
    compactionReserveTokens: options.compactionReserveTokens, pricing: null,
    connection: { adapter: 'openai-completions', baseUrl: 'http://127.0.0.1:1', auth: { type: 'none' } } }],
    execution: { scheduler, priority: request.priority, credentials: {} },
    onStorageFailure() { assert.fail('Unexpected offline storage failure'); },
  };
  const running = runOnce(options);
  try {
    await until(() => waiting);
    assert.equal(contexts.length, 2); assert.equal(scheduler.snapshot()[0].modelCalls, 1);
    competitor.afterModel(); competitor.close();
    await running;
    const run = await saved();
    assert.equal(run.inferences.length, 5); assert.equal(run.inferences[2].purpose, 'compaction');
    assert.equal(run.inferences.filter(i => i.status === 'error').length, recovery ? 1 : 0);
    assert.equal(run.state.agents[0].sessions.length, 1); assert.equal(run.state.resultSummary, report);
    assert.equal(scheduler.snapshot()[0].occupiedSlots, 0);
  } finally { competitor.close(); await running.catch(() => {}); await store.release(); }
});

test('advertised provider output capacity is frozen and available to native summarization', async t => {
  const { options, config, contexts, saved } = await setup(t);
  const catalog = JSON.parse(await readFile(options.registryURL, 'utf8'));
  catalog.data.find(model => model.id === options.selectedModel).top_provider = { max_completion_tokens: 4096 };
  options.registryURL = join(config, 'catalog.json');
  await writeFile(options.registryURL, JSON.stringify(catalog));
  await runOnce(options);
  const run = await saved();
  assert.equal(run.state.configuration.models[0].maxOutputTokens, 4096);
  assert.equal(contexts[2].maxOutputTokens, 4096);
  assert.equal(run.inferences[2].purpose, 'compaction');
  assert.equal(run.state.resultSummary, report);
});

test('native compaction failures interrupt instead of treating the summary as a result', async t => {
  const { options, saved } = await setup(t);
  options.scenario.responses[2] = { agent: 'root', error: 'Summary provider unavailable' };
  await assert.rejects(runOnce(options));
  const run = await saved();
  assert.equal(run.state.status, 'interrupted'); assert.equal(run.state.resultSummary, null);
  assert.equal(run.state.agents[0].result, null); assert.equal(run.state.agents[0].sessions.length, 1);
  assert.equal(run.inferences.length, 3); assert.equal(run.inferences.at(-1).purpose, 'compaction');
  assert.equal(run.inferences.at(-1).status, 'error');
});

for (const failure of ['empty', 'aborted', 'length']) {
  test(`${failure} summaries never replace context or become submitted reports`, async t => {
    const { options, saved } = await setup(t, failure === 'empty' ? undefined : failure);
    if (failure === 'empty') options.scenario.responses[2].text = '  ';
    await assert.rejects(runOnce(options));
    const run = await saved();
    assert.equal(run.state.status, 'interrupted'); assert.equal(run.state.resultSummary, null);
    assert.equal(run.inferences.length, 3); assert.equal(run.inferences.at(-1).revision, 2);
    assert.equal(run.entries.filter(e => e.type === 'compaction').length, 0);
  });
}

test('run-wide inference budget includes native summary generation and does not reset after compaction', async t => {
  const { options, config, saved } = await setup(t);
  await writeFile(join(config, 'runtime.json'), JSON.stringify({ schemaVersion: 1, maxInferenceCalls: 3, promptTimeoutMs: 0 }));
  await assert.rejects(runOnce(options));
  const run = await saved();
  assert.equal(run.state.status, 'interrupted'); assert.equal(run.state.resultSummary, null);
  assert.equal(run.inferences.length, 3); assert.equal(run.inferences.at(-1).purpose, 'compaction');
  assert.equal(run.entries.filter(e => e.type === 'compaction').length, 1);
});

test('terminal submission never triggers a summary or acknowledgment inference even at context pressure', async t => {
  const { options, saved } = await setup(t);
  const large = 'Detailed submitted report. '.repeat(8000);
  options.scenario.responses = [{ agent: 'root', tool: 'update_goal', arguments: { status: 'complete', report: large } }];
  await runOnce(options);
  const run = await saved();
  assert.equal(run.state.resultSummary, large); assert.equal(run.inferences.length, 1);
  assert.equal(run.entries.filter(e => e.type === 'compaction').length, 0);
});

test('native overflow recovery preserves the failed attempt and continues without resubmitting earlier tools', async t => {
  const { options, saved } = await setup(t);
  options.scenario.responses = [{ ...progress(), text: 'Working detail. '.repeat(6000) }, { agent: 'root', error: 'maximum context length exceeded' },
    { agent: 'root', text: summary }, { agent: 'root', tool: 'get_goal', arguments: {} },
    { agent: 'root', tool: 'update_goal', arguments: { status: 'complete', report } }];
  await runOnce(options);
  const run = await saved();
  assert.equal(run.state.resultSummary, report); assert.equal(run.inferences.length, 5);
  assert.equal(run.inferences.filter(i => i.status === 'error').length, 1);
  assert.equal(run.inferences.filter(i => i.purpose === 'compaction').length, 1);
  assert(run.entries.some(e => e.type === 'context_edit'));
  assert(run.entries.some(e => e.message?.errorMessage?.includes('maximum context length')));
  assert.equal(run.entries.filter(e => e.message?.role === 'toolResult' && e.message.toolName === 'get_goal').length, 2);
});

test('cancellation during native summary generation stops the whole operation without successor dispatch', async t => {
  const { options, saved } = await setup(t);
  const controller = new AbortController(); options.signal = controller.signal;
  const original = AgentWorkflow.prototype.recordInference;
  t.mock.method(AgentWorkflow.prototype, 'recordInference', async function(record) {
    await original.call(this, record);
    if (record.purpose === 'compaction' && record.revision === 1) controller.abort();
  });
  await assert.rejects(runOnce(options));
  const run = await saved();
  assert.equal(run.state.status, 'interrupted'); assert.equal(run.state.resultSummary, null);
  assert.equal(run.state.agents[0].sessions.length, 1);
  assert.equal(run.entries.filter(e => e.type === 'compaction').length, 0);
});
