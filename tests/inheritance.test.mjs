import test from 'node:test';
import { writeGuidance } from './helpers/guidance.mjs';
import { writeAgentRoleFixtures } from './helpers/agent-roles.mjs';
import { stringify } from 'yaml';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { lifecycleNames } from '../source/backend/lifecycle-tools.ts';
import { runOnce } from '../source/backend/runner.ts';
import { ScriptedResponses } from '../source/backend/scenario.ts';
import { Store } from '../source/backend/storage.ts';
import { loadRun, loadProduction } from '../source/backend/workflow.ts';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { stream as streamCompletions } from '@earendil-works/pi-ai/api/openai-completions';

const json = (file, data) => writeFile(file, JSON.stringify(data));
const finish = (agent = 'root', report = 'Verified all deliverables.') => [
  { agent, tool: 'update_goal', arguments: { status: 'complete', report } },
];
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-inheritance-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'config'), storage = join(dir, 'storage');
  await mkdir(join(config, 'agents'), { recursive: true }); await mkdir(storage);
  await writeGuidance(config);
  await writeAgentRoleFixtures(config);
  await json(join(config, 'agents.json'), { schemaVersion: 3, rootAgent: 'root', agents: ['root', 'child'] });
  const definitions = {
    root: { schemaVersion: 3, id: 'root', name: 'Root', extends: 'config:orchestrator',
      availableTools: ['update_goal', 'spawn_agent'], allowedAgents: ['child'] },
    child: { schemaVersion: 3, id: 'child', name: 'Child', extends: 'config:worker', availableTools: ['update_goal'] },
  };
  const save = async (id, value = definitions[id]) => writeFile(join(config, `agents/${id}.yaml`), stringify(value));
  await save('root'); await save('child');
  const model = JSON.parse(await readFile('/app/tests/fixtures/config/model.json', 'utf8'));
  const options = { config, storage, prompt: 'Complete the task', apiKey: '',
    selectedModel: model.model, contextWindow: model.contextWindow,
    compactionReserveTokens: model.compactionReserveTokens,
    registryURL: join('/app/tests/fixtures/config', model.registry),
    scenario: { prompt: 'Complete the task', responses: finish() } };
  return { dir, config, storage, definitions, save, options };
}
async function run(options) {
  const result = await runOnce(options), store = new Store(options.storage);
  const run = await loadRun(store, result.runId);
  const messages = [];
  for (const session of run.sessions) {
    messages.push(...SessionManager.open(store.path(run.prefix ?? `runs/${result.runId}`, session.path)).buildSessionContext().messages);
  }
  return { run, messages, store };
}
const injected = messages => messages.filter(m => m.role === 'toolResult' && m.details?.source === 'harness-injection');
const plain = m => typeof m.content === 'string' ? m.content : m.content.filter(p => p.type === 'text').map(p => p.text).join('');
function capture(t) {
  const contexts = [];
  const original = ScriptedResponses.prototype.bind;
  t.mock.method(ScriptedResponses.prototype, 'bind', function(faux) {
    const set = faux.setResponses.bind(faux);
    return original.call(this, { ...faux, setResponses: responses => set(responses.map(response => context => {
      contexts.push(structuredClone(context)); return response(context);
    })) });
  });
  return contexts;
}

test('single inheritance replaces strings/arrays and merges message members; freezes provenance', async t => {
  const { config, definitions, save } = await setup(t);
  await save('template', { schemaVersion: 3, id: 'template', extends: 'config:worker',
    availableTools: ['read'], instructions: 'Template instructions',
    prompts: { firstReply: { text: 'Template reply', tools: ['get_goal', 'get_goal'] },
      spawnFinished: { text: 'Template child review' } } });
  definitions.child.extends = 'config:template';
  definitions.child.instructions = ''; definitions.child.availableTools = [];
  definitions.child.prompts = { firstReply: { text: '' }, spawnFinished: { tools: ['ls'] } };
  await save('child');
  const c = await loadAgentConfiguration(config), child = c.agents[1];
  assert.equal(child.instructions, ''); assert.deepEqual(child.availableTools, []);
  assert.deepEqual(child.prompts.firstReply, { text: '', tools: ['get_goal', 'get_goal'] });
  assert.equal(child.prompts.spawnFinished.text, 'Template child review');
  assert.deepEqual(child.prompts.spawnFinished.tools, ['ls']);
  assert.deepEqual(child.sources.map(s => s.reference), ['builtin:agent', 'config:worker', 'config:template', 'config:child']);
  assert(child.sources.every(s => /^[a-f0-9]{64}$/.test(s.sha256)));
  definitions.child.prompts.firstReply.tools = []; await save('child');
  const changed = await loadAgentConfiguration(config);
  assert.deepEqual(changed.agents[1].prompts.firstReply, { text: '', tools: [] });
  assert.notEqual(changed.agents[1].sources.at(-1).sha256, child.sources.at(-1).sha256);
});

