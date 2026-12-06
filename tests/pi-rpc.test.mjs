// PiRpc transport tests (source/backend/pi-rpc.ts) against a fake Pi worker.
// Covers spawn/ready argv, record framing, id-matched responses and caller
// deadlines, prompt settlement semantics, headless UI cancellation, and the
// abort/close escalation clauses. Seat release, control-server close and
// temporary-directory cleanup are host-conversation concerns (see the
// admission-and-settlement suite), not PiRpc's, and are deliberately not
// claimed here. All assertions live in this file; tests/fake-pi.mjs only
// builds the worker fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { PiRpc } from '../source/backend/pi-rpc.ts';
import { openFakePi, workerProcess } from './fake-pi.mjs';

// @relation(RF-SWT-FLOOR-048, scope=line, role=Test)
test('PiRpc spawns the worker in rpc mode and completes a JSON-RPC round trip', async t => {
  const rpc = await openFakePi(t, String.raw`
const first = await command();
send({ type: 'response', id: first.id, success: true, data: { sessionId: 's-1', saw: first, argv } });
`, { args: ['--session-id', 's-1'] });
  t.after(() => rpc.close());
  const data = await rpc.command('get_state', { detail: true });
  assert.equal(data.sessionId, 's-1');
  // The adapter spawns the worker with `--mode rpc` plus its own arguments.
  assert.deepEqual(data.argv, ['--mode', 'rpc', '--session-id', 's-1']);
  // The command frame is a single JSON object with a fresh request id.
  assert.deepEqual(data.saw, { type: 'get_state', id: '1', detail: true });
});

// @relation(RF-SWT-FLOOR-048, scope=line, role=Test)
test('PiRpc decodes UTF-8 across chunk boundaries and splits records only on LF', async t => {
  const rpc = await openFakePi(t, String.raw`
const a = await command();
const bytes = Buffer.from(JSON.stringify({ type: 'response', id: a.id, success: true, data: { ok: 'é中🚀' } }) + '\n', 'utf8');
const cut = bytes.indexOf(0xf0) + 2;            // mid-way through the emoji's 4-byte UTF-8 sequence
process.stdout.write(bytes.subarray(0, cut));   // partial multi-byte character, no LF
await delay(30);                                // let the parent flush the partial chunk
process.stdout.write(bytes.subarray(cut));      // remainder carries the only LF
const b = await command();
const u = String.fromCharCode(0x2028);
const frame = '{"type":"response","id":"' + b.id + '","success":true,"data":{"saw":"a' + u + 'b"}}\n';
if (frame.indexOf(u) < 0 || frame.indexOf('\n') !== frame.length - 1) fail('u2028 fixture drifted');
sendRaw(frame);                                 // U+2028 inside a JSON string must not split the record
`);
  const first = await rpc.command('ping');
  assert.deepEqual(first, { ok: 'é中🚀' });
  const second = await rpc.command('u2028');
  assert.deepEqual(second, { saw: 'a\u2028b' });
});

// @relation(RF-SWT-FLOOR-048, scope=line, role=Test)
test('PiRpc fails the connection on invalid JSON and rejects outstanding work', async t => {
  const rpc = await openFakePi(t, String.raw`
await command();
sendRaw('nope\n');
await delay(1000);
process.exit(0);
`);
  await assert.rejects(rpc.command('ping'), /Invalid Pi RPC output/);
  // Once failed, later work rejects immediately with the same failure.
  await assert.rejects(rpc.command('again'), /Invalid Pi RPC output/);
});

// @relation(RF-SWT-FLOOR-048, scope=line, role=Test)
test('PiRpc rejects an unframed object and fails any command outstanding behind it', async t => {
  const rpc = await openFakePi(t, String.raw`
await command();
sendRaw('{"hello":1}\n');
const late = await command();                   // queued behind the unframed record
send({ type: 'response', id: late.id, success: true, data: 'never' });
`);
  const outstanding = rpc.command('behind');
  await assert.rejects(outstanding, /Invalid Pi RPC output/);
  await assert.rejects(rpc.command('after'), /Invalid Pi RPC output/);
});

