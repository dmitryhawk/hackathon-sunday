import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockFeed } from '../../src/feed/mock.ts';
import type { Bar, Tick, Timeframe } from '../../src/core/types.ts';
import { TIMEFRAMES } from '../../src/core/types.ts';

const T0 = 1_800_000_000; // a whole minute: 1_800_000_000 % 60 === 0
const clockAt = (sec: number) => { const c = { ms: sec * 1000 }; return { c, now: () => c.ms }; };

function aggregate(ticks: Tick[], time: number): Bar {
  const prices = ticks.map((t) => t.price);
  return { time, open: prices[0], high: Math.max(...prices), low: Math.min(...prices), close: prices.at(-1)! };
}

test('same seed → identical stream; different seed or symbol → different stream', () => {
  const run = (seed: number, symbol = 'BTC/USD') => {
    const { c, now } = clockAt(T0);
    const feed = createMockFeed({ seed, now, autoStart: false });
    const ticks: Tick[] = [];
    feed.subscribe(symbol, { onTick: (t) => ticks.push(t) });
    for (let i = 0; i < 200; i++) { c.ms += 1000; feed.pump(); }
    feed.destroy();
    return ticks;
  };
  const a = run(42), b = run(42);
  assert.equal(a.length, 200);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.map((t) => t.price), run(43).map((t) => t.price));
  assert.notDeepEqual(a.map((t) => t.price), run(42, 'ETH/USD').map((t) => t.price));
  assert.deepEqual(a.slice(0, 3).map((t) => t.time), [T0 + 1, T0 + 2, T0 + 3]);
});

test('history is consistent with ticks: ticks of a minute aggregate to exactly that 1m bar', async () => {
  const { c, now } = clockAt(T0);
  const feed = createMockFeed({ seed: 5, now, autoStart: false });
  const ticks: Tick[] = [feed.tickAt('BTC/USD', T0)];
  feed.subscribe('BTC/USD', { onTick: (t) => ticks.push(t) });
  for (let i = 0; i < 600; i++) { c.ms += 1000; feed.pump(); } // 10 minutes + the first tick of the 11th
  const bars = await feed.history({ symbol: 'BTC/USD', timeframe: '1m', from: T0 });
  assert.equal(bars.length, 11);
  for (let m = 0; m < 10; m++) {
    const time = T0 + m * 60;
    assert.deepEqual(bars[m], aggregate(ticks.filter((t) => t.time >= time && t.time < time + 60), time), `minute ${m}`);
  }
  // The 11th bar is in progress: it only contains the single tick seen so far.
  assert.deepEqual(bars[10], aggregate([ticks.at(-1)!], T0 + 600));
  feed.destroy();
});

test('every higher timeframe is an exact aggregate of 1m bars; bars are aligned, contiguous and sane', async () => {
  const day = Math.floor(T0 / 86400) * 86400;
  const { now } = clockAt(day + 3 * 86400 + 5);
  const feed = createMockFeed({ seed: 9, now, autoStart: false });
  const minutes = await feed.history({ symbol: 'ETH/USD', timeframe: '1m', from: day, before: day + 86400, limit: 5000 });
  assert.equal(minutes.length, 1440);
  for (const tf of ['5m', '15m', '30m', '1h', '4h', '1d'] as Timeframe[]) {
    const step = TIMEFRAMES[tf];
    const bars = await feed.history({ symbol: 'ETH/USD', timeframe: tf, from: day, before: day + 86400, limit: 5000 });
    assert.equal(bars.length, 86400 / step, tf);
    for (const [i, bar] of bars.entries()) {
      assert.equal(bar.time, day + i * step);
      const part = minutes.filter((m) => m.time >= bar.time && m.time < bar.time + step);
      assert.deepEqual(bar, { time: bar.time, open: part[0].open, high: Math.max(...part.map((p) => p.high)), low: Math.min(...part.map((p) => p.low)), close: part.at(-1)!.close }, `${tf} #${i}`);
      assert.ok(bar.low <= Math.min(bar.open, bar.close) && bar.high >= Math.max(bar.open, bar.close) && bar.low > 0);
    }
  }
  feed.destroy();
});

