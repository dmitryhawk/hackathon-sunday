import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BarStore, findGaps } from '../../src/core/bar-store.ts';
import { ChartModel } from '../../src/core/chart-model.ts';
import { createBackfill, planBackfill } from '../../src/feed/backfill.ts';
import { createMockFeed } from '../../src/feed/mock.ts';
import { withChaos } from '../../src/feed/chaos.ts';
import type { Bar } from '../../src/core/types.ts';
import type { Feed } from '../../src/feed/types.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const bar = (i: number): Bar => ({ time: T0 + i * 60, open: 100, high: 101, low: 99, close: 100.5 });
const storeOf = (indexes: number[]): BarStore => { const s = new BarStore(); s.setAll(indexes.map(bar)); return s; };
const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i);

test('plan: no hole → a routine tail sync of the last 5 bars', () => {
  const plan = planBackfill(storeOf(range(0, 100)), 60, new Map());
  assert.deepEqual(plan, { from: T0 + 94 * 60, before: T0 + 100 * 60, limit: 50, hole: null });
  assert.equal(planBackfill(new BarStore(), 60, new Map()), null);
});

test('plan: a wide hole behind a fresh bar is requested from one bar before the hole — not from "5 bars back"', () => {
  // bars 0…99, then nothing for 40 minutes, then the bar the first tick after the reconnect created
  const store = storeOf([...range(0, 100), 140]);
  const plan = planBackfill(store, 60, new Map());
  assert.ok(plan && plan !== 'reload');
  assert.equal(plan.hole, T0 + 100 * 60);
  assert.equal(plan.from, T0 + 99 * 60);
  assert.equal(plan.before, T0 + 141 * 60);
  assert.ok(plan.limit >= 42, `limit ${plan.limit} covers the whole hole`);
  assert.ok(T0 + 135 * 60 > plan.from, 'the naive "last − 5 bars" start would have been inside the hole');
});

test('plan: several holes → the oldest one near the live edge; holes beyond the lookback are not this function\'s job', () => {
  const store = storeOf([...range(0, 50), ...range(55, 90), ...range(95, 100)]);
  const plan = planBackfill(store, 60, new Map());
  assert.ok(plan && plan !== 'reload');
  assert.equal(plan.hole, T0 + 50 * 60);
  assert.equal(plan.from, T0 + 49 * 60);
  const near = planBackfill(store, 60, new Map(), { lookbackBars: 20 });
  assert.ok(near && near !== 'reload');
  assert.equal(near.hole, T0 + 90 * 60, 'only the hole within the last 20 bars is considered');
});

test('plan: a hole the vendor cannot fill is tried twice, then left alone; too wide a range asks for a reload', () => {
  const store = storeOf([...range(0, 50), ...range(60, 100)]);
  const tries = new Map<number, number>();
  for (let attempt = 1; attempt <= 2; attempt++) {
    const plan = planBackfill(store, 60, tries);
    assert.ok(plan && plan !== 'reload');
    assert.equal(plan.hole, T0 + 50 * 60, `attempt ${attempt}`);
  }
  const third = planBackfill(store, 60, tries);
  assert.ok(third && third !== 'reload');
  assert.equal(third.hole, null, 'after two attempts it is treated as a real hole in the data');
  assert.equal(third.from, T0 + 94 * 60, 'and we are back to the routine tail sync');

  assert.equal(planBackfill(storeOf([...range(0, 10), 6000]), 60, new Map()), 'reload');
  assert.notEqual(planBackfill(storeOf([...range(0, 10), 6000]), 60, new Map(), { maxBars: 10_000 }), 'reload');
  // a weekend-sized gap is not a hole when the caller says so
  const weekend = planBackfill(storeOf([...range(0, 10), 3000]), 60, new Map(), { sessionGapSeconds: 3600 });
  assert.ok(weekend && weekend !== 'reload');
  assert.equal(weekend.hole, null);
});

