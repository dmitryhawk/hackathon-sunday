import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiquidationBuffer, liquidationKey, noLiquidations, parseOkxLiquidations } from '../../server/liquidations.ts';
import { startServer } from '../../server/index.ts';
import { createMockFeed } from '../../src/feed/mock.ts';
import { createProxyFeed } from '../../src/feed/proxy.ts';
import type { LiquidationEvent } from '../../src/feed/proxy.ts';

const T0 = 1_800_000_000;
const ctVal = (id: string) => ({ 'BTC-USDT-SWAP': 0.01, 'ETH-USDT-SWAP': 0.1 })[id];

// Shapes copied from real OKX responses (REST and WS push), see docs/liquidations.md in the hub.
const OKX_DATA = [
  {
    instFamily: 'BTC-USDT', instId: 'BTC-USDT-SWAP', instType: 'SWAP', uly: 'BTC-USDT', totalLoss: '0',
    details: [
      { bkLoss: '0', bkPx: '48116.8', ccy: '', posSide: 'long', side: 'sell', sz: '10.79', time: 1797152519771, ts: '1797152519771' },
      { bkLoss: '0', bkPx: '48116.8', ccy: '', posSide: 'long', side: 'sell', sz: '4.6', ts: '1797152519588' },
      { bkLoss: '0', bkPx: '48300.1', ccy: '', posSide: 'short', side: 'buy', sz: '100', ts: '1797152600000' },
    ],
  },
  { instFamily: 'ETH-USDT', instId: 'ETH-USDT-SWAP', instType: 'SWAP', details: [{ bkPx: '1482.75', posSide: 'net', side: 'sell', sz: '2.43', ts: '1797152430708' }] },
  { instFamily: 'XDP-USDT', instId: 'XDP-USDT-SWAP', instType: 'SWAP', details: [{ bkPx: '0.010099', posSide: 'long', side: 'sell', sz: '314', ts: '1797151973357' }] },
];

test('OKX payload: contracts → base currency, ms → seconds, strings → numbers, untracked instruments skipped', () => {
  const parsed = parseOkxLiquidations(OKX_DATA, ctVal);
  assert.deepEqual([...parsed.keys()], ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']);
  assert.deepEqual(parsed.get('BTC-USDT-SWAP'), [
    { time: 1797152519.771, price: 48116.8, size: 0.1079, side: 'long' },
    { time: 1797152519.588, price: 48116.8, size: 0.046, side: 'long' },
    { time: 1797152600, price: 48300.1, size: 1, side: 'short' },
  ]);
  // net-mode position: a forced SELL means a long was liquidated
  assert.deepEqual(parsed.get('ETH-USDT-SWAP'), [{ time: 1797152430.708, price: 1482.75, size: 0.243, side: 'long' }]);
});

test('OKX payload: malformed input never throws and never yields a broken event', () => {
  for (const bad of [null, undefined, 'x', 42, {}, [null, 1, 'a', {}, { instId: 'BTC-USDT-SWAP' }, { instId: 'BTC-USDT-SWAP', details: 'no' }]]) {
    assert.equal(parseOkxLiquidations(bad, ctVal).size, 0);
  }
  const rows = [null, {}, { bkPx: 'x', sz: '1', ts: '1', posSide: 'long' }, { bkPx: '1', sz: '0', ts: '1', posSide: 'long' }, { bkPx: '1', sz: '1', ts: 'x', posSide: 'long' }, { bkPx: '1', sz: '1', ts: '1000', posSide: 'net' }, { bkPx: '-5', sz: '1', ts: '1000', posSide: 'long' }];
  assert.equal(parseOkxLiquidations([{ instId: 'BTC-USDT-SWAP', details: rows }], ctVal).size, 0);
});

test('buffer: de-duplicates, keeps time order, drops the oldest beyond capacity', () => {
  const buffer = new LiquidationBuffer(5);
  const e = (time: number, price = 100, size = 1): LiquidationEvent => ({ time, price, size, side: 'long' });
  assert.equal(buffer.add(e(10)), true);
  assert.equal(buffer.add(e(10)), false, 'same ts + price + size is the same event (REST page vs WS frame)');
  assert.equal(buffer.add(e(10, 100, 2)), true, 'same instant, different size is a different event');
  assert.equal(buffer.add(e(5)), true, 'older events from a REST refill are inserted in order');
  assert.equal(buffer.add(e(20)), true);
  assert.equal(buffer.add(e(15)), true);
  assert.deepEqual(buffer.since().map((x) => x.time), [5, 10, 10, 15, 20]);
  assert.equal(buffer.add(e(30)), true);
  assert.deepEqual(buffer.since().map((x) => x.time), [10, 10, 15, 20, 30]);
  assert.equal(buffer.add(e(1)), false, 'older than everything in a full buffer');
  assert.equal(buffer.add(e(5)), false);
  assert.equal(buffer.size, 5);
  assert.deepEqual(buffer.since(15).map((x) => x.time), [15, 20, 30]);
  assert.deepEqual(buffer.since(31), []);
  assert.equal(buffer.add(e(10)), false, 'still known after eviction of others');
  assert.notEqual(liquidationKey(e(1)), liquidationKey({ ...e(1), side: 'short' }));
});

test('mock liquidations: deterministic, plausible, and tied to the mock price', async () => {
  const make = (seed: number) => createMockFeed({ seed, now: () => (T0 + 6 * 3600) * 1000, autoStart: false });
  const a = await make(4).liquidations('BTC/USD');
  const b = await make(4).liquidations('BTC/USD');
  const c = await make(5).liquidations('BTC/USD');
  assert.equal(a.source, 'mock');
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.events, c.events);
  assert.ok(a.events.length > 30 && a.events.length < 2000, `events in 6h: ${a.events.length}`);
  assert.ok(a.events.every((e, i) => i === 0 || e.time >= a.events[i - 1].time), 'ascending');
  assert.ok(a.events.some((e) => e.side === 'long') && a.events.some((e) => e.side === 'short'));

  const feed = make(4);
  for (const e of a.events) {
    const bar = feed.barAt('BTC/USD', '1m', Math.floor(e.time / 60) * 60)!;
    assert.ok(e.price >= bar.low && e.price <= bar.high, 'the level lies inside the minute bar it happened in');
    assert.ok(e.size > 0 && e.size * e.price < 200_000, 'size is in the base currency');
    // Longs are liquidated near the low of a falling minute, shorts near the high of a rising one.
    const mid = (bar.high + bar.low) / 2;
    assert.ok(e.side === 'long' ? e.price <= mid : e.price >= mid);
  }
  const from = a.events[10].time;
  const tail = (await feed.liquidations('BTC/USD', from)).events;
  assert.deepEqual(tail, a.events.filter((e) => e.time >= from), '`from` is inclusive');
});