test('SUPER composes resolved parent fields in place; permissions deduplicate but injections do not', async t => {
  const { config, definitions, save } = await setup(t);
  await mkdir(join(config, 'skills'));
  for (const file of ['one.md', 'two.md']) await writeFile(join(config, 'skills', file),
    `---\nname: ${file}\ndescription: Test skill.\n---\nUse this skill.\n`);
  await save('base', { schemaVersion: 3, id: 'base', extends: 'builtin:agent',
    instructions: 'Base $& {{ CURRENT WORKING DIRECTORY }}',
    availableTools: ['spawn_agent', 'read'], allowedAgents: ['child'], allowedSkills: ['one.md'],
    prompts: { firstReply: { text: 'Base reply', tools: ['get_goal', 'get_goal'] } } });
  await save('middle', { schemaVersion: 3, id: 'middle', extends: 'config:base',
    instructions: '{{SUPER}}\nMiddle',
    availableTools: ['agent_type_list', '{{ SUPER }}', 'read'],
    allowedAgents: ['child', '{{ SUPER }}'], allowedSkills: ['{{ SUPER }}', 'two.md', 'one.md'],
    prompts: { firstReply: { text: 'Before\n{{ SUPER }}\nAfter', tools: ['skill_list', '{{SUPER}}'] } } });
  definitions.root = { schemaVersion: 3, id: 'root', name: 'Root', extends: 'config:middle',
    instructions: '{{ SUPER }}\nLeaf', availableTools: ['{{ SUPER }}', 'update_goal'],
    prompts: { firstReply: { tools: ['{{ SUPER }}', 'get_goal'] } } };
  await save('root');
  const resolved = (await loadAgentConfiguration(config)).agents[0];
  assert.equal(resolved.instructions, 'Base $& {{ CURRENT WORKING DIRECTORY }}\nMiddle\nLeaf');
  assert.equal(resolved.prompts.firstReply.text, 'Before\nBase reply\nAfter');
  assert.deepEqual(resolved.prompts.firstReply.tools, ['skill_list', 'get_goal', 'get_goal', 'get_goal']);
  assert.deepEqual(resolved.availableTools, ['agent_type_list', 'spawn_agent', 'read', 'update_goal']);
  assert.deepEqual(resolved.allowedAgents, ['child']);
  assert.deepEqual(resolved.allowedSkills, ['one.md', 'two.md']);
  assert.deepEqual(resolved.sources.map(source => source.reference), ['builtin:agent', 'config:base', 'config:middle', 'config:root']);
  definitions.root.instructions = ''; definitions.root.availableTools = []; definitions.root.allowedAgents = [];
  definitions.root.allowedSkills = []; definitions.root.prompts.firstReply = { text: 'Replacement', tools: [] };
  await save('root');
  const cleared = (await loadAgentConfiguration(config)).agents[0];
  assert.equal(cleared.instructions, ''); assert.deepEqual(cleared.availableTools, []);
  assert.deepEqual(cleared.allowedSkills, []); assert.deepEqual(cleared.allowedAgents, []);
  assert.deepEqual(cleared.prompts.firstReply, { text: 'Replacement', tools: [] });
});

