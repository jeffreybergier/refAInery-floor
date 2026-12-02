import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

function invoke(reply, args = []) {
  const replacement = `export async function controlRequest(message) {
    if (message.prompt !== 'Keep my goal.\\n' || message.priority !== 'background' || message.rootAgent !== 'worker' || message.sourceRequestId !== 'repeatable') throw Error('Intake payload changed');
    return ${JSON.stringify(reply)};
  }`;
  const hook = `import { registerHooks } from 'node:module'; registerHooks({ load(url, context, next) {
    if (url.endsWith('/source/backend/web-dispatch.ts')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(replacement)} };
    return next(url, context);
  }});`;
  return spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`,
    'source/submit.ts', '--prompt-stdin', '--priority', 'background', '--root-agent', 'worker', '--request-key', 'repeatable', ...args], {
    input: 'Keep my goal.\n', encoding: 'utf8', timeout: 15000,
  });
}

// @relation(RF-SWT-FLOOR-017, scope=line, role=Test)
test('CLI is a credential-free client of common durable intake and returns a nullable run ID', () => {
  const accepted = { requestId: 'request-accepted', runId: null, status: 'queued' };
  const result = invoke(JSON.stringify(accepted));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /intake key: repeatable/);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)), accepted);
});

// @relation(RF-SWT-FLOOR-017, scope=line, role=Test)
test('CLI never treats an empty, truncated or rejected acknowledgment as success', () => {
  for (const reply of ['', '{', '{}', 'rejected']) {
    const result = invoke(reply);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /intake key: repeatable/);
    assert.match(result.stderr, /confirm durable acceptance|Submission rejected/);
  }
});