// @relation(RF-SWT-FLOOR-048, scope=line, role=Test)
test('PiRpc rejects a record exceeding the 64 Mi limit', { timeout: 60_000 }, async t => {
  const rpc = await openFakePi(t, String.raw`
await command();
sendRaw('x'.repeat(64 * 1024 * 1024 + 1) + '\n');
try { for (;;) { await command(); } } catch { process.exit(0); }   // stay alive until teardown
`);
  // The limit is detected either while accumulating (record too large) or on
  // the completed oversized line (invalid output); both fail the connection.
  await assert.rejects(rpc.command('boom'), /Pi RPC record too large|Invalid Pi RPC output/);
  await assert.rejects(rpc.command('after'), /Pi RPC record too large|Invalid Pi RPC output/);
});

// @relation(RF-SWT-FLOOR-048, scope=line, role=Test)
test('PiRpc drains child stderr without forwarding its contents', async t => {
  const rpc = await openFakePi(t, String.raw`
log('SECRET-LADEN-DIAGNOSTIC');
log('x'.repeat(1024 * 1024));                   // 1 MiB must drain without stalling the worker
for (;;) {
  const cmd = await command();
  send({ type: 'response', id: cmd.id, success: true, data: 'healthy' });
}
`);
  // The adapter is the worker's only stdout consumer and resume()s its stderr,
  // so neither stream's bytes can surface in the test process; a leak of the
  // 1 MiB diagnostic as an unframed stdout record would fail the connection.
  const data = await rpc.command('after-stderr');
  assert.equal(data, 'healthy');
  const second = await rpc.command('still-healthy');
  assert.equal(second, 'healthy');
});


// @relation(RF-SWT-FLOOR-049, scope=line, role=Test)
test('PiRpc sends LF-terminated commands with distinct ascending ids', async t => {
  const rpc = await openFakePi(t, String.raw`
const one = await command();
send({ type: 'response', id: one.id, success: true, data: 'A' });
const two = await command();
send({ type: 'response', id: two.id, success: true, data: 'B' });
const three = await command();
send({ type: 'response', id: three.id, success: true, data: { frames: received, ids: [one.id, two.id, three.id] } });
await command();                                // 'drain' — hold the worker open until close
`);
  assert.equal(await rpc.command('one'), 'A');
  assert.equal(await rpc.command('two'), 'B');
  const frames = await rpc.command('three');
  assert.deepEqual(frames.ids, ['1', '2', '3']); // distinct, ascending request ids
  assert.equal(frames.frames, 3);               // each stdin line was exactly one complete JSON frame
  rpc.command('drain').catch(() => {});        // keep the worker alive to teardown; rejection at teardown is expected
});

// @relation(RF-SWT-FLOOR-049, scope=line, role=Test)
test('PiRpc settles only the pending command whose id matches the response', async t => {
  const rpc = await openFakePi(t, String.raw`
const a = await command();
send({ type: 'response', id: 'never-requested', success: true, data: 'stray' });  // unknown id: ignore, stay healthy
await delay(150);                               // force the parent to settle 'b' before 'a'
send({ type: 'response', id: a.id, success: true, data: 'A' });
const b = await command();
send({ type: 'response', id: b.id, success: false, command: 'b' });
`);
  const first = rpc.command('a');
  const second = rpc.command('b');
  assert.equal(await first, 'A');                // 'a' resolved by its own id, after the stray was ignored
  await assert.rejects(second, /Pi rejected b/); // 'b' rejected by its own id
});

// @relation(RF-SWT-FLOOR-049, scope=line, role=Test)
test('PiRpc bounds command waits with a caller-overridable deadline and clears the pending entry', { timeout: 30_000 }, async t => {
  const rpc = await openFakePi(t, String.raw`
let answered = 0;
for (;;) {
  const cmd = await command();
  if (cmd.type === 'slow') { await delay(150); answered += 1; send({ type: 'response', id: cmd.id, success: true, data: 'slow-done' }); }
  else if (cmd.type === 'c') send({ type: 'response', id: cmd.id, success: true, data: 'C' + answered });
  // 'neveranswered' is deliberately ignored.
}
`);
  const quickStart = performance.now();
  assert.equal(await rpc.command('slow', {}, 500), 'slow-done');    // caller override above the real latency
  assert.ok(performance.now() - quickStart < 400);                  // ...did not bound the call

  const started = performance.now();
  await assert.rejects(rpc.command('neveranswered', {}, 60), /Pi RPC timed out: neveranswered/);
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 50 && elapsed < 3_000, `override deadline fired at ${elapsed}ms`);

  // The timed-out entry was removed and the connection stayed reusable.
  assert.equal(await rpc.command('c'), 'C1');

  // A caller may also raise the window well above the fast override (the
  // module-private 20 s default constant itself is not observable from tests
  // and is not asserted); the same bounded deadline path fires later.
  const raisedStart = performance.now();
  await assert.rejects(rpc.command('neveranswered', {}, 2_000), /Pi RPC timed out/);
  const raisedElapsed = performance.now() - raisedStart;
  assert.ok(raisedElapsed >= 1_900 && raisedElapsed < 6_000, `raised deadline fired at ${raisedElapsed}ms`);
});

