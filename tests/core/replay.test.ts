import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BarStore } from '../../src/core/bar-store.ts';
import { Replay } from '../../src/core/replay.ts';
import type { Bar } from '../../src/core/types.ts';

/** 1-minute bars with a deterministic zig-zag, starting at t=0. */
function minutes(count: number): Bar[] {
  const bars: Bar[] = [];
  let price = 100;
  for (let i = 0; i < count; i++) {
    const open = price;
    price += ((i * 7) % 5) - 2;
    bars.push({ time: i * 60, open, high: Math.max(open, price) + 1, low: Math.min(open, price) - 1, close: price });
  }
  return bars;
}

function aggregate(fine: Bar[], step: number): Bar[] {
  const out: Bar[] = [];
  for (const f of fine) {
    const t = Math.floor(f.time / step) * step;
    const last = out[out.length - 1];
    if (last && last.time === t) {
      last.high = Math.max(last.high, f.high);
      last.low = Math.min(last.low, f.low);
      last.close = f.close;
    } else out.push({ time: t, open: f.open, high: f.high, low: f.low, close: f.close });
  }
  return out;
}

const times = (s: BarStore) => Array.from({ length: s.size }, (_, i) => s.time(i));

test('replay hides everything at and after the cutoff (no look-ahead)', () => {
  const source = new BarStore();
  source.setAll(minutes(10));
  const r = new Replay(source, 300, 60);
  assert.deepEqual(times(r.out), [0, 60, 120, 180, 240]);
  assert.equal(r.time, 300);
  assert.equal(r.done, false);
});

test('without fine bars each step reveals exactly one whole bar, until the source is exhausted', () => {
  const source = new BarStore();
  source.setAll(minutes(4));
  const r = new Replay(source, 120, 60);
  assert.equal(r.advance(), true);
  assert.deepEqual(times(r.out), [0, 60, 120]);
  assert.deepEqual(r.out.bar(2), source.bar(2));
  assert.equal(r.advance(), true);
  assert.equal(r.done, true);
  assert.equal(r.advance(), false);
  assert.equal(r.out.size, 4);
});

test('with fine bars the candle in progress grows minute by minute and never exceeds what was known', () => {
  const fine = minutes(20);
  const source = new BarStore();
  source.setAll(aggregate(fine, 300)); // 5-minute chart
  const r = new Replay(source, 300, 300, { fineBars: fine });
  assert.deepEqual(times(r.out), [0]);

  r.advance(); // minute 5
  assert.deepEqual(r.out.bar(1), { time: 300, open: fine[5].open, high: fine[5].high, low: fine[5].low, close: fine[5].close });
  r.advance(); // minute 6
  const partial = r.out.bar(1)!;
  assert.equal(partial.open, fine[5].open, 'open is fixed by the first minute');
  assert.equal(partial.close, fine[6].close, 'close follows the newest minute');
  assert.equal(partial.high, Math.max(fine[5].high, fine[6].high));
  assert.equal(r.time, 420);

  r.advance();
  r.advance();
  r.advance(); // minute 9 completes the 5-minute candle
  assert.deepEqual(r.out.bar(1), source.bar(1), 'a completed candle equals the authoritative bar');
  assert.equal(r.time, 600);
});

test('when fine bars run out mid-candle the next step completes it from the source', () => {
  const fine = minutes(20);
  const source = new BarStore();
  source.setAll(aggregate(fine, 300));
  const r = new Replay(source, 300, 300, { fineBars: fine.slice(0, 7) }); // only minutes 5 and 6 are usable
  r.advance();
  r.advance();
  assert.equal(r.time, 420);
  assert.equal(r.advance(), true);
  assert.deepEqual(r.out.bar(1), source.bar(1));
  assert.equal(r.time, 600);
  assert.equal(r.advance(), true);
  assert.equal(r.advance(), true);
  assert.equal(r.advance(), false);
  assert.equal(r.out.size, source.size);
});

test('replaying to the end reproduces the source exactly', () => {
  const fine = minutes(123);
  const source = new BarStore();
  source.setAll(aggregate(fine, 900));
  const r = new Replay(source, 1800, 900, { fineBars: fine });
  while (r.advance());
  assert.equal(r.out.size, source.size);
  for (let i = 0; i < source.size; i++) assert.deepEqual(r.out.bar(i), source.bar(i));
});

test('live data arriving in the source during replay does not leak into the replayed view', () => {
  const source = new BarStore();
  source.setAll(minutes(10));
  const r = new Replay(source, 300, 60);
  source.applyTick({ time: 10 * 60 + 5, price: 500 }, 60); // a new live bar far in the "future"
  assert.equal(r.out.size, 5);
  assert.ok(r.out.priceRange(0, r.out.size - 1)!.max < 500);
});
