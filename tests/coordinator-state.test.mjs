import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CoordinatorState, IntakeConflict } from '../source/backend/coordinator-state.ts';

const input = { prompt: 'Keep the exact goal\n', source: 'web', rootAgent: 'assistant', sourceRequestId: 'retry' };

async function directory(t) {
  const parent = await mkdtemp(join(tmpdir(), 'refainery-coordinator-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return join(parent, 'state', 'refainery');
}

// @relation(RF-SWT-FLOOR-021, RF-SWT-FLOOR-040, scope=line, role=Test)
test('acknowledged intake and cancelled queued work survive reopen with scoped idempotency', async t => {
  const root = await directory(t);
  let db = await CoordinatorState.open(root);
  let id;
  try {
    id = db.submit(input).request.id;
    assert.equal(db.submit(input).request.id, id);
    assert.throws(() => db.submit({ ...input, prompt: 'Different' }), IntakeConflict);
    assert.notEqual(db.submit({ ...input, source: 'cli' }).request.id, id);
    assert.equal(db.cancel(id), true);
    assert.equal(db.claim(id), false);
    await assert.rejects(CoordinatorState.open(root), /Another coordinator/);
    assert.equal((await stat(join(root, 'coordinator.sqlite'))).mode & 0o777, 0o600);
  } finally { db.close(); }
  db = await CoordinatorState.open(root);
  try {
    db.recoverOnStartup();
    assert.equal(db.submit(input).status, 'cancelled');
    assert.equal(db.submit(input).request.id, id);
    assert.deepEqual(db.active().map(item => item.request.source), ['cli']);
    assert.equal(db.get(id).request.prompt, input.prompt);
  } finally { db.close(); }
});

// @relation(RF-SWT-FLOOR-082, scope=line, role=Test)
test('session context batches request and workflow reads regardless of session count', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = await CoordinatorState.open(await directory(t));
  t.after(() => db.close());
  const linked = db.submit(input).request.id;
  db.claim(linked);
  db.checkpoint({ runId: 'linked-run', requestId: linked, status: 'running', agents: [] }, true);
  db.checkpoint({ runId: 'linked-run', requestId: linked, status: 'completed', agents: [] }, false);
  const active = db.submit({ ...input, sourceRequestId: 'active' }).request.id;
  const unrelated = db.submit({ ...input, sourceRequestId: 'unrelated' }).request.id;
  db.cancel(unrelated);

  const prepare = DatabaseSync.prototype.prepare;
  const sql = t.mock.method(DatabaseSync.prototype, 'prepare', function (query) { return prepare.call(this, query); });
  const context = db.sessionContext(new Set([linked, ...Array.from({ length: 500 }, (_, i) => `absent-${i}`)]),
    new Set(['linked-run', 'absent-run']));
  assert.equal(sql.mock.callCount(), 2, 'one request query and one workflow query, not SELECTs per ID');
  assert.ok(sql.mock.calls.every(call => /^SELECT\b/.test(call.arguments[0])));
  assert.deepEqual(context.requests.map(row => row.request.id).sort(), [linked, active].sort(),
    'include linked history and active requests without transcripts, but not unrelated history');
  assert.deepEqual([...context.workflows.keys()], ['linked-run']);
  assert.equal(context.workflows.get('linked-run').status, 'completed');
});

test('upgrading a v2 coordinator preserves requests and reserves legacy operation IDs', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = await directory(t);
  const current = await CoordinatorState.open(root);
  const id = current.submit(input).request.id;
  const file = current.stateFile;
  current.close();
  const old = new DatabaseSync(file);
  old.exec("DROP TABLE command_receipts; PRAGMA user_version = 2; INSERT INTO session_reads VALUES ('old', 'rev', 1)");
  old.close();

  const upgraded = await CoordinatorState.open(root);
  try {
    assert.equal(upgraded.get(id).request.prompt, input.prompt);
    assert.throws(() => upgraded.replayCommand('submit', { id: input.sourceRequestId, fingerprint: 'digest' }), IntakeConflict);
    const key = { id: 'new', fingerprint: 'digest' };
    assert.equal(upgraded.replayCommand('cancel', key), undefined);
    assert.equal(upgraded.cancel(id, key), true);
    assert.deepEqual(upgraded.replayCommand('cancel', key), { requestId: id, cancellationAccepted: true });
    const inspect = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(inspect.prepare('SELECT revision FROM session_reads WHERE key = ?').get('old').revision, 'rev'); }
    finally { inspect.close(); }
  } finally { upgraded.close(); }
});

