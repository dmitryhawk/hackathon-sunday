// End-to-end: real server (mock mode) on a random port ↔ ProxyFeed, using Node's built-in fetch and WebSocket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../../server/index.ts';
import { createProxyFeed } from '../../src/feed/proxy.ts';
import { createMockFeed } from '../../src/feed/mock.ts';
import type { FeedStatus } from '../../src/feed/types.ts';
import type { Tick } from '../../src/core/types.ts';

const quiet = () => {};
// The limit only bounds a genuine hang; a healthy run leaves the loop within milliseconds, so it can be generous for slow machines.
const until = async (cond: () => boolean, ms = 20000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('health, history and validation over HTTP', async () => {
  const server = await startServer({ port: 0, log: quiet });
  try {
    const base = `http://localhost:${server.port}`;
    assert.equal((await (await fetch(`${base}/api/health`)).json()).mode, 'mock');
    const feed = createProxyFeed({ baseUrl: base });
    const bars = await feed.history({ symbol: 'BTC/USD', timeframe: '5m', limit: 50 });
    assert.equal(bars.length, 50);
    for (let i = 1; i < bars.length; i++) assert.equal(bars[i].time - bars[i - 1].time, 300);
    assert.ok(bars.every((b) => b.low <= Math.min(b.open, b.close) && b.high >= Math.max(b.open, b.close)));
    const older = await feed.history({ symbol: 'BTC/USD', timeframe: '5m', limit: 10, before: bars[0].time });
    assert.equal(older.at(-1)!.time, bars[0].time - 300);
    const hole = await feed.history({ symbol: 'BTC/USD', timeframe: '5m', from: bars[45].time });
    assert.deepEqual(hole.slice(0, 4).map((b) => b.time), bars.slice(45, 49).map((b) => b.time));
    await assert.rejects(feed.history({ symbol: 'BTC/USD', timeframe: '2m' as never }), /invalid timeframe/);
    assert.equal((await fetch(`${base}/api/history?symbol=<script>&timeframe=1m`)).status, 400);
    assert.equal((await fetch(`${base}/../package.json`)).status, 404);
    assert.equal((await fetch(`${base}/..%2fpackage.json`)).status, 403); // encoded traversal is refused
    feed.destroy();
  } finally {
    await server.close();
  }
});

test('ticks are relayed; server restart → reconnecting → live; destroy silences the feed', async () => {
  let clock = 1_800_000_000_000;
  const source = createMockFeed({ seed: 7, now: () => clock, autoStart: false });
  let server = await startServer({ port: 0, log: quiet, feed: source });
  const port = server.port;
  const feed = createProxyFeed({ baseUrl: `http://localhost:${port}`, retryBaseMs: 20, retryMaxMs: 50 });
  const ticks: Tick[] = [];
  const states: FeedStatus[] = [];
  const stop = feed.subscribe('BTC/USD', { onTick: (t) => ticks.push(t), onStatus: (s) => states.push(s) });
  try {
    await until(() => states.at(-1)?.state === 'live');
    clock += 3000;
    assert.equal(source.pump(), 3);
    await until(() => ticks.length === 3);
    assert.deepEqual(ticks.map((t) => t.time), [1_800_000_001, 1_800_000_002, 1_800_000_003]);
    assert.equal(ticks[0].price, source.tickAt('BTC/USD', 1_800_000_001).price);

    await server.close(); // upstream of the browser goes away
    await until(() => states.at(-1)?.state === 'reconnecting');
    assert.match(states.at(-1)!.detail ?? '', /retry in/);
    const source2 = createMockFeed({ seed: 7, now: () => clock, autoStart: false });
    server = await startServer({ port, log: quiet, feed: source2 });
    await until(() => states.at(-1)?.state === 'live');
    clock += 1000;
    source2.pump();
    await until(() => ticks.length === 4); // resubscribed automatically
    assert.deepEqual(states.map((s) => s.state).filter((s, i, a) => s !== a[i - 1]), ['connecting', 'live', 'reconnecting', 'live']);

    feed.destroy();
    assert.equal(states.at(-1)!.state, 'closed');
    const seen = [ticks.length, states.length];
    clock += 2000;
    source2.pump();
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual([ticks.length, states.length], seen);
    stop();
    stop(); // safe to call twice, also after destroy
  } finally {
    feed.destroy();
    await server.close();
  }
});
