// Cross-process coordinator ownership (RF-SW-FLOOR-035), completing the
// component coverage in tests/coordinator-state.test.mjs: the in-process
// suite proves dead-PID reclamation and competing claims inside one process,
// while this suite runs the claim against a genuinely separate OS process,
// the way a second service start would. The child process is a disposable
// Node script that opens the same state directory through CoordinatorState;
// nothing here touches the running service, live state or credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoordinatorState } from '../source/backend/coordinator-state.ts';

const moduleUrl = path => new URL(path, import.meta.url).href;

// A child process that attempts the same owner claim and prints the outcome.
// Exit 0 means the claim was refused with the ownership error; exit 1 means
// the child opened the state successfully (used for the released-claim case).
const claimChild = async (script, stateDir) => {
  await writeFile(script, `
import { CoordinatorState } from ${JSON.stringify(moduleUrl('../source/backend/coordinator-state.ts'))};
try {
  const db = await CoordinatorState.open(${JSON.stringify(stateDir)});
  db.close();
  console.log('OPENED');
} catch (error) {
  console.log(String(error && error.message));
  process.exitCode = 2;
}
`);
  const result = spawn(process.execPath, [script], { encoding: 'utf8' });
  const [stdout, code] = await new Promise(resolve => {
    let out = '';
    result.stdout.on('data', chunk => { out += chunk; });
    result.once('close', exit => resolve([out, exit]));
  });
  return { output: stdout.trim(), code };
};

// @relation(RF-SWT-FLOOR-177, scope=range_start, role=Test)
test('a live owner in a separate process refuses a second coordinator claim on the same state directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-owner-process-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const db = await CoordinatorState.open(state);
  t.after(() => { try { db.close(); } catch { /* Already released below. */ } });

  // While this process holds the claim, a separate process must be refused.
  const refused = await claimChild(join(root, 'claim-child.mjs'), state);
  assert.equal(refused.code, 2, 'the competing process must fail, not open the state');
  assert.match(refused.output, /Another coordinator owns the state directory/);

  // After this process releases the claim, the same directory opens cleanly
  // in a fresh process.
  db.close();
  const reopened = await claimChild(join(root, 'claim-child.mjs'), state);
  assert.equal(reopened.code, 0, `a released claim must be reopenable: ${reopened.output}`);
  assert.equal(reopened.output, 'OPENED');
});
// @relation(RF-SWT-FLOOR-177, scope=range_end)