/** A chart model fed by a chaos-wrapped mock on a manual clock: the same wiring as the demo, without a browser. */
function session() {
  const clock = { ms: (T0 + 6 * 3600) * 1000 };
  const mock = createMockFeed({ seed: 9, now: () => clock.ms, autoStart: false });
  const feed = withChaos(mock, { seed: 2 });
  const model = new ChartModel({ timeframe: '1m' });
  model.setSize(1000, 400, 1);
  const backfill = createBackfill(feed, { store: model.store, merge: (bars, source) => model.mergeBars(bars, source) });
  const run = (seconds: number) => { for (let i = 0; i < seconds; i++) { clock.ms += 1000; mock.pump(); } };
  const holes = () => findGaps(model.store, 60);
  return { clock, mock, feed, model, backfill, run, holes };
}

test('long outage: the hole is closed completely by one backfill, with bars marked as backfill', async () => {
  const s = session();
  s.model.setData(await s.feed.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 300 }));
  s.feed.subscribe('BTC/USD', { onTick: (t) => s.model.applyTick(t) });
  s.run(180);
  assert.equal(s.holes().length, 0);

  s.feed.disconnect();
  s.run(40 * 60); // 40 minutes without a connection (a laptop lid, a tunnel, a train)
  s.feed.reconnect();
  s.run(5); // the first ticks after the reconnect open a fresh bar on the right
  const before = s.holes();
  assert.equal(before.length, 1);
  assert.ok(before[0].missing >= 38, `hole of ${before[0].missing} bars`);

  const result = await s.backfill.run('BTC/USD', '1m');
  assert.equal(result.kind, 'merged');
  assert.ok(result.kind === 'merged' && result.requested.hole === before[0].from);
  assert.ok(result.kind === 'merged' && result.received >= before[0].missing && result.changed >= before[0].missing);
  assert.ok(result.kind === 'merged' && result.holesLeft === 0);
  assert.deepEqual(s.holes(), []);
  const filled = s.model.store.indexOf(before[0].from);
  assert.equal(s.model.store.source(filled), 'backfill');
  // and the bars are the real ones: identical to what an uninterrupted history returns
  const truth = await s.mock.history({ symbol: 'BTC/USD', timeframe: '1m', from: before[0].from, before: before[0].to + 60 });
  for (const b of truth) assert.deepEqual(s.model.store.bar(s.model.store.indexOf(b.time)), b);
});

test('long outage: the old rule ("re-fetch the last 5 bars") provably leaves the hole open', async () => {
  const s = session();
  s.model.setData(await s.feed.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 300 }));
  s.feed.subscribe('BTC/USD', { onTick: (t) => s.model.applyTick(t) });
  s.run(60);
  s.feed.disconnect();
  s.run(40 * 60);
  s.feed.reconnect();
  s.run(5);
  const last = s.model.store.lastTime!;
  s.model.mergeBars(await s.feed.history({ symbol: 'BTC/USD', timeframe: '1m', from: last - 5 * 60, limit: 500 }), 'backfill');
  assert.equal(s.holes().length, 1, 'this is the bug the helper exists for');
  assert.ok(s.holes()[0].missing >= 30);
});

test('a hole the vendor does not have stays open and flagged; requests stop after two tries; reset() starts over', async () => {
  const s = session();
  const requests: { from?: number; before?: number }[] = [];
  const holeFrom = T0 + 6 * 3600 - 100 * 60, holeTo = holeFrom + 10 * 60;
  const lossy: Feed = { // a vendor that simply has no bars for ten minutes
    history: async (req) => { requests.push({ from: req.from, before: req.before }); return (await s.mock.history(req)).filter((b) => b.time < holeFrom || b.time >= holeTo); },
    subscribe: (symbol, handlers) => s.mock.subscribe(symbol, handlers),
    destroy() {},
  };
  s.model.setData(await lossy.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 300 }));
  const backfill = createBackfill(lossy, { store: s.model.store, merge: (bars, source) => s.model.mergeBars(bars, source) });
  requests.length = 0;
  for (let i = 0; i < 4; i++) {
    const result = await backfill.run('BTC/USD', '1m');
    assert.ok(result.kind === 'merged' && result.holesLeft === 1);
  }
  assert.deepEqual(requests.map((r) => r.from === holeFrom - 60), [true, true, false, false], 'two attempts at the hole, then routine tail syncs');
  assert.equal(findGaps(s.model.store, 60).length, 1, 'the hole is still there, so the chart keeps flagging it');
  backfill.reset();
  await backfill.run('BTC/USD', '1m');
  assert.equal(requests.at(-1)!.from, holeFrom - 60);
});

