// End-to-end Pi native tools, persistence and shared HTTP reader. No model service.
import assert from 'node:assert/strict';
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runOnce } from '../source/backend/runner.ts';
import { loadScenario } from '../source/backend/scenario.ts';
import { modelConfiguration, configRoot } from '../source/environment.ts';
import { Store } from '../source/backend/storage.ts';
import { loadProduction, loadRun } from '../source/backend/workflow.ts';
import { workflowPresentation } from '../source/public/workflow.js';
import { createAppServer } from '../source/server.ts';
import { loadConfiguration } from '../source/backend/config.ts';
import { firstPrompt as orchestratorFirstPrompt, instructionsPrompt as orchestratorInstructionsPrompt } from '../source/agents/orchestrator.ts';
import { firstPrompt as subagentFirstPrompt, instructionsPrompt } from '../source/agents/subagent.ts';

const storage = process.env.REFAINERY_CHECK_STORAGE;
assert.ok(storage, 'check.sh supplies disposable storage');
const config = configRoot;
const model = await modelConfiguration(config);
const scenario = await loadScenario(config, 'happy-path');
// Historical configs without a selection manifest still have a worker role.
const legacyScenario = { ...scenario, responses: scenario.responses.map(step => ({
  ...step, agent: step.agent === 'implementer' ? 'worker' : step.agent,
  ...(step.tool === 'spawn_agent' ? { arguments: { ...step.arguments, personality: 'worker' } } : {}),
})) };
const options = { storage, config, prompt: scenario.prompt, scenario,
  selectedModel: model.model, contextWindow: model.contextWindow,
  compactionReserveTokens: model.compactionReserveTokens,
  registryURL: join(config, model.registry), apiKey: '' };
const result = await runOnce(options);
assert.equal(result.outcome, 'completed');
const store = new Store(storage);
const data = await loadProduction(store);
assert.equal(data.runs.length, 1);
assert.equal(data.inferences.length, scenario.responses.length);
assert.ok(data.inferences.every(call => call.provider === 'faux' && call.actualModel === null));
assert.ok(data.inferences.every(call => call.normalizedUsage.source === 'faux-estimate'));
assert.equal(data.documents.filter(doc => doc.kind === 'html').length, 0);
assert.equal(data.runs[0].sessions.length, 2);
assert.equal(data.registry.provider, 'faux');
assert.equal(data.registry.nextAttemptAt, null);
const run = data.runs[0];
assert.equal(run.checkpoints.at(-1).status, 'completed');
assert.deepEqual(run.checkpoints.at(-1).goal, { objective: scenario.prompt, status: 'complete' });
assert.match(result.requestId, /^request-[0-9a-f]{8}-[0-9a-f]{4}$/);
const workspace = store.path('workspaces', result.requestId);
assert.equal(await readFile(join(workspace, 'hello.txt'), 'utf8'), 'Hello from refAInery.\n');
for (const personality of run.checkpoints.at(-1).configuration.personalities) {
  assert.ok(personality.instructions.includes(workspace));
  assert.ok(!personality.instructions.includes('{{ CURRENT WORKING DIRECTORY }}'));
}
const execution = (await loadRun(store, result.runId)).execution;
assert.deepEqual(execution, { mode: 'shared-container', tools: 'pi-built-in', workspace });
assert.equal((await loadRun(store, result.runId)).sandbox, null);
const sessions = await readdir(store.path('runs', result.runId, 'sessions'));
assert.equal(sessions.length, 2);
const entries = (await Promise.all(sessions.map(file => readFile(store.path('runs', result.runId, 'sessions', file), 'utf8'))))
  .flatMap(text => text.trim().split('\n').map(line => JSON.parse(line)));
const sessionHeaders = entries.filter(e => e.type === 'session');
assert.equal(sessionHeaders.length, 2);
assert.ok(sessionHeaders.every(e => e.cwd === workspace));
const orchestratorSystem = entries.find(e => e.type === 'message' && e.message.role === 'system' &&
  e.message.toolsAdded?.some(tool => tool.name === 'spawn_agent')).message;