test('SUPER injection order is frozen and executes without granting the inherited tools', async t => {
  const { config, definitions, save, options } = await setup(t);
  await save('template', { schemaVersion: 3, id: 'template', extends: 'builtin:agent',
    prompts: { firstReply: { text: 'Parent seed', tools: ['get_goal', 'get_goal'] } } });
  definitions.root.extends = 'config:template';
  definitions.root.prompts = { firstReply: { text: '{{ SUPER }}\nChild seed', tools: ['skill_list', '{{ SUPER }}', 'agent_type_list'] } };
  await save('root');
  const contexts = capture(t);
  const { run: saved } = await run(options);
  assert.deepEqual(injected(contexts[0].messages).map(message => message.toolName), ['skill_list', 'get_goal', 'get_goal', 'agent_type_list']);
  assert(contexts[0].messages.some(message => message.role === 'assistant' && plain(message) === 'Parent seed\nChild seed'));
  assert.deepEqual(saved.state.configuration.agents[0].prompts.firstReply.tools, ['skill_list', 'get_goal', 'get_goal', 'agent_type_list']);
  assert(!saved.state.configuration.agents[0].availableTools.includes('get_goal'));
  await rm(join(config, 'agents/template.yaml'));
  assert.equal(saved.state.configuration.agents[0].prompts.firstReply.text, 'Parent seed\nChild seed');
});

test('SUPER requires a parent and standalone array elements; invalid inherited tools still fail before intake', async t => {
  const { definitions, save, options, storage } = await setup(t);
  for (const patch of [
    { extends: undefined, instructions: '{{ SUPER }}' },
    { availableTools: ['prefix{{ SUPER }}'] },
    { allowedSkills: ['{{ SUPER }}.md'] },
    { allowedAgents: ['{{ SUPER }}child'] },
    { prompts: { firstReply: { tools: ['{{ SUPER }}', 'unknown_tool'] } } },
  ]) {
    await save('root', { ...definitions.root, ...patch });
    await assert.rejects(runOnce(options), /Configuration error/);
    assert.equal((await loadProduction(new Store(storage))).requests.length, 0);
  }
});

test('invalid inheritance, identities, messages and tool schemas fail before intake', async t => {
  const { config, definitions, save, options, storage } = await setup(t);
  for (const patch of [
    { extends: 'builtin:missing' }, { extends: 'config:child' }, { extends: '../outside' },
    { name: undefined }, { role: 'worker' }, { prompts: { childReview: { text: 'retired' } } },
    { prompts: { firstReply: 'old string' } }, { prompts: { firstReply: { tools: 'get_goal' } } },
    { prompts: { firstReply: { tools: ['missing'] } } },
    { prompts: { firstReply: { tools: ['read'] } } },
    { prompts: { firstReply: { tools: ['update_goal'] } } },
    { prompts: { firstReply: { tools: ['web_search'] } } },
  ]) {
    await save('child', { ...definitions.child, ...patch });
    await assert.rejects(runOnce(options), /Configuration error/);
    assert.equal((await loadProduction(new Store(storage))).requests.length, 0);
  }
  await save('child', { ...definitions.child, extends: 'config:template' });
  await save('template', { schemaVersion: 3, id: 'template', extends: 'config:child' });
  await assert.rejects(loadAgentConfiguration(config), /Inheritance cycle/);
  await rm(join(config, 'agents/template.yaml'));
  const outside = join(config, '..', 'outside.json');
  await json(outside, { schemaVersion: 3, id: 'template' });
  await symlink(outside, join(config, 'agents/template.yaml'));
  await assert.rejects(loadAgentConfiguration(config), /missing or unreadable/);
});

test('empty base stays empty and does not inject Pi defaults, skill guidance or a goal seed', async t => {
  const { definitions, save, options } = await setup(t);
  definitions.root.extends = 'builtin:agent'; await save('root');
  const contexts = capture(t);
  const { run: saved, messages } = await run(options);
  assert.equal(saved.state.configuration.agents[0].instructions, '');
  assert.deepEqual(Object.keys(saved.state.configuration.agents[0].prompts), [...lifecycleNames]);
  assert.deepEqual(injected(messages), []);
  for (const context of contexts) {
    const text = context.messages.filter(m => m.role === 'system').map(plain).join('\n');
    assert.doesNotMatch(text, /expert coding assistant|Before planning|You are the root|skill_list/);
  }
});

