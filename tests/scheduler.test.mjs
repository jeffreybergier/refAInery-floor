import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderScheduler } from '../source/backend/scheduler.ts';

const flush = async () => { for (let n = 0; n < 8; n++) await Promise.resolve(); };
const identity = (requestId, priority = 'user-initiated', provider = 'p', model = 'same') =>
  ({ requestId, agentId: 'agent-001', provider, model, priority });
function fixture(capacities = { p: 1 }, settings = {}) {
  let now = 0, serial = 0;
  const timers = new Map(), events = [];
  const clock = { now: () => now,
    setTimeout(fn, ms) { const id = ++serial; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout(id) { timers.delete(id); } };
  const scheduler = new ProviderScheduler(capacities,
    { toolWaitYieldMs: 10, userInteractiveAllowsYielding: true, ...settings }, e => events.push(e), clock);
  return { scheduler, events, timers,
    async tick(ms) { now += ms; for (const [id, t] of timers) if (t.at <= now) { timers.delete(id); t.fn(); } await flush(); },
    slot: (...args) => scheduler.session(identity(...args)) };
}

test('capacity is shared across models, independent across providers, zero is unlimited', async () => {
  const f = fixture({ p: 1, two: 2, unlimited: 0 });
  const a = f.slot('a'), b = f.slot('b', 'user-initiated', 'p', 'different');
  await a.beforeModel();
  let bStarted = false;
  const bRun = b.beforeModel().then(() => { bStarted = true; });
  const others = [f.slot('c', 'background', 'two'), f.slot('d', 'background', 'two'),
    ...Array.from({ length: 25 }, (_, i) => f.slot(`u${i}`, 'background', 'unlimited'))];
  await Promise.all(others.map(s => s.beforeModel()));
  assert.equal(bStarted, false);
  assert.deepEqual(f.scheduler.snapshot().map(p => p.modelCalls), [1, 2, 25]);
  a.afterModel(); a.close(); await bRun;
  assert.equal(bStarted, true);
  b.afterModel(); b.close(); others.forEach(s => { s.afterModel(); s.close(); });
  assert(f.scheduler.snapshot().every(p => p.occupiedSlots === 0));
});

test('interactive preemption waits for streaming completion, not for the emitted tools', async () => {
  const f = fixture();
  const bg = f.slot('bg', 'background'), interactive = f.slot('i', 'user-interactive');
  await bg.beforeModel();
  let started = false;
  const next = interactive.beforeModel().then(() => { started = true; });
  await flush(); assert.equal(started, false);
  bg.afterModel(); await next;
  let toolStarted = false;
  const tool = bg.beforeTool().then(() => { toolStarted = true; });
  await flush(); assert.equal(toolStarted, false);
  interactive.afterModel(); interactive.close(); await tool;
  assert(toolStarted); bg.afterTool(); bg.close();
});

test('FIFO admission and round robin; priorities remain strict at model boundaries', async () => {
  const f = fixture();
  const a = f.slot('a'), b = f.slot('b'), bg = f.slot('bg', 'background');
  await a.beforeModel();
  const order = [];
  const pb = b.beforeModel().then(() => order.push('b'));
  const pbg = bg.beforeModel().then(() => order.push('bg'));
  a.afterModel(); const pa = a.beforeModel().then(() => order.push('a'));
  await pb; assert.deepEqual(order, ['b']);
  b.afterModel(); b.close(); await pa;
  assert.deepEqual(order, ['b', 'a']);
  a.afterModel(); a.close(); await pbg;
  bg.afterModel(); bg.close();
});

test('tools yield after elapsed threshold without losing session; ready interactive waits for borrowed round', async () => {
  const f = fixture(); const i = f.slot('i', 'user-interactive'), b = f.slot('b', 'background');
  await i.beforeModel(); i.afterModel(); await i.beforeTool();
  let borrowed = false;
  const pb = b.beforeModel().then(() => { borrowed = true; });
  await f.tick(9); assert.equal(borrowed, false);
  await f.tick(1); await pb; assert.equal(i.held, false);
  i.afterTool(); let resumed = false;
  const pi = i.beforeModel().then(() => { resumed = true; });
  await flush(); assert.equal(resumed, false);
  b.afterModel(); await pi;
  assert(resumed); i.afterModel(); i.close(); b.close();
  assert(f.events.some(e => e.reason === 'tool-wait-yield'));
  assert.equal(f.timers.size, 0);
});

test('disabled interactive yielding reserves only its capacity and permits another interactive', async () => {
  const f = fixture({ p: 2, other: 1 }, { userInteractiveAllowsYielding: false });
  const i = f.slot('i', 'user-interactive'), j = f.slot('j', 'user-interactive');
  const a = f.slot('a'), b = f.slot('b'), other = f.slot('o', 'background', 'other');
  await i.beforeModel(); i.afterModel(); await i.beforeTool();
  await a.beforeModel();
  let ran = false; const pb = b.beforeModel().then(() => { ran = true; });
  await f.tick(100); assert.equal(ran, false);
  await other.beforeModel();
  await j.beforeModel(); // same-priority interactive can borrow the reserved slot
  assert.equal(i.held, false);
  j.afterModel(); j.close(); await pb;
  i.afterTool(); i.close(); a.afterModel(); a.close(); b.afterModel(); b.close(); other.close();
});

test('new interactive request preempts a short tool wait without waiting for threshold', async () => {
  const f = fixture(); const a = f.slot('a'), i = f.slot('i', 'user-interactive');
  await a.beforeModel(); a.afterModel(); await a.beforeTool();
  await i.beforeModel(); assert.equal(a.held, false);
  a.afterTool(); a.close(); i.afterModel(); i.close();
});

test('elapsed wait with no contender can yield when work subsequently arrives', async () => {
  const f = fixture(); const a = f.slot('a'), b = f.slot('b');
  await a.beforeTool(); await f.tick(20); assert(a.held);
  await b.beforeModel(); assert.equal(a.held, false);
  a.afterTool(); a.close(); b.afterModel(); b.close();
});

test('delegation closes parent lease even for non-yielding interactive; same-provider child can run', async () => {
  const f = fixture({ p: 1 }, { userInteractiveAllowsYielding: false });
  const parent = f.slot('r', 'user-interactive');
  await parent.beforeModel(); parent.afterModel(); parent.release('delegation');
  const child = f.scheduler.session({ ...identity('r', 'user-interactive'), agentId: 'agent-002' });
  await child.beforeModel(); child.afterModel(); child.close();
  await parent.beforeModel(); parent.afterModel(); parent.close();
});

test('abort removes queued waiter; scheduler stop never frees an in-flight response early', async () => {
  const f = fixture(); const a = f.slot('a'), b = f.slot('b');
  await a.beforeModel(); const abort = new AbortController();
  const pb = b.beforeModel(abort.signal); abort.abort(); await assert.rejects(pb, /cancelled/);
  assert.equal(f.scheduler.snapshot()[0].waiting, 0);
  f.scheduler.stop(); assert.equal(f.scheduler.snapshot()[0].modelCalls, 1);
  await assert.rejects(b.beforeModel(), /cancelled/);
  a.afterModel(); a.close(); b.close();
  assert.equal(f.scheduler.snapshot()[0].occupiedSlots, 0);
});

test('configuration rejects fractional, negative, unsafe capacities and invalid wait policies', () => {
  for (const n of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => fixture({ p: n }), /capacity/);
  }
  assert.throws(() => fixture({ p: 1 }, { toolWaitYieldMs: -1 }), /settings/);
  assert.throws(() => fixture({ p: 1 }, { userInteractiveAllowsYielding: 'false' }), /settings/);
});