// @relation(RF-SWT-FLOOR-050, scope=line, role=Test)
test('PiRpc rejects a prompt whose acknowledgment disposition is not started', async t => {
  const rpc = await openFakePi(t, String.raw`
const cmd = await command();
send({ type: 'response', id: cmd.id, success: true, data: { disposition: 'queued' } });
`);
  await assert.rejects(rpc.prompt('hello'), /Pi did not start the prompt/);
});

// @relation(RF-SWT-FLOOR-050, scope=line, role=Test)
test('PiRpc waits for agent_settled after a started prompt and propagates the aborted flag', async t => {
  const rpc = await openFakePi(t, String.raw`
const one = await command();
send({ type: 'response', id: one.id, success: true, data: { disposition: 'started' } });
await delay(50);                                 // settle only after the parent is listening
send({ type: 'agent_settled', aborted: true });
const two = await command();
send({ type: 'response', id: two.id, success: true, data: { disposition: 'started' } });
send({ type: 'agent_settled' });                 // no aborted flag => false
`);
  assert.deepEqual(await rpc.prompt('one'), { aborted: true });
  assert.deepEqual(await rpc.prompt('two'), { aborted: false });
});

// @relation(RF-SWT-FLOOR-050, scope=line, role=Test)
test('PiRpc rejects overlapping prompts on one worker and releases the slot afterwards', async t => {
  const rpc = await openFakePi(t, String.raw`
const one = await command();
send({ type: 'response', id: one.id, success: true, data: { disposition: 'started' } });
try {
  for (;;) { await command(); }                 // hold 'one' unsettled until stdin closes
} catch {
  sendRaw('');                                  // no-op; keeps the harness happy
  process.exit(0);
}
`);
  const first = rpc.prompt('one');
  await delay(100);                             // let the started ack land before overlapping
  await assert.rejects(rpc.prompt('two'), /Concurrent prompts on one Pi worker/);
  await rpc.close();                            // worker exits -> the held prompt is rejected
  await assert.rejects(first, /Host Pi exited/);
  // The prompt slot was released, so a fresh worker accepts a prompt again.
  const next = await openFakePi(t, String.raw`
const cmd = await command();
send({ type: 'response', id: cmd.id, success: true, data: { disposition: 'started' } });
send({ type: 'agent_settled', aborted: false });
`);
  assert.deepEqual(await next.prompt('fresh'), { aborted: false });
});

// @relation(RF-SWT-FLOOR-050, scope=line, role=Test)
test('PiRpc rejects a pending prompt on process failure instead of reporting settlement', async t => {
  const rpc = await openFakePi(t, String.raw`
const cmd = await command();
send({ type: 'response', id: cmd.id, success: true, data: { disposition: 'started' } });
process.exit(3);                                // worker dies mid-prompt, never settles
`);
  await assert.rejects(rpc.prompt('hello'), /Host Pi exited/);
});

// @relation(RF-SWT-FLOOR-051, scope=line, role=Test)
test('PiRpc cancels select, confirm, input and editor UI requests with the same request id', async t => {
  const rpc = await openFakePi(t, String.raw`
const methods = ['select', 'confirm', 'input', 'editor'];
const buffered = [];                            // frames that arrive before their kind is awaited
async function nextOfType(type) {
  for (;;) {
    const at = buffered.findIndex(frame => frame.type === type);
    if (at !== -1) return buffered.splice(at, 1)[0];
    const frame = await command();
    if (frame.type === type) return frame;
    buffered.push(frame);
  }
}
const replies = [];
for (const method of methods) {
  send({ type: 'extension_ui_request', id: 'ui-' + method, method });
  replies.push(await nextOfType('extension_ui_response'));
}
const ask = await nextOfType('ask');
send({ type: 'response', id: ask.id, success: true, data: { methods, replies } });
`);
  const data = await rpc.command('ask');
  assert.deepEqual(data.methods, ['select', 'confirm', 'input', 'editor']);
  assert.deepEqual(data.replies, [
    { type: 'extension_ui_response', id: 'ui-select', cancelled: true },
    { type: 'extension_ui_response', id: 'ui-confirm', cancelled: true },
    { type: 'extension_ui_response', id: 'ui-input', cancelled: true },
    { type: 'extension_ui_response', id: 'ui-editor', cancelled: true },
  ]);
});

