// Current config-owned agents, native tools and scoped Git publication. Offline only.
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, mkdtemp, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runOnce } from '../source/backend/runner.ts';
import { loadAgentConfiguration } from '../source/backend/agent-config.ts';
import { loadScenario } from '../source/backend/scenario.ts';
import { modelConfiguration } from '../source/environment.ts';
const configRoot = '/app/tests/fixtures/config';
import { Store } from '../source/backend/storage.ts';
import { loadProduction } from '../source/backend/workflow.ts';
import { GitPublisher } from '../source/backend/git-publisher.ts';
import { loadTimeline } from '../source/backend/timeline.ts';

const base = process.env.REFAINERY_CHECK_STORAGE;
assert.ok(base, 'check.sh supplies disposable storage');
// Validate shared operator configuration without imposing fixture-specific
// agent names, delegation choices, or lifecycle injections on it.
await loadAgentConfiguration('/config-repo');
const fixtureConfig = await loadAgentConfiguration(configRoot);
assert.equal(fixtureConfig.rootAgent, 'orchestrator');
assert.deepEqual(fixtureConfig.agents.find(agent => agent.id === 'implementer').allowedAgents, ['tester']);
const model = await modelConfiguration(configRoot);
const options = { config: configRoot, selectedModel: model.model, apiKey: '',
  contextWindow: model.contextWindow, compactionReserveTokens: model.compactionReserveTokens,
  registryURL: join(configRoot, model.registry) };
for (const name of ['happy-path', 'nested-agents']) {
  const storage = join(base, `agents-${name}`); await mkdir(storage);
  const scenario = await loadScenario(configRoot, name);
  const result = await runOnce({ ...options, storage, prompt: scenario.prompt, scenario });
  assert.equal(result.outcome, 'completed');
  const data = await loadProduction(new Store(storage)), state = data.runs[0].checkpoints[0];
  assert.equal(state.schemaVersion, 3);
  assert.equal(state.agents.length, name === 'happy-path' ? 2 : 3);
  assert.equal(data.inferences.length, scenario.responses.length);
  const timeline = await loadTimeline(new Store(storage), result.runId);
  assert.equal(timeline.agents.length, state.agents.length);
  assert.equal(timeline.groups.filter(group => group.agentId === state.rootAgentId).at(-1).resumed, true);
  assert(timeline.groups.flatMap(group => group.items).some(item => item.kind === 'tool-result'));
  assert.equal(await readFile(join(storage, 'workspaces', result.requestId, 'hello.txt'), 'utf8'),
    name === 'happy-path' ? 'Hello from refAInery.\n' : 'Hello from nested agents.\n');
}
const execute = promisify(execFile), root = join(base, 'agent-git-repository');
await mkdir(root, { recursive: true });
const git = async (...args) => (await execute('git', ['-c', 'user.name=Strappy', '-c', 'user.email=strappy@jeffburg.com', ...args],
  { cwd: root, maxBuffer: 8 * 1024 * 1024 })).stdout;
await git('init', '-b', 'main');
await writeFile(join(root, 'README.md'), 'Disposable agent tree repository\n');
await git('add', 'README.md'); await git('commit', '-m', 'chore: initialize fixture');
await writeFile(join(root, 'unrelated.txt'), 'Operator-staged work\n'); await git('add', 'unrelated.txt');
const staged = await git('diff', '--cached');
const nested = await loadScenario(configRoot, 'nested-agents');
const scenario = { ...nested, responses: [
  { agent: 'orchestrator', text: 'Working detail. '.repeat(4000), tool: 'get_goal', arguments: {} },
  { agent: 'orchestrator', text: 'Working detail. '.repeat(4000), tool: 'get_goal', arguments: {} },
  { agent: 'orchestrator', text: 'Compaction summary: continue the same goal and preserve the recorded workflow.' }, ...nested.responses,
] };
// With Pi 1.5's corrected faux cache accounting, two ~15k-token replies
// exceed this 28k threshold without relying on double-counted input tokens.
const result = await runOnce({ ...options, storage: root, workspaceRoot: join(base, 'git-workspace'), prompt: scenario.prompt, scenario,
  contextWindow: 48000, compactionReserveTokens: 20000, git: { root } });
assert.equal(result.outcome, 'completed');
assert.equal(await git('diff', '--cached'), staged);
const data = await loadProduction(new Store(root));
assert.deepEqual(data.runs[0].checkpoints[0].agents[0].sessions.map(session => session.stopReason), ['goal-submitted']);
assert.equal(data.runs[0].sessions.length, 3);
assert(data.inferences.some(call => call.purpose === 'compaction' && call.revision === 2));
const paths = (await git('ls-tree', '-r', '--name-only', 'HEAD')).trim().split('\n');
assert(!paths.includes('unrelated.txt'));
assert(!paths.some(path => /\/(workspaces|pi-private)\//.test(path)));
const revisions = (await git('rev-list', '--reverse', 'HEAD')).trim().split('\n').slice(1);
let prior = 0, registryCommits = 0;
for (const revision of revisions) {
  const snapshot = await mkdtemp(join(tmpdir(), 'refainery-agent-git-'));
  try {
    const files = (await git('ls-tree', '-r', '--name-only', revision)).trim().split('\n').filter(path => /^(requests|runs|registry)\//.test(path));
    for (const path of files) {
      await mkdir(dirname(join(snapshot, path)), { recursive: true });
      await writeFile(join(snapshot, path), await git('show', `${revision}:${path}`));
    }
    const saved = await loadProduction(new Store(snapshot));
    if (!saved.runs.length) {
      // The catalog is durable before intake creates its first run checkpoint.
      assert(files.length > 0 && files.every(path => path.startsWith('registry/snapshots/')));
      registryCommits++;
    } else {
      const state = saved.runs[0].checkpoints[0];
      assert(state.number > prior); prior = state.number;
    }
  } finally { await rm(snapshot, { recursive: true, force: true }); }
}
assert.equal(registryCommits, 1);
assert.equal((await git('ls-files', '--others', '--exclude-standard', 'registry/snapshots')).trim(), '');
// Even a terminal-looking journal cannot unlock intake after publication fails.
const publish = GitPublisher.prototype.publish;
GitPublisher.prototype.publish = async function(files, message) {
  if (message.endsWith(' ended')) throw new Error('Injected final tree publication failure');
  return publish.call(this, files, message);
};
const failOptions = { ...options, storage: root, workspaceRoot: join(base, 'git-workspace'), prompt: 'Test final publication',
  git: { root }, scenario: { prompt: 'Test final publication', rootAgent: 'tester', responses: [
    { agent: 'tester', tool: 'update_goal', arguments: { status: 'complete', report: 'Done.' } },
  ] } };
try { await assert.rejects(runOnce(failOptions), error => /Injected final tree publication failure/.test(error.cause?.message)); }
finally { GitPublisher.prototype.publish = publish; }
assert.match(await readFile(join(root, '.writer-lock/owner.json'), 'utf8'), /pid/);
await assert.rejects(runOnce(failOptions), /EEXIST/);
assert.equal(await git('diff', '--cached'), staged);
console.log(`Agent integration passed: shared catalog and offline fixtures, native tools, nested delegation, native compaction, ${revisions.length - registryCommits} independently reconstructed Git checkpoints plus ${registryCommits} pre-intake registry commit, and failed-publication lock.`);
