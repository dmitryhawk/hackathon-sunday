// The server's live tail: minute bars it aggregates itself for the stretch REST history has not published yet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveTail } from '../../server/live-tail.ts';
import { carriedOpen } from '../../server/twelvedata.ts';
import { startServer } from '../../server/index.ts';
import { createMockFeed } from '../../src/feed/mock.ts';
import { createProxyFeed } from '../../src/feed/proxy.ts';
import type { Bar } from '../../src/core/types.ts';
import type { Feed } from '../../src/feed/types.ts';

const T0 = 1_797_000_000 - (1_797_000_000 % 3600);

test('LiveTail: only bars watched from their first second are served; the bar the stream started in is not', () => {
  const tail = new LiveTail();
  assert.deepEqual(tail.bars('BTC/USD'), []);
  tail.push('BTC/USD', { time: T0 + 40, price: 100 }); // joined mid-minute: partial
  tail.push('BTC/USD', { time: T0 + 59, price: 101 });
  assert.deepEqual(tail.bars('BTC/USD'), [], 'a partial bar is never offered');
  tail.push('BTC/USD', { time: T0 + 60, price: 102 });
  tail.push('BTC/USD', { time: T0 + 75.5, price: 99 });
  tail.push('BTC/USD', { time: T0 + 119, price: 104 });
  assert.deepEqual(tail.bars('BTC/USD'), [{ time: T0 + 60, open: 102, high: 104, low: 99, close: 104 }]);
  tail.push('BTC/USD', { time: T0 + 121, price: 103 });
  tail.push('BTC/USD', { time: T0 + 90, price: 1 }); // a late tick for a finished minute changes nothing
  tail.push('BTC/USD', { time: NaN, price: 5 });
  tail.push('BTC/USD', { time: T0 + 130, price: NaN });
  assert.deepEqual(tail.bars('BTC/USD'), [
    { time: T0 + 60, open: 102, high: 104, low: 99, close: 104 },
    { time: T0 + 120, open: 103, high: 103, low: 103, close: 103 },
  ]);
  assert.deepEqual(tail.bars('BTC/USD', T0 + 60), [{ time: T0 + 120, open: 103, high: 103, low: 103, close: 103 }], '`after` is exclusive');
  assert.deepEqual(tail.bars('ETH/USD'), [], 'symbols are independent');
  const served = tail.bars('BTC/USD');
  served[0].close = -1;
  assert.equal(tail.bars('BTC/USD')[0].close, 104, 'callers get copies');
});

test('LiveTail: an upstream gap keeps what was collected; the first bar after the gap is partial and skipped; 30 bars are kept', () => {
  const tail = new LiveTail(30);
  for (let s = 0; s < 5 * 60; s += 5) tail.push('X', { time: T0 + s, price: 100 + s / 60 });
  const before = tail.bars('X');
  assert.deepEqual(before.map((b) => b.time), [T0 + 60, T0 + 120, T0 + 180, T0 + 240]);
  // upstream down for three minutes, back in the middle of minute 8
  for (let s = 8 * 60 + 20; s < 11 * 60; s += 5) tail.push('X', { time: T0 + s, price: 200 });
  const after = tail.bars('X');
  assert.deepEqual(after.slice(0, 4), before, 'the tail survives the restart');
  assert.deepEqual(after.map((b) => b.time), [T0 + 60, T0 + 120, T0 + 180, T0 + 240, T0 + 540, T0 + 600], 'minute 8 (joined at :20) is not served');
  for (let s = 11 * 60; s < 60 * 60; s += 20) tail.push('X', { time: T0 + s, price: 300 });
  const all = tail.bars('X');
  assert.ok(all.length <= 30);
  assert.equal(all.at(-1)!.time, T0 + 59 * 60);
  for (let i = 1; i < all.length; i++) assert.equal(all[i].time - all[i - 1].time, 60);
});

test('carriedOpen: the new minute opens at the previous close — only for adjacent minutes of an uninterrupted stream', () => {
  assert.equal(carriedOpen(undefined, { time: T0, price: 5 }), null, 'first tick of a connection');
  assert.equal(carriedOpen({ time: T0, price: 5 }, { time: T0, price: 6 }), null, 'same minute');
  assert.deepEqual(carriedOpen({ time: T0, price: 5 }, { time: T0 + 60, price: 6 }), { time: T0 + 60, price: 5 });
  assert.deepEqual(carriedOpen({ time: T0 + 59.9, price: 5 }, { time: T0 + 61.2, price: 6 }), { time: T0 + 60, price: 5 }, 'fractional stamps');
  assert.equal(carriedOpen({ time: T0, price: 5 }, { time: T0 + 120, price: 6 }), null, 'a minute was skipped: no carry');
  assert.equal(carriedOpen({ time: T0 + 60, price: 5 }, { time: T0, price: 6 }), null, 'stamps going back');
  // With the carried tick the aggregated bar reproduces the vendor's convention (measured live: open = previous close).
  const tail = new LiveTail();
  const stream = [{ time: T0, price: 47889.24 }, { time: T0 + 60, price: 47893.62 }, { time: T0 + 60, price: 47880.83 }];
  let last: { time: number; price: number } | undefined;
  for (const t of stream) { const o = carriedOpen(last, t); if (o) tail.push('B', o); tail.push('B', t); last = t; }
  assert.deepEqual(tail.bars('B'), [{ time: T0 + 60, open: 47889.24, high: 47893.62, low: 47880.83, close: 47880.83 }]);
});