test('configured calls bypass model permissions, repeat in order, persist and do not add inference', async t => {
  const { definitions, save, options } = await setup(t);
  definitions.root.prompts = {
    firstPrompt: { text: '', tools: ['skill_list'] },
    firstReply: { tools: ['get_goal', 'ls', 'get_goal'] },
    finalAnswer: { text: '', tools: ['get_goal'] },
    spawnFinished: { text: 'Review the result', tools: ['get_goal'] },
  };
  // This scenario tests an explicit goal injection, not the worker fixture's
  // evolving default startup tool list.
  definitions.child.prompts = { firstReply: { tools: ['get_goal'] } };
  await save('root'); await save('child');
  options.scenario.responses = [
    { agent: 'root', tool: 'spawn_agent', arguments: { kind: 'child', title: 'Task', goal: 'Verify' } },
    ...finish('child', 'Child evidence.'), { agent: 'root', text: 'Still working.' }, ...finish(),
  ];
  const contexts = capture(t);
  const { run: saved, messages } = await run(options);
  assert.equal(saved.state.status, 'completed');
  assert.equal(saved.inferences.length, options.scenario.responses.length);
  const rootCalls = injected(contexts[0].messages);
  assert.deepEqual(rootCalls.map(m => m.toolName), ['skill_list', 'get_goal', 'ls', 'get_goal']);
  assert.equal(rootCalls[0].details.event, 'firstPrompt');
  assert(rootCalls.every(m => !m.isError));
  assert(injected(messages).some(m => m.details.event === 'spawnFinished'));
  assert(injected(messages).some(m => m.details.event === 'finalAnswer'));
  const childContext = contexts[1];
  assert.equal(injected(childContext.messages).filter(m => m.toolName === 'get_goal').length, 1);
  assert.deepEqual(childContext.messages.filter(m => m.role === 'system').flatMap(m => m.toolsAdded ?? []).map(t => t.name), ['update_goal']);
  for (const result of injected(messages)) {
    const calls = messages.filter(m => m.role === 'assistant').flatMap(m => m.content).filter(p => p.type === 'toolCall' && p.id === result.toolCallId);
    assert.equal(calls.length, 1); assert.deepEqual(calls[0].arguments, {});
  }
  for (const context of contexts) {
    assert(!context.messages.filter(m => m.role === 'system').flatMap(m => m.toolsAdded ?? []).some(tool => ['get_goal', 'ls', 'skill_list'].includes(tool.name)));
  }
});