const orchestratorSystemText = [orchestratorSystem.content, ...Object.values(orchestratorSystem.sections ?? {})].join('\n');
assert.ok(!orchestratorSystemText.includes('{{ AVAILABLE_SUBAGENTS }}'));
for (const id of ['implementer', 'tester']) {
  assert.ok(orchestratorSystemText.includes(`- "${id}"`));
}
const tools = entries.filter(e => e.type === 'message' && e.message.role === 'toolResult');
assert.equal(entries.filter(e => e.customType === 'refainery-seeded-get-goal').length, 1);
assert.equal(tools.filter(e => e.message.toolName === 'get_goal').length, 1);
assert(!tools.some(e => ['finish_task', 'finish_request', 'spawn_subagent'].includes(e.message.toolName)));
for (const name of ['get_goal', 'update_plan', 'spawn_agent', 'write', 'read', 'edit', 'bash', 'update_goal']) {
  assert.ok(tools.some(e => e.message.toolName === name && !e.message.isError), name);
}
for (const mode of ['test', 'prod']) {
  const server = createAppServer(undefined, store, mode);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const response = await (await fetch(origin + '/api/v1/preview')).json();
    assert.equal(response.environment, mode);
    assert.equal(response.mode, mode === 'test' ? 'test' : 'production');
    assert.equal(response.recordSource, 'saved');
    assert.equal(response.runs.length, 1);
    for (const doc of response.documents) assert.equal((await fetch(origin + doc.url)).status, 200);
    const oldView = await fetch(origin + '/v2', { redirect: 'manual' });
    assert.equal(oldView.headers.get('location'), '/v1');
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
}
// Native Pi tools run in this very process/container: outside-workspace paths,
// image detection, inherited GitHub auth, local networking, and large-output
// spill files all work without custom Docker adapters or paid network calls.
{
  const root = join(storage, 'native-tool-behavior');
  await mkdir(root);
  const outside = join(root, 'outside.txt');
  const png = join(root, 'pixel.png');
  await writeFile(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64'));
  const { createServer } = await import('node:http');
  const server = createServer((_request, response) => response.end('same-container-network'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const originalToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'dummy-local-test-token';
  try {
    const responses = [
      { agent: 'orchestrator', tool: 'spawn_agent', arguments: {
        personality: 'implementer', model: 'default', title: 'Native tools', assignment: 'Test native tools', rationale: 'Regression test',
      } },
      { agent: 'implementer', tool: 'write', arguments: { path: outside, content: 'Before\n' } },
      { agent: 'implementer', tool: 'edit', arguments: { path: outside, edits: [{ oldText: 'Before', newText: 'After' }] } },
      { agent: 'implementer', tool: 'read', arguments: { path: outside } },
      { agent: 'implementer', tool: 'read', arguments: { path: '/altivec/README.md', limit: 2 } },
      { agent: 'implementer', tool: 'read', arguments: { path: png } },
      { agent: 'implementer', tool: 'bash', arguments: {
        command: `test -n "$GH_TOKEN" && test -n "$PI_SESSION_ID" && node -e 'fetch("http://127.0.0.1:${server.address().port}").then(r=>r.text()).then(console.log)'`,
      } },
      { agent: 'implementer', tool: 'bash', arguments: {
        command: 'node -e \'process.stdout.write("x".repeat(3 * 1024 * 1024))\'', timeout: 120,
      } },
      { agent: 'implementer', text: 'Native tools verified.' },
      ...scenario.responses.slice(-2),
    ];
    const result = await runOnce({ ...options, storage: root, scenario: { ...scenario, responses } });
    assert.equal(result.outcome, 'completed');
    assert.equal(await readFile(outside, 'utf8'), 'After\n');
    const transcript = (await readFile(join(root, 'runs', result.runId, 'sessions/task-001-attempt-001.jsonl'), 'utf8'))
      .trim().split('\n').map(JSON.parse);
    const results = transcript.filter(entry => entry.message?.role === 'toolResult').map(entry => entry.message);
    assert.ok(results.every(message => !message.isError));
    assert.ok(results.some(message => message.content.some(part => part.type === 'image')),
      JSON.stringify(results.filter(message => message.toolName === 'read').map(message => message.content.map(part => part.text?.slice(0, 250)))));
    assert.ok(results.some(message => message.content.some(part => part.text?.includes('same-container-network'))));
    const large = results.find(message => message.details?.fullOutputPath);
    assert.ok(large, 'native Bash supplies a readable full-output file instead of killing the command');
    assert.equal((await readFile(large.details.fullOutputPath)).length, 3 * 1024 * 1024);
    const { rm } = await import('node:fs/promises');
    await rm(large.details.fullOutputPath);
  } finally {
    if (originalToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = originalToken;
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
}
// Invalid context configuration fails before intake or worker creation and
// reports the actionable configuration error instead of a generic milestone.
for (const [name, limits, message] of [
  ['oversized-context', { contextWindow: 300000 }, /exceeds the provider catalog/],
  ['oversized-reserve', { contextWindow: 32768, compactionReserveTokens: 32768 }, /leave room/],
]) {
  const root = join(storage, name);
  await mkdir(root);
  await assert.rejects(runOnce({ ...options, ...limits, storage: root }), message);
  const saved = await loadProduction(new Store(root));
  assert.equal(saved.requests.length, 0);
  assert.equal(saved.runs.length, 0);
}
// Optional personalities: the same complete workflow works with no agent files.
const defaultConfig = join(storage, 'default-config');
const defaultStorage = join(storage, 'default-run');
await mkdir(defaultConfig);
await mkdir(defaultStorage);
const defaultResult = await runOnce({ ...options, config: defaultConfig, storage: defaultStorage, scenario: legacyScenario });
assert.equal(defaultResult.outcome, 'completed');
const defaults = (await loadProduction(new Store(defaultStorage))).runs[0].checkpoints.at(-1).configuration;
assert.ok(defaults.agentText.subagent.contextHandback);
assert.ok(defaults.personalities.every(p => !p.personalityPrompts));
assert.ok(defaults.personalities[1].instructions.includes('## Critical Context'));

// Goal state and a final summary are separate, durable boundaries. Workers
// report blockers in text; the orchestrator decides the overall goal status.
for (const [name, status, beforeDispatch] of [
  ['blocked-after-review', 'blocked', false],
  ['paused-after-review', 'paused', false],
  ['blocked-before-dispatch', 'blocked', true],
  ['paused-before-dispatch', 'paused', true],
  ['complete-before-dispatch', 'complete', true],
]) {
  const root = join(storage, name);
  await mkdir(root);
  const finish = { agent: 'orchestrator', tool: 'update_goal', arguments: { status } };
  const summary = { agent: 'orchestrator', text: 'Which target should be used?' };
  const responses = beforeDispatch ? [finish, summary]
    : [...scenario.responses.slice(0, -2), finish, summary];
  const result = await runOnce({ ...options, storage: root,
    prompt: status === 'paused' ? 'Please pause this goal.' : options.prompt,
    scenario: { ...scenario, responses } });
  assert.equal(result.outcome, status === 'complete' ? 'completed' : status);
  const data = await loadProduction(new Store(root));
  const state = data.runs[0].checkpoints.at(-1);
  assert.equal(state.goal.status, status);
  assert.equal(state.phase, status === 'complete' ? 'ended' : 'waiting-for-user');
  assert.equal(state.endedAt === null, status !== 'complete');
  assert.equal(state.resultSummary, summary.text);
  assert.equal(state.orchestrator.transcript.state, 'saved');
  assert.equal(state.tasks.length, beforeDispatch ? 0 : 1);
  if (beforeDispatch) {
    assert.equal(state.plan, null);
    assert.deepEqual(state.plans, []);
    assert.equal(state.decisions[0].plan, null);
  }
  assert.equal(data.inferences.length, responses.length);
  if (!beforeDispatch) assert.equal(state.tasks[0].attempts[0].stopReason, 'final-response');
}
// Let Pi itself cross the configured context threshold, hand off, and return
// control to the orchestrator for a fresh worker. No model service is involved.
{
  const root = join(storage, 'pi-triggered-context-handoff');
  await mkdir(root);
  const assign = personality => ({ agent: 'orchestrator', tool: 'spawn_agent', arguments: {
    personality, model: 'default', title: 'Context handoff', assignment: 'Continue useful work', rationale: 'Check continuity',
  } });
  const responses = [
    assign('implementer'),
    { agent: 'implementer', text: 'Preserved implementation progress. '.repeat(5000), tool: 'skill_list', arguments: {} },
    { agent: 'implementer', text: 'Context handoff: preserve this progress.' },
    assign('tester'),
    { agent: 'tester', text: 'Verified the handoff.' },
    { agent: 'orchestrator', tool: 'update_goal', arguments: { status: 'complete' } },
    { agent: 'orchestrator', text: 'Handoff reviewed and verified.' },
  ];
  const result = await runOnce({ ...options, storage: root, contextWindow: 60000, compactionReserveTokens: 20000,
    prompt: 'Test Pi-driven handoff', scenario: { prompt: 'Test Pi-driven handoff', responses } });
  assert.equal(result.outcome, 'completed');
  const data = await loadProduction(new Store(root));
  const state = data.runs[0].checkpoints[0];
  assert.equal(state.configuration.models[0].contextWindow, 60000);
  assert.equal(state.configuration.models[0].compactionReserveTokens, 20000);
  assert.deepEqual(state.tasks.map(task => task.attempts[0].stopReason), ['context-limit', 'final-response']);
  assert(state.tasks.every(task => task.attempts[0].transcript.state === 'saved'));
  assert.equal(data.inferences.length, responses.length);
  const native = (await Promise.all(data.runs[0].sessions.map(session =>
    readFile(join(root, 'runs', result.runId, session.path), 'utf8'))))
    .flatMap(text => text.trim().split('\n').map(JSON.parse));
  assert.equal(native.filter(entry => entry.customType === 'refainery-context-handback').length, 1);
  assert.equal(native.filter(entry => entry.message?.role === 'system' &&
    entry.message.content === state.configuration.agentText.subagent.contextHandback).length, 1);
  assert.equal(native.some(entry => ['compaction', 'context_edit'].includes(entry.type)), false);
}
// Sequential verification workers share a container and files. Plans are
// optional and an existing revision may be reused across every review turn.
for (const withPlan of [false, true]) {
  const root = join(storage, withPlan ? 'reused-plan-workers' : 'no-plan-workers');
  await mkdir(root);
  const assign = (personality, title) => ({ agent: 'orchestrator', tool: 'spawn_agent', arguments: {
    personality, model: 'default', title, assignment: title, rationale: 'Continue the work',
  } });
  const handback = (agent, text) => ({ agent, text });
  const workerSteps = [
    assign('implementer', 'Create the artifact'),
    { agent: 'implementer', tool: 'write', arguments: { path: 'shared.txt', content: 'Verified artifact\n' } },
    { agent: 'implementer', tool: 'bash', arguments: {
      command: 'case "$PWD" in */workspaces/request-????????-????) ;; *) exit 1;; esac; pwd > cwd.txt; mktemp > temporary-path.txt; printf shared > "$(cat temporary-path.txt)"',
    } },
    handback('implementer', 'Created shared.txt.'),
    assign('tester', 'Verify the artifact'),
    { agent: 'tester', tool: 'read', arguments: { path: 'shared.txt' } },
    { agent: 'tester', tool: 'bash', arguments: {
      command: 'test "$(cat "$(cat temporary-path.txt)")" = shared && rm "$(cat temporary-path.txt)" && test "$(cat shared.txt)" = "Verified artifact" && test "$(cat cwd.txt)" = "$PWD"',
    } },
    handback('tester', 'Verified shared container state in a fresh Pi session.'),
    assign('implementer', 'Review the verification findings'),
    handback('implementer', 'Reviewed the supplied findings.'),
    { agent: 'orchestrator', tool: 'update_goal', arguments: { status: 'complete' } },
    { agent: 'orchestrator', text: 'Artifact created and verified.' },
  ];
  const responses = withPlan ? [scenario.responses[0], ...workerSteps] : workerSteps;
  const result = await runOnce({ ...options, storage: root, scenario: { ...scenario, responses } });
  assert.equal(result.outcome, 'completed');
  const store = new Store(root), saved = await loadProduction(store);
  const state = saved.runs[0].checkpoints.at(-1);
  assert.equal(state.tasks.length, 3);
  assert.equal(state.orchestrator.turns.length, 4);
  assert.equal(state.plans.length, withPlan ? 1 : 0);
  assert.equal(saved.inferences.length, responses.length);
  assert.equal(state.decisions.length, 4);
  for (const decision of state.decisions) assert.equal(decision.plan, state.plan);
  const attempts = state.tasks.flatMap(task => task.attempts);
  assert.deepEqual(state.configuration.subagentIds, ['implementer', 'tester']);
  assert.deepEqual(state.tasks.map(task => task.personality), ['implementer', 'tester', 'implementer']);
  assert.deepEqual(attempts.map(attempt => attempt.personality), ['implementer', 'tester', 'implementer']);
  assert.equal(new Set(attempts.map(a => a.sessionId)).size, 3);
  assert.equal(new Set(attempts.map(a => a.transcript.path)).size, 3);
  for (const [index, attempt] of attempts.entries()) {
    const taskId = `task-${String(index + 1).padStart(3, '0')}`;
    assert.equal(state.tasks[index].id, taskId);
    assert.equal(attempt.id, `${taskId}-attempt-001`);
    assert.equal(attempt.planRevision, state.plan);
    assert.equal(attempt.review, 'decided');
    assert.equal(attempt.transcript.state, 'saved');
    const session = (await readFile(store.path('runs', result.runId, attempt.sessionPath), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line)).filter(e => e.type === 'message').map(e => e.message);
    assert.ok(!session.some(m => m.role === 'toolResult' && m.isError));
    const firstUser = session.find(m => m.role === 'user');
    const text = typeof firstUser.content === 'string' ? firstUser.content
      : firstUser.content.filter(part => part.type === 'text').map(part => part.text).join('');
    const personality = state.configuration.personalities.find(p => p.id === attempt.personality);
    assert.ok(session.some(m => m.role === 'system' && JSON.stringify(m).includes(personality.personalityPrompts.instructions)));
    assert.equal(text, subagentFirstPrompt(state.tasks[index].assignment,
      personality.resolvedPrompts.firstPrompt, {
        request: scenario.prompt,
        plan: withPlan ? saved.documents.find(d => d.path === state.plan).text : '',
        handoverTemplate: personality.resolvedPrompts.handover,
      }));
  }
  assert.equal(saved.documents.filter(d => d.kind === 'html').length, 0);
  assert.equal(saved.runs[0].sessions.length, 4);
  const view = workflowPresentation(saved);
  assert.equal(view.runs[0].tasks.length, 7);
  assert.equal(view.operations.outcomes.decided, 3);
  assert.equal(view.runs[0].plan === undefined, !withPlan);
  if (!withPlan) {
    const interruptedRoot = join(storage, 'second-worker-error');
    await mkdir(interruptedRoot);
    await assert.rejects(runOnce({ ...options, storage: interruptedRoot, scenario: { ...scenario,
      responses: [...workerSteps.slice(0, 5), { agent: 'tester', error: 'Second worker failed' }],
    } }), /Milestone incomplete/);
    const interrupted = (await loadProduction(new Store(interruptedRoot))).runs[0].checkpoints.at(-1);
    assert.equal(interrupted.phase, 'recovery-required');
    assert.equal(interrupted.tasks[0].attempts[0].status, 'completed');
    assert.equal(interrupted.tasks[0].attempts[0].transcript.state, 'saved');
    assert.equal(interrupted.tasks[1].attempts[0].status, 'interrupted');
  }
}

// Exercise every personality addition through the resolved run configuration.
{
  const promptConfig = join(storage, 'prompt-config');
  await mkdir(join(promptConfig, 'agents'), { recursive: true });
  for (const [id, role, prompts] of [
    ['orchestrator', 'orchestrator', { instructions: 'Test orchestrator personality',
      firstPrompt: 'Test initial orchestrator guidance',
      firstReply: 'Test orchestrator seed {{ OPTIONAL_PERSONALITY_ADDITION }}',
      finalAnswer: 'Test orchestrator completion reminder', subagentReview: 'Test handover review guidance' }],
    ['worker', 'subagent', { instructions: 'Test worker personality', firstPrompt: 'Test initial worker guidance',
      firstReply: 'Test worker seed', finalAnswer: 'Test worker completion reminder' }],
  ]) {
    await writeFile(join(promptConfig, 'agents', `${id}.json`), JSON.stringify({ schemaVersion: 1, id, name: id, role, prompts }));
  }
  const resolved = await loadConfiguration(promptConfig);
  const { orchestrator: orchestratorText, subagent: subagentText } = resolved.agentText;
  for (const repair of [false, true]) {
    const root = join(storage, repair ? 'text-only-repair' : 'no-spurious-reminder');
    await mkdir(root);
    const responses = legacyScenario.responses.flatMap(step => repair &&
      ['spawn_agent', 'update_goal'].includes(step.tool)
      ? [{ agent: step.agent, text: 'A text-only final answer without the required tool.' }, step] : [step]);
    const result = await runOnce({ ...options, config: promptConfig, storage: root, scenario: { ...scenario, responses } });
    assert.equal(result.outcome, 'completed');
    const store = new Store(root), saved = await loadProduction(store);
    assert.equal(saved.inferences.length, responses.length); // Seeds are not model calls.
    const state = saved.runs[0].checkpoints.at(-1);
    assert.deepEqual(state.configuration.agentText, resolved.agentText);
    assert.deepEqual(state.configuration.agentTemplates, resolved.agentTemplates);
    assert.deepEqual(state.configuration.personalities.map(p => p.personalityPrompts), resolved.personalities.map(p => p.personalityPrompts));
    for (const [sessionPath, text, reminderCount] of [
      [state.orchestrator.sessionPath, orchestratorText, repair ? 2 : 0],
      [state.tasks[0].attempts[0].sessionPath, subagentText, 0],
    ]) {
      const messages = (await readFile(store.path('runs', result.runId, sessionPath), 'utf8'))
        .trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.type === 'message').map(entry => entry.message);
      const content = message => typeof message.content === 'string' ? message.content
        : message.content.filter(part => part.type === 'text').map(part => part.text).join('');
      const seeds = messages.filter(message => message.role === 'assistant' && message.model === 'firstReply');
      assert.equal(seeds.length, 1);
      assert.equal(content(seeds[0]), text.firstReply);
      assert.ok(messages.some(message => message.role === 'system' &&
        [content(message), ...Object.values(message.sections ?? {})].some(section =>
          typeof section === 'string' && section.includes((text === subagentText
            ? instructionsPrompt(text.instructions, text.handover)
            : orchestratorInstructionsPrompt(text.instructions, state.configuration.subagentIds)).trim()))));
      const firstUser = messages.findIndex(message => message.role === 'user');
      const task = state.tasks[0];
      const expectedPrompt = text === orchestratorText
        ? orchestratorFirstPrompt(scenario.prompt, text.firstPrompt, text.planTemplate)
        : subagentFirstPrompt(task.assignment, text.firstPrompt, {
          request: scenario.prompt,
          plan: saved.documents.find(document => document.path === task.attempts[0].planRevision).text,
          handoverTemplate: text.handover,
        });
      assert.equal(content(messages[firstUser]), expectedPrompt);
      assert.equal(messages[firstUser + 1], seeds[0]);
      assert.equal(messages.filter(message => message.role === 'user' && content(message) === text.finalAnswer).length, reminderCount);
      if (text === orchestratorText) assert.ok(messages.some(message => message.role === 'user' &&
        content(message).startsWith(orchestratorText.subagentReview)));
    }
  }
  // Continued active goals never become implicit success. Empty worker
  // responses receive one reminder and are never fabricated into handovers.
  for (const [name, responses] of [
    ['orchestrator-ignores-reminder', [{ agent: 'orchestrator', text: 'Done' }, { agent: 'orchestrator', text: 'Still done' },
      { agent: 'orchestrator', error: 'Stop the offline script' }]],
    ['worker-ignores-reminder', [...legacyScenario.responses.slice(0, 2),
      { agent: 'worker', text: '' }, { agent: 'worker', text: '' }]],
  ]) {
    const root = join(storage, name);
    await mkdir(root);
    await assert.rejects(runOnce({ ...options, config: promptConfig, storage: root, scenario: { ...scenario, responses } }), /Milestone incomplete/);
    const saved = await loadProduction(new Store(root));
    assert.equal(saved.inferences.length, responses.length);
    assert.equal(saved.runs[0].checkpoints.at(-1).phase, 'recovery-required');
  }
}

// Exercise config -> runner -> shared adapter -> frozen checkpoint, beyond
// both the former 12-call cap and the reported 15-round threshold.
for (const limit of [0, 15]) {
  const runtimeConfig = join(storage, `runtime-config-${limit}`);
  const runtimeStorage = join(storage, `runtime-run-${limit}`);
  await mkdir(runtimeConfig);
  await mkdir(runtimeStorage);
  await writeFile(join(runtimeConfig, 'runtime.json'), JSON.stringify({ schemaVersion: 1, maxInferenceCalls: limit }));
  const responses = [
    ...Array.from({ length: 16 }, (_, i) => ({ agent: 'orchestrator',
      tool: 'update_plan', arguments: { explanation: `Revision ${i}`, plan: [] } })),
    { agent: 'orchestrator', tool: 'update_goal', arguments: { status: 'complete' } },
    { agent: 'orchestrator', text: 'Completed beyond the old cap.' },
  ];
  const execution = runOnce({ ...options, config: runtimeConfig, storage: runtimeStorage,
    scenario: { ...scenario, responses } });
  if (limit === 0) assert.equal((await execution).outcome, 'completed');
  else await assert.rejects(execution, /Milestone incomplete/);
  const saved = await loadProduction(new Store(runtimeStorage));
  const checkpoint = saved.runs[0].checkpoints.at(-1);
  assert.equal(checkpoint.configuration.runtime.maxInferenceCalls, limit);
  assert.equal(saved.inferences.length, limit || 18);
  const frozen = JSON.parse(await readFile(join(runtimeStorage, 'runs', checkpoint.runId, 'config', 'frozen.json'), 'utf8'));
  assert.deepEqual(frozen.runtime, { schemaVersion: 1, maxInferenceCalls: limit, promptTimeoutMs: 0 });
}

// A status decision alone cannot manufacture a successful run. Missing or
// failed summaries and invalid worker endings remain explicit interruptions.
for (const [name, responses, goalStatus] of [
  ['summary-provider-error', [scenario.responses.at(-2), { agent: 'orchestrator', error: 'Summary failed' }], 'complete'],
  ['summary-empty', [scenario.responses.at(-2), { agent: 'orchestrator', text: '' }], 'complete'],
  ['worker-provider-error', [scenario.responses[1], { agent: 'implementer', error: 'Worker failed' }], 'active'],
]) {
  const root = join(storage, name);
  await mkdir(root);
  await assert.rejects(runOnce({ ...options, storage: root, scenario: { ...scenario, responses } }), /Milestone incomplete/);
  const saved = (await loadProduction(new Store(root))).runs[0].checkpoints.at(-1);
  assert.equal(saved.status, 'interrupted');
  assert.equal(saved.goal.status, goalStatus);
  assert.equal(saved.resultSummary, null);
  assert.ok(saved.tasks.every(task => task.attempts.every(attempt => attempt.handover === null)));
}

// Scripted errors use the real interruption path too; keep them out of the
// completed dataset used by the browser checks.
for (const [name, responses] of [
  ['provider-error', [{agent:'orchestrator', error:'Scripted inference failure'}]],
  ['exhausted', [{agent:'orchestrator', tool:'update_plan', arguments:{plan:[]}}]],
  ['tool-error', scenario.responses.map((step, index) => index === 5
    ? {...step, arguments:{command:'exit 7'}} : step)],
]) {
  const failedRoot = join(storage, name);
  await mkdir(failedRoot);
  await assert.rejects(runOnce({...options, storage: failedRoot, scenario:{...scenario, responses}}), /Milestone incomplete/);
  const failed = await loadProduction(new Store(failedRoot));
  assert.equal(failed.runs[0].checkpoints.at(-1).phase, 'recovery-required');
}
console.log('Integration passed: real Pi tools/native sessions/journals, both environment readers, and scripted failures.');
