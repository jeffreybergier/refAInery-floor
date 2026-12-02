// Shared fake-Pi worker fixture for the PiRpc transport tests
// (tests/pi-rpc.test.mjs). This file is intentionally NOT named *.test.mjs so
// `node --test tests/*.test.mjs` does not collect it, and it contains no test
// assertions: it only builds a disposable fake `pi` executable and opens a
// PiRpc session against it. Every assertion lives in the test file.
//
// The generated worker is a Node script behind a `#!/usr/bin/env node`
// shebang. PiRpc spawns it as `executable --mode rpc ...args`; the harness
// verifies the injected `--mode rpc` argv up front (the tests assert `argv`
// below) and then exposes helpers to the per-test body:
//
//   command()        -> resolves with the next complete JSON object PiRpc sent
//                      on stdin; rejects with Error('stdin end') when stdin
//                      closes and Error('stdin parse error') on a non-JSON line.
//   send(object)     -> writes one LF-terminated JSON record to stdout.
//   sendRaw(string)  -> writes raw bytes exactly as given (framing tests).
//   log(value)       -> writes to stderr (PiRpc must drain, never forward).
//   fail(message)    -> exits 1 immediately (simulates a worker blow-up).
//   seen             -> array recording the exact lines/frames written to
//                      stdout, so the parent can assert framing in detail.
//   workerErrors     -> array of harness-level errors caught by the worker.
//   received         -> number of complete JSON command frames received on stdin.
//   argv             -> the exact argv PiRpc passed after the interpreter and
//                       script path (starts with the injected '--mode', 'rpc').
//
// Everything lives under one temporary directory that is removed on teardown;
// spawning through a shebang keeps the adapter's pid === process-group id, so
// PiRpc's process-group escalation is always the thing that reaps the worker.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiRpc } from '../source/backend/pi-rpc.ts';

const harness = String.raw`
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
const workerErrors = [];
const seen = [];
process.on('uncaughtException', error => { workerErrors.push(String(error && error.stack || error)); process.exit(1); });
const write = process.stdout.write.bind(process.stdout);
const send = value => { const frame = JSON.stringify(value) + '\n'; seen.push(frame); write(frame); };
const sendRaw = text => { seen.push(text); write(text); };
const log = value => process.stderr.write(String(value) + '\n');
const fail = message => { log('fake-pi: ' + message); process.exit(1); };
process.stdin.on('end', () => { for (const wake of waiting.splice(0)) wake(); });
process.stdin.on('error', () => process.exit(0));
const argv = process.argv.slice(2);
if (argv[0] !== '--mode' || argv[1] !== 'rpc') fail('missing injected --mode rpc argv: ' + JSON.stringify(argv));
const lines = [];
const waiting = [];
let received = 0;                               // count of complete JSON command frames
const notify = () => { for (const wake of waiting.splice(0)) wake(); };
createInterface({ input: process.stdin }).on('line', line => {
  try { lines.push(JSON.parse(line)); received += 1; } catch { fail('stdin parse error'); }
  notify();
});
async function command() {
  for (;;) {
    if (lines.length) return lines.shift();
    if (process.stdin.readableEnded) throw new Error('stdin end');
    await new Promise(resolve => waiting.push(resolve));
  }
}
`;

/** Build a disposable fake `pi` executable that runs `body` after the harness. */
export async function createFakePi(t, body) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-fake-pi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'pi.mjs');
  await writeFile(executable, '#!/usr/bin/env node\n' + harness + body + '\n', { mode: 0o755 });
  return { dir, executable };
}

/** Open a PiRpc session on a fake `pi` worker and guarantee process cleanup. */
export async function openFakePi(t, body, { args = [], env = process.env } = {}) {
  const { executable } = await createFakePi(t, body);
  const rpc = new PiRpc(executable, args, process.cwd(), env);
  t.after(() => rpc.close(true));
  return rpc;
}

/** The ChildProcess a PiRpc session spawned (runtime view of a TS-private field). */
export function workerProcess(rpc) {
  return rpc.child;
}
