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

// ---- fine bars supplied AFTER the replay has started (the host fetches them in the background) ----

/** Run `steps` advances and check the invariant that makes "no look-ahead" true: the newest revealed bar never moves back and never jumps more than one bar ahead. */
function advanceChecked(replay: Replay, step: number, steps: number): number {
  let done = 0;
  for (let i = 0; i < steps; i++) {
    const before = replay.out.lastTime ?? -Infinity;
    const cursor = replay.time;
    if (!replay.advance()) break;
    done++;
    const after = replay.out.lastTime!;
    assert.ok(after >= before, `step ${i}: the newest bar went back (${before} → ${after})`);
    assert.ok(after - before <= step || before === -Infinity, `step ${i}: jumped ${(after - before) / step} bars ahead`);
    assert.ok(replay.time >= cursor, 'the replay clock never goes back');
    assert.ok(after < replay.time, 'nothing at or after the replay clock is visible');
  }
  return done;
}

test('setFineBars after whole-bar steps: revealed bars stay as they are, the future stays hidden, candles then form from the fine bars', () => {
  const fine = minutes(600);
  const hourly = aggregate(fine, 3600);
  const source = new BarStore();
  source.setAll(hourly);
  const replay = new Replay(source, 3 * 3600, 3600);
  assert.equal(replay.usingFine, false);
  assert.equal(advanceChecked(replay, 3600, 2), 2); // hours 3 and 4 revealed as whole bars
  assert.deepEqual(times(replay.out), [0, 3600, 7200, 10800, 14400]);
  const revealed = Array.from({ length: replay.out.size }, (_, i) => replay.out.bar(i));

  replay.setFineBars(fine); // the detail arrives: all 600 minutes, most of them already behind the cursor
  assert.equal(replay.usingFine, true);
  assert.deepEqual(Array.from({ length: replay.out.size }, (_, i) => replay.out.bar(i)), revealed, 'supplying fine bars changes nothing that is on screen');
  assert.equal(replay.time, 5 * 3600);

  // hour 5 now forms minute by minute
  advanceChecked(replay, 3600, 1);
  assert.equal(replay.out.lastTime, 5 * 3600);
  assert.deepEqual([replay.out.open(5), replay.out.high(5), replay.out.low(5), replay.out.close(5)], [fine[300].open, fine[300].high, fine[300].low, fine[300].close], 'after one fine step the candle is exactly its first minute');
  advanceChecked(replay, 3600, 29);
  const half = aggregate(fine.slice(300, 330), 3600)[0];
  assert.deepEqual([replay.out.open(5), replay.out.high(5), replay.out.low(5), replay.out.close(5)], [half.open, half.high, half.low, half.close], 'half-way: only the first 30 minutes are in it');
  assert.equal(replay.time, 5 * 3600 + 30 * 60);
  advanceChecked(replay, 3600, 30);
  assert.deepEqual(replay.out.bar(5), source.bar(5), 'when the hour closes it is replaced by the authoritative bar');
  assert.equal(replay.out.source(5), 'history');
  // to the end: every bar revealed exactly once, in order
  advanceChecked(replay, 3600, 100000);
  assert.equal(replay.done, true);
  assert.deepEqual(times(replay.out), times(source));
});

test('setFineBars with a coarser detail: hourly bars under a daily chart — 24 steps per candle, the result is the authoritative bar', () => {
  const hours: Bar[] = minutes(24 * 10).map((b) => ({ ...b, time: b.time * 60 })); // 240 hourly bars = 10 days
  const daily = aggregate(hours, 86400);
  const source = new BarStore();
  source.setAll(daily);
  const replay = new Replay(source, 4 * 86400, 86400);
  advanceChecked(replay, 86400, 1); // day 4 as a whole bar
  replay.setFineBars(hours, 3600);
  assert.equal(replay.usingFine, true);
  for (let h = 1; h <= 24; h++) {
    advanceChecked(replay, 86400, 1);
    assert.equal(replay.out.lastTime, 5 * 86400, `hour ${h}: still forming day 5`);
    assert.equal(replay.time, 5 * 86400 + h * 3600);
    const part = aggregate(hours.slice(120, 120 + h), 86400)[0];
    if (h < 24) assert.deepEqual([replay.out.high(5), replay.out.low(5), replay.out.close(5)], [part.high, part.low, part.close], `hour ${h}`);
  }
  assert.deepEqual(replay.out.bar(5), source.bar(5));
  advanceChecked(replay, 86400, 1);
  assert.equal(replay.out.lastTime, 6 * 86400, 'the 25th step opens the next day');
});

test('setFineBars: detail that is not finer than the chart is ignored; garbage is ignored; a second call replaces the first', () => {
  const fine = minutes(600);
  const source = new BarStore();
  source.setAll(aggregate(fine, 3600));
  const replay = new Replay(source, 2 * 3600, 3600);
  for (const [bars, seconds] of [[fine, 3600], [fine, 7200], [fine, 0], [fine, -60], [fine, NaN], [null, 60], ['x', 60]] as [never, number][]) {
    replay.setFineBars(bars, seconds);
    assert.equal(replay.usingFine, false, `fineSeconds ${seconds}: not usable`);
  }
  advanceChecked(replay, 3600, 1);
  assert.equal(replay.out.lastTime, 2 * 3600);
  assert.deepEqual(replay.out.bar(2), source.bar(2), 'a whole bar was revealed');

  // first a detail made of 5-minute bars, then it is replaced by 1-minute bars mid-candle
  const five = aggregate(fine, 300);
  replay.setFineBars(five, 300);
  assert.equal(replay.usingFine, true);
  advanceChecked(replay, 3600, 3); // 15 minutes of hour 3
  assert.equal(replay.time, 3 * 3600 + 900);
  replay.setFineBars(fine, 60);
  advanceChecked(replay, 3600, 1);
  assert.equal(replay.time, 3 * 3600 + 960, 'continues from the same moment with the new granularity');
  const sofar = aggregate(fine.slice(180, 196), 3600)[0];
  assert.deepEqual([replay.out.open(3), replay.out.high(3), replay.out.low(3), replay.out.close(3)], [sofar.open, sofar.high, sofar.low, sofar.close], 'no minute was applied twice or skipped');

  replay.setFineBars([]); // taking the detail away is allowed too
  assert.equal(replay.usingFine, false);
  advanceChecked(replay, 3600, 1);
  assert.deepEqual(replay.out.bar(3), source.bar(3), 'the candle in progress is completed from the source');
});

test('setFineBars: detail that only covers a later stretch is used when the replay gets there, not before', () => {
  const fine = minutes(600);
  const source = new BarStore();
  source.setAll(aggregate(fine, 3600));
  const replay = new Replay(source, 2 * 3600, 3600);
  replay.setFineBars(fine.slice(360), 60); // the vendor returned only the most recent 4 hours
  assert.equal(replay.usingFine, false, 'nothing for hour 2 yet');
  advanceChecked(replay, 3600, 4); // hours 2, 3, 4, 5 as whole bars
  assert.deepEqual(times(replay.out), [0, 3600, 7200, 10800, 14400, 18000]);
  assert.equal(replay.usingFine, true, 'hour 6 has minute data');
  advanceChecked(replay, 3600, 1);
  assert.equal(replay.out.lastTime, 6 * 3600);
  assert.equal(replay.out.close(6), fine[360].close);
  advanceChecked(replay, 3600, 100000);
  assert.deepEqual(times(replay.out), times(source));
});