test('OpenRouter-compatible serialization retains undeclared injected calls without exposing tools (offline)', async t => {
  const { options } = await setup(t);
  const contexts = capture(t);
  await run(options);
  let payload;
  const model = { id: 'offline', name: 'Offline', api: 'openai-completions', provider: 'openrouter',
    baseUrl: 'https://example.invalid/v1', reasoning: false, input: ['text'], contextWindow: 262144, maxTokens: 100,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const stream = streamCompletions(model, contexts[0], { apiKey: 'offline-test', fetch: async (_url, init) => {
    payload = JSON.parse(init.body);
    return new Response('data: ' + JSON.stringify({ id: 'offline', model: 'offline', choices: [
      { index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null },
    ] }) + '\n\ndata: ' + JSON.stringify({ id: 'offline', model: 'offline', choices: [
      { index: 0, delta: {}, finish_reason: 'stop' },
    ] }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const reply = await stream.result();
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  assert(!payload.tools.some(t => t.function?.name === 'get_goal'));
  const call = payload.messages.flatMap(m => m.tool_calls ?? []).find(c => c.function.name === 'get_goal');
  assert(call); assert.equal(call.function.arguments, '{}');
  assert(payload.messages.some(m => m.role === 'tool' && m.tool_call_id === call.id));
});

test('empty spawnFinished preserves mandatory result data without rerunning firstReply', async t => {
  const { definitions, save, options } = await setup(t);
  definitions.root.prompts = { spawnFinished: { text: '', tools: [] } }; await save('root');
  options.scenario.responses = [
    { agent: 'root', tool: 'spawn_agent', arguments: { kind: 'child', title: 'Review', goal: 'Verify' } },
    ...finish('child', 'Child evidence.'), ...finish(),
  ];
  const contexts = capture(t);
  const { run: saved, messages } = await run(options);
  assert.equal(saved.state.agents[0].sessions.length, 1);
  assert.equal(injected(contexts[2].messages).filter(m => m.toolName === 'get_goal').length, 1);
  assert.equal(injected(messages).filter(m => m.details.event === 'spawnFinished').length, 0);
  const event = messages.find(m => m.role === 'custom' && m.customType === 'refainery-child-result');
  assert.equal(event.details.result.report, 'Child evidence.');
  assert(contexts[2].messages.some(m => m.role === 'user' && plain(m).includes('Child evidence.')));
});

test('source edits after acceptance cannot change frozen prompts or injections', async t => {
  const { options, config, definitions } = await setup(t);
  let changed = false;
  options.onProgress = stage => {
    if (stage === 'agent-executing' && !changed) {
      changed = true;
      writeFileSync(join(config, 'agents/root.yaml'), stringify({ ...definitions.root,
        instructions: 'NEW UNFROZEN TEXT', prompts: { firstReply: { text: 'NEW SEED', tools: [] } } }));
    }
  };
  const { run: saved, messages, store } = await run(options);
  assert.doesNotMatch(saved.state.configuration.agents[0].instructions, /NEW UNFROZEN/);
  assert(injected(messages).some(m => m.toolName === 'get_goal'));
  assert(!messages.some(m => plain(m).includes('NEW SEED')));
  const current = await loadAgentConfiguration(config);
  assert.notEqual(current.agents[0].sources.at(-1).sha256, saved.state.configuration.agents[0].sources.at(-1).sha256);
  // A historical reader does not need any original config files.
  await rm(config, { recursive: true });
  assert.equal((await loadRun(store, saved.state.runId)).state.status, 'completed');
});

test('native injection failures are paired real error results, not manufactured success', async t => {
  const { definitions, save, options, storage } = await setup(t);
  definitions.root.prompts = { firstReply: { text: '', tools: ['ls'] } }; await save('root');
  options.onProgress = stage => {
    if (stage === 'agent-executing') for (const entry of readdirSync(join(storage, 'workspaces'))) {
      rmSync(join(storage, 'workspaces', entry), { recursive: true });
    }
  };
  await assert.rejects(runOnce(options), /interrupted/);
  const store = new Store(storage), data = await loadProduction(store);
  const saved = await loadRun(store, data.runs[0].id);
  const session = saved.sessions[0];
  const messages = SessionManager.open(store.path(`runs/${saved.state.runId}`, session.path)).buildSessionContext().messages;
  const results = injected(messages);
  assert.equal(results.length, 1); assert.equal(results[0].isError, true);
  assert.match(plain(results[0]), /not found|exist|ENOENT|directory/i);
  assert.equal(saved.state.status, 'interrupted'); assert.equal(saved.state.resultSummary, null);
});

test('clearing reminders does not fabricate root completion', async t => {
  const { definitions, save, options, storage } = await setup(t);
  definitions.root.extends = 'builtin:agent'; await save('root');
  options.scenario.responses = [{ agent: 'root', text: 'Stopped without updating the goal.' }];
  await assert.rejects(runOnce(options), /interrupted/);
  const data = await loadProduction(new Store(storage));
  assert.equal(data.runs[0].checkpoints[0].status, 'interrupted');
  assert.equal(data.runs[0].checkpoints[0].resultSummary, null);
});

test('boot rejects invalid injected tool before opening a listener', async t => {
  const { config, definitions, save, storage } = await setup(t);
  definitions.child.prompts = { firstReply: { tools: ['read'] } }; await save('child');
  const environment = `export const configRoot = ${JSON.stringify(config)};
    export const storageRoot = ${JSON.stringify(storage)};
    export const workspaceRoot = ${JSON.stringify(join(storage, 'workspace'))};
    export const environment = () => 'test';
    export const modelConfiguration = () => { throw Error('MODEL_SETUP_REACHED'); };`;
  const script = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (url.endsWith('/source/environment.ts')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(environment)} };
      return next(url, context);
    }});
    await import('./source/main.ts');`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Configuration error.*prompts.firstReply.tools\[0\].*does not accept/s);
  assert.doesNotMatch(result.stdout, /port 8080/);
  assert.doesNotMatch(result.stderr, /MODEL_SETUP_REACHED/);
});