// @relation(RF-SWT-FLOOR-040, scope=line, role=Test)
test('the owner claim is a PID file, not a database, and a lock left by a dead PID is reclaimed', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = await directory(t);
  const db = await CoordinatorState.open(root);
  try {
    const lock = join(root, 'owner.pid');
    assert.equal((await stat(lock)).size, String(process.pid).length + 1);
    assert.equal((await stat(lock)).mode & 0o777, 0o600);
    assert.equal(existsSync(join(root, 'owner.sqlite')), false, 'the lock is no longer a database');
    assert.throws(() => new DatabaseSync(lock).prepare('SELECT name FROM sqlite_master').all(), /not a database|malformed/i);
    assert.equal(existsSync(join(root, 'owner.pid-journal')), false, 'locking must not leave journal files behind');
  } finally { db.close(); }

  // A lock left behind by a crashed coordinator must not wedge the state directory.
  await writeFile(join(root, 'owner.pid'), '999999\n');
  const reclaimed = await CoordinatorState.open(root);
  try {
    assert.equal((await readFile(join(root, 'owner.pid'), 'utf8')).trim(), String(process.pid));
    assert.equal(reclaimed.submit({ ...input, sourceRequestId: 'after-crash' }).status, 'queued');
  } finally { reclaimed.close(); }
});

// @relation(RF-SWT-FLOOR-004, scope=line, role=Test)
test('startup recovers unstarted claims and compatible runs, but not cancelled or legacy runs', async t => {
  const root = await directory(t);
  const module = new URL('../source/backend/coordinator-state.ts', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { writeSync } from 'node:fs';
    import { CoordinatorState } from ${JSON.stringify(module)};
    const db = await CoordinatorState.open(process.argv[1]);
    const [a, b, c, d, e] = ['starting', 'legacy-running', 'cancel-running', 'queued', 'recoverable'].map(sourceRequestId =>
      db.submit({ ...${JSON.stringify(input)}, sourceRequestId }).request.id);
    for (const id of [a, b, c, e]) assert(db.claim(id));
    for (const requestId of [b, c, e]) db.checkpoint({ runId: 'run-' + requestId, requestId, status: 'running',
      ...(requestId === b ? {} : { recovery: { version: 1 } }) }, true);
    assert(db.cancel(c));
    assert.equal(db.get(c).status, 'running');
    assert(db.get(c).cancelRequested);
    writeSync(1, JSON.stringify([a, b, c, d, e]));
    process.kill(process.pid, 'SIGKILL');
  `, root], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const [a, b, c, d, e] = JSON.parse(child.stdout);
  const db = await CoordinatorState.open(root);
  try {
    db.recoverOnStartup();
    assert.deepEqual([a, b, c, d, e].map(id => db.get(id).status), ['queued', 'interrupted', 'cancelled', 'queued', 'running']);
    assert.equal(db.get(b).runId, 'run-' + b);
    assert.equal(db.workflow('run-' + c).status, 'interrupted');
    assert.equal(db.get(e).runId, 'run-' + e);
    assert.deepEqual(db.active().map(item => item.request.id), [a, d, e]);
    assert.equal(db.claim(a), true);
    for (const id of [b, c, e]) assert.equal(db.claim(id), false);
  } finally { db.close(); }
});