test('away for longer than one request can cover → "reload"; an empty store → "empty"; a failing feed rejects and changes nothing', async () => {
  const s = session();
  assert.deepEqual(await s.backfill.run('BTC/USD', '1m'), { kind: 'empty' });
  s.model.setData(await s.feed.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 300 }));
  s.feed.subscribe('BTC/USD', { onTick: (t) => s.model.applyTick(t) });
  s.feed.disconnect();
  await assert.rejects(s.backfill.run('BTC/USD', '1m'), /disconnected/);
  const version = s.model.store.version;
  s.run(4 * 24 * 3600); // four days asleep
  assert.equal(s.model.store.version, version);
  s.feed.reconnect();
  s.run(3);
  assert.deepEqual(await s.backfill.run('BTC/USD', '1m'), { kind: 'reload' });
});

test('reset() during a request: bars of the previous series are not merged into the new one', async () => {
  const s = session();
  s.model.setData(await s.feed.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 100 }));
  const pending = s.backfill.run('BTC/USD', '1m');
  s.backfill.reset(); // the user switched symbol while the request was in flight
  s.model.setData(await s.feed.history({ symbol: 'ETH/USD', timeframe: '1m', limit: 100 }));
  const version = s.model.store.version;
  const result = await pending;
  assert.ok(result.kind === 'merged' && result.changed === 0);
  assert.equal(s.model.store.version, version);
});

test('plan: `until` extends the request to "now" even though the store shows no hole yet', () => {
  const store = storeOf(range(0, 100)); // last bar 99; the connection was down for 40 minutes; no tick yet
  const plain = planBackfill(store, 60, new Map());
  assert.ok(plain && plain !== 'reload');
  assert.equal(plain.before, T0 + 100 * 60, 'without `until` the request ends at what we already have');
  const plan = planBackfill(store, 60, new Map(), { until: T0 + 140 * 60 + 12 });
  assert.ok(plan && plan !== 'reload');
  assert.equal(plan.from, T0 + 94 * 60);
  assert.equal(plan.before, T0 + 141 * 60, 'includes the bar in progress at `until`');
  assert.ok(plan.limit >= 47);
  assert.equal(planBackfill(store, 60, new Map(), { until: T0 + 20_000 * 60 }), 'reload', 'away for two weeks');
  const stale = planBackfill(store, 60, new Map(), { until: T0 }); // a clock behind the data changes nothing
  assert.ok(stale && stale !== 'reload');
  assert.equal(stale.before, T0 + 100 * 60);
});

test('reconnect race: backfill that runs BEFORE the first tick still closes the outage when given `until`', async () => {
  const s = session();
  s.model.setData(await s.feed.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 300 }));
  s.feed.subscribe('BTC/USD', { onTick: (t) => s.model.applyTick(t) });
  s.run(90);
  s.feed.disconnect();
  s.run(25 * 60);
  s.feed.reconnect(); // ← status is 'live', but not a single tick has been delivered yet
  assert.equal(s.holes().length, 0, 'the store cannot know about the outage at this instant');

  // what a consumer gets without `until`: a tail sync that sees nothing wrong…
  const naive = await s.backfill.run('BTC/USD', '1m');
  assert.ok(naive.kind === 'merged' && naive.requested.hole === null);
  const sizeAfterNaive = s.model.store.size;

  // …and with it: the whole outage is fetched at once
  const result = await s.backfill.run('BTC/USD', '1m', { until: s.clock.ms / 1000 });
  assert.ok(result.kind === 'merged' && result.changed >= 24, JSON.stringify(result));
  assert.ok(s.model.store.size >= sizeAfterNaive + 24);
  s.run(5); // now the ticks arrive: they land on the bar that is already there
  assert.deepEqual(s.holes(), [], 'no hole ever becomes visible');
});
