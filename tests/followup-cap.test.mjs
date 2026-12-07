import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { SessionFollowups } from '../source/backend/session-followup.ts';
import { SubmissionError } from '../source/backend/web-dispatch.ts';

const keys = ['session-0', 'session-1', 'session-2', 'session-3'];
const target = { file: '/rf-followup-session.jsonl', cwd: '/' };

// Gated target resolver: `called` is set synchronously while send() reserves
// its slot, and `released` only once the test lets resolution complete.
function gate() {
  const state = { called: false, released: false };
  state.target = async () => {
    state.called = true;
    await new Promise(accept => { state.unblock = accept; });
    return target;
  };
  state.release = () => { state.released = true; state.unblock?.(); };
  return state;
}

// Sleep-based waits would be timing-sensitive; instead park on the service's
// own change signal until every listed key has left the running state.
async function waitForClose(events, followups, watching) {
  for (;;) {
    if (!watching.some(key => followups.status(key) === 'running')) return;
    await once(events, 'changed');
  }
}

// @relation(RF-SWT-FLOOR-047, RF-SYST-015, scope=line, role=Test)
test('follow-up reservations cap at four, are held across resolution, and free when children close', async t => {
  const events = new EventEmitter();
  const followups = new SessionFollowups(() => events.emit('changed'));
  t.after(() => followups.close());

  // /bin/sleep rejects the injected --print argument and exits nonzero right
  // away, so each reserved run becomes a real child process that promptly
  // closes once target resolution is released.
  const gates = keys.map(() => gate());
  const failures = [];
  const sends = gates.map((g, i) =>
    followups.send(keys[i], 'follow up', { executable: '/bin/sleep', env: process.env }, g.target));
  for (const send of sends) send.catch(error => failures.push(error));

  // send() reserves the slot synchronously before awaiting its target, and
  // each gate is provably still unresolved at this point.
  gates.forEach((g, i) => {
    assert.equal(g.called, true, `${keys[i]}: target resolution must have been requested`);
    assert.equal(g.released, false, `${keys[i]}: target resolution cannot have completed yet`);
    assert.equal(followups.status(keys[i]), 'running', `${keys[i]}: slot must be reserved before resolution completes`);
  });

  // With four reservations outstanding, a fifth send on another session is
  // refused with 503 before any work starts.
  const overflow = gate();
  await assert.rejects(
    followups.send('overflow', 'follow up', { executable: '/bin/sleep', env: process.env }, overflow.target),
    error => error instanceof SubmissionError && error.status === 503,
    'the fifth concurrent follow-up must be rejected with HTTP 503');
  assert.equal(overflow.called, false, 'the refused send must not start resolving its target');

  // Let the four runs proceed; each spawns and closes, releasing its slot.
  for (const g of gates) g.release();
  await waitForClose(events, followups, keys);
  for (const key of keys) assert.equal(followups.status(key), 'failed', `${key}: nonzero child close settles as failed`);
  assert.deepEqual(failures, [], 'no reserved send may reject');

  // The closed children freed the reservations, so a new send is admitted.
  const next = gate();
  const accepted = followups.send('after-close', 'follow up', { executable: '/bin/sleep', env: process.env }, next.target);
  accepted.catch(() => {}); // Teardown below ends this run either way.
  assert.equal(followups.status('after-close'), 'running');
  next.release();
});

// @relation(RF-SWT-FLOOR-047, scope=line, role=Test)
test('a follow-up whose process cannot be spawned reports unavailable and frees its reservation', async t => {
  const events = new EventEmitter();
  const followups = new SessionFollowups(() => events.emit('changed'));
  t.after(() => followups.close());

  await assert.rejects(
    followups.send('broken-pi', 'follow up', { executable: '/rf-nonexistent-pi-fixture', env: process.env },
      async () => target),
    error => error instanceof SubmissionError && error.status === 503 && /follow-up/i.test(error.message),
    'a failed startup must report the follow-up unavailable with HTTP 503');

  // The unspawnable process still closes, and its close releases the slot so
  // a later send is admitted.
  await waitForClose(events, followups, ['broken-pi']);
  assert.equal(followups.status('broken-pi'), 'failed');
  const next = gate();
  const accepted = followups.send('next-after-failure', 'follow up', { executable: '/bin/sleep', env: process.env }, next.target);
  accepted.catch(() => {}); // Teardown below ends this run either way.
  assert.equal(followups.status('next-after-failure'), 'running');
  next.release();
});

// @relation(RF-SWT-FLOOR-047, scope=line, role=Test)
test('a failed target resolution reports failure and releases its reservation without a child', async t => {
  const events = new EventEmitter();
  const followups = new SessionFollowups(() => events.emit('changed'));
  t.after(() => followups.close());

  await assert.rejects(
    followups.send('lost-target', 'follow up', { executable: '/bin/sleep', env: process.env },
      async () => { throw new Error('workspace is gone'); }),
    /workspace is gone/);
  assert.equal(followups.status('lost-target'), 'idle', 'the reservation must be released when resolution fails');

  const g = gate();
  const accepted = followups.send('after-resolve-failure', 'follow up', { executable: '/bin/sleep', env: process.env }, g.target);
  accepted.catch(() => {}); // Teardown below ends this run either way.
  assert.equal(followups.status('after-resolve-failure'), 'running');
  g.release();
});