// @relation(RF-SWT-FLOOR-052, scope=line, role=Test)
test('PiRpc abort clears the worker queue then aborts active work', async t => {
  const rpc = await openFakePi(t, String.raw`
const order = [];
for (;;) {
  const cmd = await command();
  order.push(cmd.type);
  if (cmd.type === 'report') { send({ type: 'response', id: cmd.id, success: true, data: [...order] }); break; }
  send({ type: 'response', id: cmd.id, success: true, data: 'ack' });
}
`);
  await rpc.abort();
  assert.deepEqual(await rpc.command('report'), ['clear_queue', 'abort', 'report']);
});

// @relation(RF-SWT-FLOOR-052, scope=line, role=Test)
test('PiRpc force-closes when a cancellation command fails', { timeout: 20_000 }, async t => {
  const rpc = await openFakePi(t, String.raw`
process.on('SIGTERM', () => process.exit(0));   // cooperative once the group signal arrives
const cmd = await command();                    // receives clear_queue and never answers it
await command();                                // hang until the process group is signalled
`);
  const started = performance.now();
  await rpc.abort();                            // clear_queue hits its 1 s deadline -> close(true)
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 950 && elapsed < 1_900, `force close took ${elapsed}ms`);
});

// @relation(RF-SWT-FLOOR-052, RF-SWT-FLOOR-123, scope=line, role=Test)
test('PiRpc kills a worker that acknowledges abort without settling its prompt', { timeout: 15_000 }, async t => {
  const rpc = await openFakePi(t, String.raw`
process.on('SIGTERM', () => {});
for (let i = 0; i < 4; i++) {
  const cmd = await command();
  send({ type: 'response', id: cmd.id, success: true, data: { disposition: 'started' } });
}
process.stdin.resume();
setInterval(() => {}, 1000);
`);
  const prompt = rpc.prompt('Stay stuck');
  const rejected = assert.rejects(prompt, /Host Pi exited|pipe closed/);
  await rpc.command('ready');
  await rpc.abort();
  await rejected;
  assert.equal(workerProcess(rpc).signalCode, 'SIGKILL');
});

// @relation(RF-SWT-FLOOR-052, scope=line, role=Test)
test('PiRpc close ends stdin and lets a cooperative worker exit without signals', { timeout: 20_000 }, async t => {
  const rpc = await openFakePi(t, String.raw`
const cmd = await command();
send({ type: 'response', id: cmd.id, success: true, data: 'ready' });
try { for (;;) { await command(); } } catch { process.exit(0); }   // stdin end => cooperative exit
`);
  assert.equal(await rpc.command('ready'), 'ready');
  const started = performance.now();
  await rpc.close();
  const elapsed = performance.now() - started;
  // Resolution well before the adapter's 2 s SIGTERM escalation timer proves
  // the cooperative stdin-end path is what ended the worker.
  assert.ok(elapsed < 1_900, `close took ${elapsed}ms; expected the cooperative exit, not escalation`);
});

// @relation(RF-SWT-FLOOR-052, scope=line, role=Test)
test('PiRpc escalates close to process-group SIGKILL when the worker ignores stdin end and SIGTERM', { timeout: 20_000 }, async t => {
  const rpc = await openFakePi(t, String.raw`
process.on('SIGTERM', () => {});                 // stubborn: survives stdin end and SIGTERM
process.stdin.resume();
setInterval(() => {}, 1000);
`);
  const child = workerProcess(rpc);
  const started = performance.now();
  await rpc.close();
  const elapsed = performance.now() - started;
  // The adapter spawned the worker detached, so the process-group SIGKILL at
  // its 5 s escalation timer is what ends a worker that ignores stdin end and
  // SIGTERM; close() only resolves once the worker is gone.
  assert.equal(child.signalCode, 'SIGKILL');
  assert.ok(elapsed >= 4_800 && elapsed < 12_000, `escalation took ${elapsed}ms`);
});
