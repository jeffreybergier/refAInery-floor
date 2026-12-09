// Per-key serialization of the session follow-up service, exercised directly
// on SessionFollowups with a disposable fake Pi worker (source/backend/
// session-followup.ts). The follow-up capacity ceiling (four concurrent runs)
// is covered by tests/followup-cap.test.mjs; this suite pins the remaining
// clauses of the same obligation: the session key is reserved before Pi
// starts, a second active send on the same key is refused with 409 without
// spawning anything, the literal follow-up travels on the child's stdin, the
// resolved session file and working directory reach the spawned process, and
// the reservation is released when the process closes (exit 0 settles idle,
// nonzero settles failed). All assertions live in this file; the fake worker
// below only records what the service handed it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionFollowups } from '../source/backend/session-followup.ts';
import { SubmissionError } from '../source/backend/web-dispatch.ts';

// A disposable `pi` stand-in: records the argv tail, its working directory
// and the exact bytes it consumed on stdin, then exits with the requested
// code. RECORD_EXIT_CODE selects the exit status per test.
const fakePi = async (t, record, execDir = record) => {
  await mkdir(execDir, { recursive: true });
  const executable = join(execDir, 'recording-pi.mjs');
  await writeFile(executable, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const tag = basename(process.argv[process.argv.indexOf('--session') + 1] ?? 'nosession');
writeFileSync(join(process.env.RECORD_DIR, tag + '.argv'), JSON.stringify(process.argv.slice(2)));
writeFileSync(join(process.env.RECORD_DIR, tag + '.cwd'), process.cwd());
const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  writeFileSync(join(process.env.RECORD_DIR, tag + '.prompt'), Buffer.concat(chunks));
  process.exit(Number(process.env.RECORD_EXIT_CODE ?? 0));
});
`);
  await chmod(executable, 0o755);
  return { executable, env: { ...process.env, RECORD_DIR: record } };
};

// Gated target resolver: the service must request resolution only after the
// key is reserved, and the test controls when resolution completes.
function gate(target) {
  const state = { called: 0, released: false };
  state.resolve = async () => {
    state.called += 1;
    await new Promise(accept => { state.unblock = accept; });
    state.released = true;
    return target;
  };
  state.release = () => state.unblock?.();
  return state;
}

// Sleep-based waits are timing-sensitive; park on the service's own change
// signal until every listed key has left the running state.
async function waitForClose(events, followups, watching) {
  for (;;) {
    if (!watching.some(key => followups.status(key) === 'running')) return;
    await once(events, 'changed');
  }
}

// @relation(RF-SWT-FLOOR-175, scope=range_start, role=Test)
test('the session key is reserved before Pi starts and a concurrent second send on it is refused with 409 without spawning', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-followup-key-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const record = join(root, 'record'), workspace = join(root, 'workspace');
  await mkdir(record); await mkdir(workspace);
  const sessions = { a: join(workspace, 'session-a.jsonl'), b: join(workspace, 'session-b.jsonl') };
  const events = new EventEmitter();
  const followups = new SessionFollowups(() => events.emit('changed'));
  t.after(() => followups.close());
  const pi = await fakePi(t, record, join(root, 'bin'));
  const prompt = '@desk wrap up now\nsecond line 雪 with trailing spaces   \n';

  const first = gate({ file: sessions.a, cwd: workspace });
  const running = followups.send('session-a', prompt, pi, first.resolve);
  running.catch(() => {}); // Asserted through the recorded outcome below.
  // The reservation is synchronous: resolution has been requested but cannot
  // have completed, and the key is already held.
  assert.equal(first.called, 1, 'target resolution starts only after the key is reserved');
  assert.equal(first.released, false);
  assert.equal(followups.status('session-a'), 'running', 'the key is reserved before Pi starts');

  // A second send on the same key is refused while the first run is active,
  // before it even resolves its target.
  const secondResolver = gate({ file: sessions.a, cwd: workspace });
  await assert.rejects(followups.send('session-a', prompt, pi, secondResolver.resolve),
    error => error instanceof SubmissionError && error.status === 409 && /already responding/i.test(error.message),
    'a second active send on one session key must be refused with HTTP 409');
  assert.equal(secondResolver.called, 0, 'the refused send must not resolve its target or spawn a worker');

  // A different key stays independent of the held one.
  const other = gate({ file: sessions.b, cwd: workspace });
  const independent = followups.send('session-b', 'other session', pi, other.resolve);
  independent.catch(() => {});
  assert.equal(followups.status('session-b'), 'running');

  // Let both runs proceed; each spawns the fake worker once and closes.
  first.release(); other.release();
  await waitForClose(events, followups, ['session-a', 'session-b']);

  // Exactly one worker per key ran, with the resolved session file and the
  // saved working directory, and received the literal follow-up on stdin.
  const records = (await readdir(record)).sort();
  assert.deepEqual(records, ['session-a.jsonl.argv', 'session-a.jsonl.cwd', 'session-a.jsonl.prompt',
    'session-b.jsonl.argv', 'session-b.jsonl.cwd', 'session-b.jsonl.prompt'],
    'each key must spawn exactly one worker and nothing else');
  assert.equal(await readFile(join(record, 'session-a.jsonl.argv'), 'utf8'),
    JSON.stringify(['--print', '--session', sessions.a]), 'Pi runs with --print --session <resolved file>');
  assert.equal(await readFile(join(record, 'session-a.jsonl.cwd'), 'utf8'), workspace,
    "Pi runs in the session's saved working directory");
  assert.equal(await readFile(join(record, 'session-a.jsonl.prompt'), 'utf8'), prompt,
    'the literal follow-up, including its at-sign, newlines and trailing spaces, arrives on stdin unchanged');
});
// @relation(RF-SWT-FLOOR-175, scope=range_end)

test('a follow-up closes its reservation: exit 0 settles idle and re-admits the key, a nonzero exit settles failed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-followup-close-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const record = join(root, 'record');
  await mkdir(record);
  const events = new EventEmitter();
  const followups = new SessionFollowups(() => events.emit('changed'));
  t.after(() => followups.close());
  const success = await fakePi(t, record);
  const failure = { ...success, env: { ...success.env, RECORD_EXIT_CODE: '3' } };
  const target = { file: join(root, 'session.jsonl'), cwd: root };

  // A clean close releases the reservation and settles the key idle, so the
  // next send on the same key is admitted.
  const first = followups.send('settled', 'first', success, async () => target);
  first.catch(() => {});
  await waitForClose(events, followups, ['settled']);
  assert.equal(followups.status('settled'), 'idle', 'a zero exit code settles the key idle');
  const again = followups.send('settled', 'second', success, async () => target);
  again.catch(() => {}); // Teardown below ends this run either way.
  assert.equal(followups.status('settled'), 'running', 'the released key admits a new send');
  await waitForClose(events, followups, ['settled']);

  // A nonzero close also releases the reservation, and is reported as failed.
  const failed = followups.send('failing', 'first', failure, async () => target);
  failed.catch(() => {});
  await waitForClose(events, followups, ['failing']);
  assert.equal(followups.status('failing'), 'failed', 'a nonzero exit code settles the key failed');
});