test('server: history carries `live` minute bars that continue the REST bars without overlapping them; ProxyFeed.liveTail exposes them', async () => {
  const clock = { ms: T0 * 1000 + 30_000 }; // the server starts in the middle of a minute
  const source = createMockFeed({ seed: 7, now: () => clock.ms, autoStart: false });
  // REST as the vendor serves it: the two most recent minutes are not published yet
  const lagging: Feed = {
    subscribe: (s, h) => source.subscribe(s, h),
    destroy: () => source.destroy(),
    history: async (req) => (await source.history(req)).filter((b) => b.time + (req.timeframe === '1m' ? 180 : 0) <= clock.ms / 1000),
  };
  const server = await startServer({ port: 0, log: () => {}, feed: lagging, liquidations: false, liveTail: ['btc/usd'] });
  const base = `http://localhost:${server.port}`;
  const feed = createProxyFeed({ baseUrl: base });
  try {
    for (let i = 0; i < 6 * 60 + 15; i++) { clock.ms += 1000; source.pump(); } // now T0 + 6:45, nobody is connected
    const now = clock.ms / 1000;
    const body = (await (await fetch(`${base}/api/history?symbol=BTC/USD&timeframe=1m&limit=50`)).json()) as { bars: Bar[]; live: Bar[] };
    const lastRest = body.bars.at(-1)!.time;
    assert.ok(lastRest <= now - 180 && lastRest > now - 240, 'the injected history lags like the real one');
    assert.ok(body.live.length >= 2, `live bars: ${body.live.length}`);
    assert.equal(body.live[0].time, lastRest + 60, 'the tail starts right after the last REST bar: no hole, no overlap');
    for (let i = 1; i < body.live.length; i++) assert.equal(body.live[i].time - body.live[i - 1].time, 60);
    assert.equal(body.live.at(-1)!.time, Math.floor(now / 60) * 60, 'and ends with the minute in progress');
    // every finished live bar is the real bar of that minute, from its first second
    const truth = new Map((await source.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 50 })).map((b) => [b.time, b]));
    for (const b of body.live.slice(0, -1)) {
      const t = truth.get(b.time)!;
      assert.deepEqual([b.open, b.high, b.low, b.close], [t.open, t.high, t.low, t.close], `minute ${(b.time - T0) / 60}`);
    }
    assert.ok(!body.live.some((b) => b.time === T0), 'the minute the server started in is partial and is not served');

    // other timeframes: the whole tail; a paged request for older data: only what lies before it; unwatched symbol: no field
    const h5 = (await (await fetch(`${base}/api/history?symbol=BTC/USD&timeframe=5m&limit=50`)).json()) as { bars: Bar[]; live: Bar[] };
    assert.deepEqual(h5.live.map((b) => b.time), [1, 2, 3, 4, 5, 6].map((m) => T0 + m * 60));
    const paged = (await (await fetch(`${base}/api/history?symbol=BTC/USD&timeframe=5m&limit=50&before=${T0 + 180}`)).json()) as { live?: Bar[] };
    assert.deepEqual(paged.live!.map((b) => b.time), [T0 + 60, T0 + 120]);
    assert.equal('live' in (await (await fetch(`${base}/api/history?symbol=ETH/USD&timeframe=1m&limit=5`)).json()), false);

    assert.deepEqual(feed.liveTail('BTC/USD'), []);
    const bars = await feed.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 50 });
    assert.deepEqual(bars, body.bars, 'history() still returns the bars only');
    assert.deepEqual(feed.liveTail('btc/usd'), body.live);
    await feed.history({ symbol: 'BTC/USD', timeframe: '1m', limit: 50, before: T0 });
    assert.deepEqual(feed.liveTail('BTC/USD'), body.live, 'a request for older pages does not wipe the tail');
    assert.deepEqual(feed.liveTail('ETH/USD'), []);
  } finally {
    feed.destroy();
    await server.close();
  }
});