test('mock liquidations: live events equal history, nothing after unsubscribe/destroy', async () => {
  const clock = { ms: T0 * 1000 };
  const feed = createMockFeed({ seed: 4, now: () => clock.ms, autoStart: false });
  const live: LiquidationEvent[] = [];
  const stop = feed.onLiquidation('BTC/USD', (e) => live.push(e));
  for (let i = 0; i < 3 * 3600; i++) { clock.ms += 1000; feed.pump(); }
  const past = (await feed.liquidations('BTC/USD', T0)).events;
  assert.ok(live.length > 3, `live events in 3h: ${live.length}`);
  assert.deepEqual(live, past);
  stop();
  stop();
  for (let i = 0; i < 1800; i++) { clock.ms += 1000; feed.pump(); }
  assert.equal(live.length, past.length);
  feed.onLiquidation('BTC/USD', (e) => live.push(e));
  feed.destroy();
  for (let i = 0; i < 1800; i++) { clock.ms += 1000; feed.pump(); }
  assert.equal(live.length, past.length);
});

test('server: /api/liquidations, health field and live frames through ProxyFeed', async () => {
  const clock = { ms: (T0 + 3 * 3600) * 1000 };
  const source = createMockFeed({ seed: 4, now: () => clock.ms, autoStart: false });
  const server = await startServer({ port: 0, log: () => {}, feed: source });
  const base = `http://localhost:${server.port}`;
  const feed = createProxyFeed({ baseUrl: base });
  try {
    assert.equal((await (await fetch(`${base}/api/health`)).json()).liquidations, 'mock');
    const all = await feed.liquidations('BTC/USD', T0);
    assert.equal(all.source, 'mock');
    assert.deepEqual(all.events, (await source.liquidations('BTC/USD', T0)).events);
    assert.ok(all.events.length > 0);
    assert.deepEqual((await feed.liquidations('BTC/USD', all.events.at(-1)!.time)).events, [all.events.at(-1)]);
    assert.equal((await fetch(`${base}/api/liquidations?symbol=BTC/USD&from=abc`)).status, 400);
    assert.equal((await fetch(`${base}/api/liquidations?symbol=`)).status, 400);

    const live: LiquidationEvent[] = [];
    const stop = feed.onLiquidation('BTC/USD', (e) => live.push(e)); // no tick subscription needed
    // Wait for the fact, not for a guess at how long it takes: the server lists the symbol once it has subscribed upstream.
    for (let waited = 0; ; waited += 10) {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.symbols.includes('BTC/USD')) break;
      assert.ok(waited < 20000, 'the server never subscribed to BTC/USD');
      await new Promise((r) => setTimeout(r, 10));
    }
    for (let i = 0; i < 3 * 3600; i++) { clock.ms += 1000; source.pump(); }
    const expected = (await source.liquidations('BTC/USD', T0 + 3 * 3600 + 0.001)).events;
    const end = Date.now() + 20000; // generous: a loaded machine must not fail this, and a healthy one leaves the loop at once
    while (live.length < expected.length && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    assert.ok(expected.length > 0);
    assert.deepEqual(live, expected);
    stop();
    stop();
  } finally {
    feed.destroy();
    await server.close();
  }
});

test('server without a liquidation source: empty list, never an error', async () => {
  const server = await startServer({ port: 0, log: () => {}, liquidations: false });
  try {
    const base = `http://localhost:${server.port}`;
    assert.equal((await (await fetch(`${base}/api/health`)).json()).liquidations, 'unavailable');
    assert.deepEqual(await (await fetch(`${base}/api/liquidations?symbol=BTC/USD`)).json(), { source: 'none', events: [] });
    assert.deepEqual(await noLiquidations.events('BTC/USD'), []);
  } finally {
    await server.close();
  }
});
