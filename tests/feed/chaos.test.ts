import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockFeed } from '../../src/feed/mock.ts';
import { withChaos } from '../../src/feed/chaos.ts';
import type { ChaosOptions } from '../../src/feed/chaos.ts';
import type { Tick } from '../../src/core/types.ts';
import type { FeedStatus } from '../../src/feed/types.ts';

const T0 = 1_800_000_000;

/** Run `count` one-second ticks through a chaos-wrapped mock and return what the consumer saw. */
function run(options: Partial<ChaosOptions>, count = 600) {
  const clock = { ms: T0 * 1000 };
  const mock = createMockFeed({ seed: 11, now: () => clock.ms, autoStart: false });
  const clean: Tick[] = [];
  mock.subscribe('BTC/USD', { onTick: (t) => clean.push(t) });
  const chaos = withChaos(mock, options);
  const seen: Tick[] = [];
  const statuses: FeedStatus[] = [];
  const stop = chaos.subscribe('BTC/USD', { onTick: (t) => seen.push(t), onStatus: (s) => statuses.push(s) });
  const step = (n = 1) => { for (let i = 0; i < n; i++) { clock.ms += 1000; mock.pump(); } };
  step(count);
  return { mock, chaos, clean, seen, statuses, stop, step, clock };
}
const times = (ticks: Tick[]) => ticks.map((t) => t.time);

test('no chaos → the stream passes through untouched', () => {
  const r = run({});
  assert.deepEqual(r.seen, r.clean);
  assert.deepEqual(r.chaos.stats(), { delivered: 600, duplicated: 0, reordered: 0, dropped: 0, late: 0, missedWhileDisconnected: 0, historyBarsRemoved: 0 });
  assert.equal(r.statuses[0].state, 'live');
  r.chaos.destroy();
});

test('same chaos seed → same damaged stream; different seed → different damage', () => {
  const o = { duplicateRate: 0.1, reorderRate: 0.1, dropRate: 0.1, lateRate: 0.05 };
  const a = run({ ...o, seed: 5 }), b = run({ ...o, seed: 5 }), c = run({ ...o, seed: 6 });
  assert.deepEqual(a.seen, b.seen);
  assert.deepEqual(a.chaos.stats(), b.chaos.stats());
  assert.notDeepEqual(times(a.seen), times(c.seen));
});

test('duplicates: the same tick arrives twice in a row, nothing is lost', () => {
  const r = run({ duplicateRate: 0.2 });
  const dup = r.seen.filter((t, i) => i > 0 && t.time === r.seen[i - 1].time && t.price === r.seen[i - 1].price).length;
  assert.ok(dup > 60 && dup < 200, `duplicates: ${dup}`);
  assert.equal(r.chaos.stats().duplicated, dup);
  assert.equal(r.seen.length, 600 + dup);
  assert.deepEqual([...new Set(times(r.seen))], times(r.clean));
});

test('reorder: ticks arrive out of order by a few positions, none lost', () => {
  const r = run({ reorderRate: 0.15, reorderDepth: 3 });
  const inversions = r.seen.filter((t, i) => i > 0 && t.time < r.seen[i - 1].time);
  const stats = r.chaos.stats();
  assert.ok(stats.reordered > 40, `reordered: ${stats.reordered}`);
  assert.ok(inversions.length > 20);
  assert.ok(inversions.every((t, _i) => { const at = r.seen.indexOf(t); return r.seen[at - 1].time - t.time <= 3 + 3; }));
  // Everything that was held back and already released is still the genuine tick.
  const cleanByTime = new Map(r.clean.map((t) => [t.time, t.price]));
  assert.ok(r.seen.every((t) => cleanByTime.get(t.time) === t.price));
  assert.ok(r.seen.length >= 600 - 3 * 3 && r.seen.length <= 600);
});

test('drop: ticks disappear for good', () => {
  const r = run({ dropRate: 0.25 });
  const stats = r.chaos.stats();
  assert.ok(stats.dropped > 100 && stats.dropped < 200, `dropped: ${stats.dropped}`);
  assert.equal(r.seen.length, 600 - stats.dropped);
  assert.ok(r.seen.every((t, i) => i === 0 || t.time > r.seen[i - 1].time));
});

test('late ticks: a tick of an already closed bar arrives lateTickSeconds later', () => {
  const r = run({ lateRate: 0.05, lateTickSeconds: 90 });
  const late = r.seen.filter((t, i) => i > 0 && r.seen[i - 1].time - t.time >= 90);
  assert.ok(late.length >= 10, `late: ${late.length}`);
  for (const t of late) {
    const prev = r.seen[r.seen.indexOf(t) - 1];
    assert.ok(Math.floor(prev.time / 60) > Math.floor(t.time / 60), 'late tick belongs to an earlier 1m bar');
    assert.ok(prev.time - t.time < 95);
  }
});

test('gapBars cuts a hole out of history but keeps both ends', async () => {
  const r = run({ gapBars: 5 }, 10);
  const full = await r.mock.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 100 });
  const holed = await r.chaos.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 100 });
  assert.equal(holed.length, 95);
  assert.deepEqual(holed[0], full[0]);
  assert.deepEqual(holed.at(-1), full.at(-1));
  const jumps = holed.filter((b, i) => i > 0 && b.time - holed[i - 1].time !== 60);
  assert.equal(jumps.length, 1);
  assert.equal(jumps[0].time - holed[holed.indexOf(jumps[0]) - 1].time, 6 * 60);
  assert.equal(r.chaos.stats().historyBarsRemoved, 5);
  r.chaos.set({ gapBars: 0 });
  assert.deepEqual(await r.chaos.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 100 }), full);
  assert.equal((await r.chaos.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 3 })).length, 3);
});

