import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';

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

// @relation(RF-SWT-FLOOR-157, scope=range_start, role=Test)
test('CLI forwards --thinking-levels pairs to the control socket and rejects malformed values', () => {
  const echo = `/tmp/refainery-cli-echo-${process.pid}`;
  const replacement = `import { writeFileSync } from 'node:fs';
export async function controlRequest(message) {
  writeFileSync(process.env.CONTROL_ECHO, JSON.stringify(message));
  return ${JSON.stringify(JSON.stringify({ requestId: 'request-accepted', runId: null }))};
}`;
  const hook = `import { registerHooks } from 'node:module'; registerHooks({ load(url, context, next) {
    if (url.endsWith('/source/backend/web-dispatch.ts')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(replacement)} };
    return next(url, context);
  }});`;
  const run = args => spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`,
    'source/submit.ts', '--prompt-stdin', ...args], { input: 'Keep my goal.\n', encoding: 'utf8', timeout: 15000,
    env: { ...process.env, CONTROL_ECHO: echo } });
  try {
    const accepted = run(['--root-agent', 'worker', '--thinking-levels', 'worker=high,finisher=off']);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.deepEqual(JSON.parse(readFileSync(echo, 'utf8')).thinkingLevels, { worker: 'high', finisher: 'off' });
    for (const value of ['worker=loud', 'worker', '=high']) {
      const rejected = run(['--root-agent', 'worker', '--thinking-levels', value]);
      assert.equal(rejected.status, 1, `accepted ${value}`);
      assert.match(rejected.stderr, /Invalid --thinking-levels/);
    }
  } finally { rmSync(echo, { force: true }); }
});
// @relation(RF-SWT-FLOOR-157, scope=range_end)
