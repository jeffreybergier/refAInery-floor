// Real runner + native Pi tools + Git publisher, never the user's repository.
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, mkdtemp, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runOnce } from '../source/backend/runner.ts';
import { loadScenario } from '../source/backend/scenario.ts';
import { modelConfiguration, configRoot } from '../source/environment.ts';
import { Store } from '../source/backend/storage.ts';
import { loadProduction } from '../source/backend/workflow.ts';
import { GitPublisher } from '../source/backend/git-publisher.ts';
const execute = promisify(execFile);
if (!process.env.REFAINERY_CHECK_STORAGE) throw new Error('Run through test check');
const root = join(process.env.REFAINERY_CHECK_STORAGE, 'git-repository');
await mkdir(join(root, 'test'), { recursive: true });
const git = async (...args) => (await execute('git', ['-c', 'user.name=Strappy', '-c', 'user.email=strappy@jeffburg.com', ...args], { cwd: root, maxBuffer: 8 * 1024 * 1024 })).stdout;
await git('init', '-b', 'main');
await writeFile(join(root, 'README.md'), 'Disposable integration repository\n');
await git('add', 'README.md'); await git('commit', '-m', 'chore: initialize fixture');
await writeFile(join(root, 'unrelated.txt'), 'Operator-staged work\n'); await git('add', 'unrelated.txt');
const staged = await git('diff', '--cached');
const config = new URL('./fixtures/legacy-config/', import.meta.url).pathname,
  model = await modelConfiguration(config), originalScenario = await loadScenario(config, 'happy-path');
const scenario = { ...originalScenario, responses: [
  { agent: 'orchestrator', text: 'Context observations for handoff. '.repeat(6000),
    tool: 'update_plan', arguments: { plan: [] } },
  { agent: 'orchestrator', text: 'Continue the original goal and preserve the saved workflow.' },
  ...originalScenario.responses,
] };
const result = await runOnce({ storage: join(root, 'test'), config, prompt: scenario.prompt, scenario,
  selectedModel: model.model, contextWindow: 60000, compactionReserveTokens: 20000,
  registryURL: join(config, model.registry), apiKey: '',
  git: { root, environment: 'test' } });
assert.equal(result.outcome, 'completed');
assert.equal(await git('diff', '--cached'), staged);
const paths = (await git('ls-tree', '-r', '--name-only', 'HEAD')).trim().split('\n');
assert(paths.includes(`test/runs/${result.runId}/workflow.jsonl`));
assert(paths.includes(`test/runs/${result.runId}/sessions/orchestrator.jsonl`));
assert(paths.includes(`test/runs/${result.runId}/sessions/orchestrator-002.jsonl`));
const conversations = (await loadProduction(new Store(join(root, 'test')))).runs[0].checkpoints.at(-1).orchestrator.sessions;
assert.equal(conversations.length, 2);
assert.equal(conversations[0].stopReason, 'context-limit');
assert(paths.some(path => path.startsWith('test/registry/snapshots/')));
assert(!paths.some(path => /\/(exports|inferences|checkpoints|workspaces|pi-private)\//.test(path)));
assert(!paths.includes('unrelated.txt'));
assert.equal((await git('status', '--porcelain', '--', 'test/runs', 'test/requests')).trim(), '');
const revisions = (await git('rev-list', '--reverse', 'HEAD')).trim().split('\n').slice(1);
assert(revisions.length >= 10);
let prior = 0;
for (const revision of revisions) {
  const snapshot = await mkdtemp(join(tmpdir(), 'refainery-git-snapshot-'));
  try {
    const files = (await git('ls-tree', '-r', '--name-only', revision)).trim().split('\n').filter(path => path.startsWith('test/'));
    for (const path of files) {
      await mkdir(dirname(join(snapshot, path)), { recursive: true });
      await writeFile(join(snapshot, path), await git('show', `${revision}:${path}`));
    }
    const saved = await loadProduction(new Store(join(snapshot, 'test')));
    const state = saved.runs[0].checkpoints.at(-1);
    assert(state.number > prior); prior = state.number;
    assert.match(await git('show', '-s', '--format=%s', revision), /^chore\(storage\):/);
  } finally { await rm(snapshot, { recursive: true, force: true }); }
}
assert.equal((await loadProduction(new Store(join(root, 'test')))).runs[0].checkpoints.at(-1).number, prior);
assert.equal(await readFile(join(root, 'unrelated.txt'), 'utf8'), 'Operator-staged work\n');
// A final Git failure must still block a future process, even though the
// already-synced journal can contain a terminal-looking completion event.
const originalPublish = GitPublisher.prototype.publish;
GitPublisher.prototype.publish = async function(files, message) {
  if (message.endsWith(' ended')) throw new Error('Injected final Git publication failure');
  return originalPublish.call(this, files, message);
};
const finalOptions = { storage: join(root, 'test'), config, prompt: 'Final publication failure',
  selectedModel: model.model, registryURL: join(config, model.registry), apiKey: '',
  git: { root, environment: 'test' }, scenario: { prompt: 'Final publication failure', responses: [
    { agent: 'orchestrator', tool: 'update_goal', arguments: { status: 'complete' } },
    { agent: 'orchestrator', text: 'Done' },
  ] } };
try {
  await assert.rejects(runOnce(finalOptions), error => {
    assert.match(error.message, /Milestone incomplete/);
    assert.match(error.cause?.message ?? '', /Injected final Git publication failure/);
    return true;
  });
}
finally { GitPublisher.prototype.publish = originalPublish; }
assert.match(await readFile(join(root, 'test/.writer-lock/owner.json'), 'utf8'), /pid/);
const failed = (await loadProduction(new Store(join(root, 'test')))).runs.find(run => run.id !== result.runId);
assert.equal(failed.checkpoints.at(-1).phase, 'ended');
await assert.rejects(runOnce(finalOptions), /EEXIST/);
assert.equal(await git('diff', '--cached'), staged);
console.log(`Git integration passed: ${revisions.length} real runner checkpoints independently reconstructed across orchestrator rotation; scoped commits, registry provenance, unrelated staging, and final-publication failure lock preserved.`);