test('history paging: default is the most recent bars incl. the in-progress one; before/from/limit', async () => {
  const { now } = clockAt(T0 + 125); // 2m05s into the stream
  const feed = createMockFeed({ seed: 3, now, autoStart: false });
  const recent = await feed.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 100 });
  assert.equal(recent.length, 100);
  assert.equal(recent.at(-1)!.time, T0 + 120);
  assert.deepEqual(recent.at(-1), feed.barAt('BTC/USD', '1m', T0 + 120, T0 + 125));
  const older = await feed.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 10, before: recent[0].time });
  assert.equal(older.at(-1)!.time, recent[0].time - 60);
  assert.equal(older.length, 10);
  assert.deepEqual((await feed.history({ symbol: 'BTC/USD', timeframe: '1m', from: T0 + 60 })).map((b) => b.time), [T0 + 60, T0 + 120]);
  assert.deepEqual(await feed.history({ symbol: 'BTC/USD', timeframe: '1m', from: T0 + 600 }), []);
  assert.deepEqual(await feed.history({ symbol: 'BTC/USD', timeframe: '1h', limit: 5 }), await feed.history({ symbol: 'BTC/USD', timeframe: '1h', limit: 5 }));
  feed.destroy();
});

test('sub-second ticks, catch-up cap, invalid interval', () => {
  const { c, now } = clockAt(T0);
  const feed = createMockFeed({ seed: 1, now, tickIntervalMs: 250, autoStart: false });
  const ticks: Tick[] = [];
  feed.subscribe('BTC/USD', { onTick: (t) => ticks.push(t) });
  c.ms += 1000;
  assert.equal(feed.pump(), 4);
  assert.deepEqual(ticks.map((t) => t.time), [T0 + 0.25, T0 + 0.5, T0 + 0.75, T0 + 1]);
  c.ms += 3_600_000; // the tab slept for an hour: no flood of 14400 ticks
  assert.equal(feed.pump(), 120);
  assert.equal(ticks.at(-1)!.time, T0 + 3601);
  feed.destroy();
  assert.throws(() => createMockFeed({ tickIntervalMs: 7000 }));
  assert.throws(() => createMockFeed({ tickIntervalMs: 30000 }));
});

test('timer lifecycle: started by the first subscriber, stopped by the last unsubscribe and by destroy', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: T0 * 1000 });
  const feed = createMockFeed({ seed: 1 });
  const a: Tick[] = [], b: Tick[] = [];
  const statuses: string[] = [];
  const stopA = feed.subscribe('BTC/USD', { onTick: (x) => a.push(x), onStatus: (s) => statuses.push(s.state) });
  const stopB = feed.subscribe('ETH/USD', { onTick: (x) => b.push(x) });
  assert.deepEqual(statuses, ['live']);
  t.mock.timers.tick(3000);
  assert.equal(a.length, 3);
  assert.equal(b.length, 3);
  stopA();
  stopA(); // idempotent
  t.mock.timers.tick(2000);
  assert.equal(a.length, 3);
  assert.equal(b.length, 5);
  stopB();
  t.mock.timers.tick(5000);
  assert.equal(b.length, 5);

  const c: Tick[] = [];
  feed.subscribe('BTC/USD', { onTick: (x) => c.push(x) });
  t.mock.timers.tick(1000);
  assert.equal(c.length, 1);
  feed.destroy();
  t.mock.timers.tick(10_000);
  assert.equal(c.length, 1);
  assert.equal(feed.pump(), 0);
  assert.equal(typeof feed.subscribe('BTC/USD', { onTick: () => assert.fail('destroyed feed must stay silent') }), 'function');
  t.mock.timers.tick(5000);
});

test('no real timer is left behind after destroy', async () => {
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const before = timers();
  const feed = createMockFeed({ seed: 1, tickIntervalMs: 250 });
  const stop = feed.subscribe('BTC/USD', { onTick: () => {} });
  assert.equal(timers(), before + 1);
  stop();
  assert.equal(timers(), before);
  feed.subscribe('BTC/USD', { onTick: () => {} });
  feed.destroy();
  assert.equal(timers(), before);
});