test('disconnect / reconnect: statuses, lost ticks, failing history, backfill closes the hole', async () => {
  const r = run({}, 30);
  r.chaos.disconnect();
  r.chaos.disconnect(); // idempotent
  assert.equal(r.chaos.connected, false);
  assert.deepEqual(r.statuses.map((s) => s.state), ['live', 'reconnecting']);
  assert.match(r.statuses[1].detail!, /disconnect/);
  await assert.rejects(r.chaos.history({ symbol: 'BTC/USD', timeframe: '1m' }), /disconnected/);
  r.step(200);
  assert.equal(r.seen.length, 30);
  assert.equal(r.chaos.stats().missedWhileDisconnected, 200);
  r.chaos.reconnect();
  r.chaos.reconnect();
  assert.deepEqual(r.statuses.map((s) => s.state), ['live', 'reconnecting', 'live']);
  r.step(5);
  assert.deepEqual(times(r.seen).slice(-5), [T0 + 231, T0 + 232, T0 + 233, T0 + 234, T0 + 235]);
  const backfill = await r.chaos.history({ symbol: 'BTC/USD', timeframe: '1m', from: Math.floor(r.seen[29].time / 60) * 60 });
  assert.deepEqual(backfill.map((b) => b.time), [T0, T0 + 60, T0 + 120, T0 + 180]);
});

test('options change on the fly', () => {
  const r = run({}, 100);
  assert.equal(r.seen.length, 100);
  r.chaos.set({ dropRate: 1 });
  r.step(50);
  assert.equal(r.seen.length, 100);
  r.chaos.set({ dropRate: 0, duplicateRate: 1 });
  r.step(10);
  assert.equal(r.seen.length, 120);
  assert.equal(r.chaos.options().duplicateRate, 1);
});

test('unsubscribe and destroy: handlers are never called again, the inner feed is destroyed', () => {
  const r = run({ reorderRate: 0.3, lateRate: 0.2 }, 50);
  const seenBefore = r.seen.length;
  r.stop();
  r.stop();
  r.step(50);
  assert.equal(r.seen.length, seenBefore);

  const later: Tick[] = [];
  const statuses: FeedStatus[] = [];
  r.chaos.subscribe('BTC/USD', { onTick: (t) => later.push(t), onStatus: (s) => statuses.push(s) });
  r.step(20);
  const n = later.length, s = statuses.length;
  assert.ok(n > 0);
  r.chaos.destroy();
  r.chaos.destroy();
  r.step(100);
  r.chaos.disconnect();
  r.chaos.reconnect();
  assert.equal(later.length, n);
  assert.equal(statuses.length, s);
  assert.equal(r.mock.pump(), 0); // inner feed was destroyed too
  assert.equal(r.clean.length, 120); // 50 + 50 + 20 ticks before destroy, none after
});

test('liquidation events of the wrapped feed pass through and obey disconnect / destroy', async () => {
  const clock = { ms: T0 * 1000 };
  const mock = createMockFeed({ seed: 4, now: () => clock.ms, autoStart: false });
  const chaos = withChaos(mock, { dropRate: 1 }); // tick chaos must not touch liquidation events
  const live: number[] = [];
  const stop = chaos.onLiquidation('BTC/USD', (e) => live.push(e.time));
  const run = (seconds: number) => { for (let i = 0; i < seconds; i++) { clock.ms += 1000; mock.pump(); } };

  run(3 * 3600);
  const past = await chaos.liquidations('BTC/USD', T0);
  assert.equal(past.source, 'mock');
  assert.ok(live.length > 3);
  assert.deepEqual(live, past.events.map((e) => e.time), 'live events equal history, none dropped or duplicated');

  chaos.disconnect();
  await assert.rejects(chaos.liquidations('BTC/USD', T0), /disconnected/);
  const seen = live.length;
  run(3 * 3600);
  assert.equal(live.length, seen, 'events during a disconnect are lost, like ticks');
  chaos.reconnect();
  const missed = (await chaos.liquidations('BTC/USD', T0)).events.length - seen;
  assert.ok(missed > 0, 'the hole can be closed from history after reconnecting');
  run(3 * 3600);
  assert.ok(live.length > seen);

  const before = live.length;
  stop();
  stop();
  run(3 * 3600);
  assert.equal(live.length, before);
  chaos.onLiquidation('BTC/USD', (e) => live.push(e.time));
  chaos.destroy();
  run(3 * 3600);
  assert.equal(live.length, before, 'silent after destroy');
  assert.equal(typeof chaos.onLiquidation('BTC/USD', () => assert.fail('destroyed')), 'function');
});

test('a feed without liquidation events stays a plain Feed when wrapped', () => {
  const plain = { history: async () => [], subscribe: () => () => {}, destroy() {} };
  const chaos = withChaos(plain);
  assert.equal('liquidations' in chaos, false);
  assert.equal('onLiquidation' in chaos, false);
  chaos.destroy();
});
