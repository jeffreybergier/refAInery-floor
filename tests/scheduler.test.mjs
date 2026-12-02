import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderScheduler } from '../source/backend/scheduler.ts';

function fixture() {
  const events = [];
  const scheduler = new ProviderScheduler({ limited: 1, unlimited: 0 }, event => events.push(event));
  const slot = (requestId, priority = 'user-initiated', provider = 'limited', agentId = 'agent-001') =>
    scheduler.session({ requestId, agentId, provider, priority, model: 'fixture' });
  return { scheduler, slot, events };
}

// @relation(RF-SWT-FLOOR-022, scope=line, role=Test)
test('capacity is per provider and a whole prompted phase is never preempted', async () => {
  const { scheduler, slot, events } = fixture();
  const active = slot('active', 'background'), interactive = slot('interactive', 'user-interactive');
  await active.acquire();
  const waiting = interactive.acquire();
  assert.equal(active.held, true); assert.equal(interactive.held, false);
  const others = [slot('any', 'background', 'unlimited'), slot('another', 'background', 'unlimited')];
  await Promise.all(others.map(s => s.acquire()));
  assert.deepEqual(scheduler.snapshot().map(p => [p.occupiedSlots, p.waiting]), [[1, 1], [2, 0]]);
  active.release(); await waiting;
  assert.equal(interactive.held, true);
  assert.deepEqual(events.filter(e => e.requestId === 'interactive').map(e => e.phase), ['ready', 'executing']);
  for (const s of [active, interactive, ...others]) s.close();
});

// @relation(RF-SWT-FLOOR-003, scope=line, role=Test)
test('admission uses priority then FIFO, including a resumed parent', async () => {
  const { slot } = fixture();
  const parent = slot('parent', 'user-interactive'), child = slot('parent', 'user-interactive', 'limited', 'agent-002');
  const background = slot('background', 'background'), first = slot('first', 'user-interactive');
  await parent.acquire(); // Initial admission carries into the first prompt.
  await parent.acquire();
  const bg = background.acquire(), c = child.acquire(), f = first.acquire();
  parent.release(); await c;
  const returned = parent.acquire();
  child.close(); await f;
  first.close(); await returned;
  parent.close(); await bg;
  background.close();
});

test('cancelled waiters leave capacity untouched and stopping keeps active leases until release', async () => {
  const { scheduler, slot } = fixture();
  const active = slot('active'), next = slot('next'), later = slot('later');
  await active.acquire();
  const abort = new AbortController(), cancelled = next.acquire(abort.signal);
  abort.abort(); await assert.rejects(cancelled, /cancelled/);
  const pending = later.acquire(); scheduler.stop();
  await assert.rejects(pending, /cancelled/);
  assert.equal(active.held, true);
  await assert.rejects(next.acquire(), /cancelled/);
  active.close(); next.close(); later.close();
});
