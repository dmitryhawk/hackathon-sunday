import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BarStore, findGaps } from '../../src/core/bar-store.ts';
import type { Bar } from '../../src/core/types.ts';

const bar = (time: number, o: number, h = o, l = o, c = o): Bar => ({ time, open: o, high: h, low: l, close: c });
const times = (s: BarStore) => Array.from({ length: s.size }, (_, i) => s.time(i));

test('setAll sorts unsorted input and keeps the last duplicate', () => {
  const s = new BarStore();
  s.setAll([bar(180, 3), bar(60, 1), bar(120, 2), bar(60, 9)]);
  assert.deepEqual(times(s), [60, 120, 180]);
  assert.equal(s.open(0), 9);
});

test('upsert: append, replace, insert out of order, ignore invalid and exact duplicates', () => {
  const s = new BarStore();
  assert.equal(s.upsert(bar(60, 1)), 'appended');
  assert.equal(s.upsert(bar(180, 3)), 'appended');
  assert.equal(s.upsert(bar(120, 2)), 'inserted');
  assert.equal(s.upsert(bar(120, 2.5)), 'updated');
  const v = s.version;
  assert.equal(s.upsert(bar(120, 2.5)), 'ignored');
  assert.equal(s.version, v, 'exact duplicate must not bump the version');
  assert.equal(s.upsert({ time: NaN, open: 1, high: 1, low: 1, close: 1 }), 'ignored');
  assert.equal(s.upsert(bar(240, Infinity)), 'ignored');
  assert.deepEqual(times(s), [60, 120, 180]);
});

test('upsert normalises high/low so a candle always contains its open and close', () => {
  const s = new BarStore();
  s.upsert({ time: 60, open: 10, high: 9, low: 11, close: 12 });
  assert.equal(s.high(0), 12);
  assert.equal(s.low(0), 10);
});

test('applyTick builds candles: new bar, in-progress bar, close follows the newest tick', () => {
  const s = new BarStore();
  assert.equal(s.applyTick({ time: 61, price: 100 }, 60), 'appended');
  assert.equal(s.applyTick({ time: 70, price: 105 }, 60), 'updated');
  assert.equal(s.applyTick({ time: 80, price: 95 }, 60), 'updated');
  assert.deepEqual(s.bar(0), { time: 60, open: 100, high: 105, low: 95, close: 95 });
  assert.equal(s.applyTick({ time: 121, price: 97 }, 60), 'appended');
  assert.deepEqual(times(s), [60, 120]);
  assert.equal(s.source(1), 'live');
});

test('applyTick: duplicate tick is ignored, out-of-order tick never moves close', () => {
  const s = new BarStore();
  s.applyTick({ time: 61, price: 100 }, 60);
  s.applyTick({ time: 75, price: 102 }, 60);
  const v = s.version;
  assert.equal(s.applyTick({ time: 75, price: 102 }, 60), 'ignored');
  assert.equal(s.version, v);
  // older tick inside the same bar: extends the range, close stays at the newest (102)
  assert.equal(s.applyTick({ time: 65, price: 110 }, 60), 'updated');
  assert.equal(s.high(0), 110);
  assert.equal(s.close(0), 102);
  // older tick inside the range changes nothing
  assert.equal(s.applyTick({ time: 66, price: 101 }, 60), 'ignored');
});

test('applyTick: late tick for a finished bar only widens high/low; for a missing bar it fills the hole', () => {
  const s = new BarStore();
  s.setAll([bar(60, 10, 11, 9, 10.5), bar(240, 12)]);
  assert.equal(s.applyTick({ time: 90, price: 15 }, 60), 'updated');
  assert.deepEqual(s.bar(0), { time: 60, open: 10, high: 15, low: 9, close: 10.5 });
  assert.equal(s.applyTick({ time: 130, price: 11 }, 60), 'inserted');
  assert.deepEqual(times(s), [60, 120, 240]);
  assert.equal(s.applyTick({ time: NaN, price: 1 }, 60), 'ignored');
  assert.equal(s.applyTick({ time: 1, price: NaN }, 60), 'ignored');
});

test('history replaces a live-built bar (history is authoritative) and ticks continue on top', () => {
  const s = new BarStore();
  s.applyTick({ time: 61, price: 100 }, 60);
  s.applyTick({ time: 62, price: 101 }, 60);
  assert.equal(s.upsert(bar(60, 99, 103, 98, 101), 'history'), 'updated');
  assert.equal(s.source(0), 'history');
  assert.equal(s.applyTick({ time: 63, price: 104 }, 60), 'updated');
  assert.deepEqual(s.bar(0), { time: 60, open: 99, high: 104, low: 98, close: 104 });
});

test('lowerBound / indexOf / priceRange', () => {
  const s = new BarStore();
  s.setAll([bar(60, 1, 5, 0), bar(120, 2, 8, 1), bar(180, 3, 4, 2)]);
  assert.equal(s.lowerBound(0), 0);
  assert.equal(s.lowerBound(61), 1);
  assert.equal(s.lowerBound(999), 3);
  assert.equal(s.indexOf(120), 1);
  assert.equal(s.indexOf(121), -1);
  assert.deepEqual(s.priceRange(0, 1), { min: 0, max: 8 });
  assert.deepEqual(s.priceRange(-5, 99), { min: 0, max: 8 });
  assert.equal(s.priceRange(5, 9), undefined);
});

test('grows past its initial capacity and trims to maxBars from the left', () => {
  const s = new BarStore({ capacity: 16, maxBars: 100 });
  for (let i = 0; i < 1000; i++) s.upsert(bar(i * 60, i));
  assert.equal(s.size, 100);
  assert.equal(s.firstTime, 900 * 60);
  assert.equal(s.lastTime, 999 * 60);
});

test('random stream with duplicates and reordering converges to the same store as a clean stream', () => {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const bars: Bar[] = [];
  for (let i = 0; i < 500; i++) bars.push(bar(i * 60, 100 + rnd() * 10, 115, 95, 100 + rnd() * 10));
  const clean = new BarStore();
  clean.setAll(bars);
  const messy = new BarStore();
  const shuffled = [...bars, ...bars.slice(100, 200)].sort(() => rnd() - 0.5);
  for (const b of shuffled) messy.upsert(b);
  assert.equal(messy.size, clean.size);
  for (let i = 0; i < clean.size; i++) assert.deepEqual(messy.bar(i), clean.bar(i));
});

test('findGaps reports missing intervals', () => {
  const s = new BarStore();
  s.setAll([bar(60, 1), bar(120, 1), bar(360, 1), bar(420, 1)]);
  assert.deepEqual(findGaps(s, 60), [{ afterIndex: 1, from: 180, to: 300, missing: 3 }]);
  assert.deepEqual(findGaps(s, 60, 0, s.size - 1, 200), [], 'gaps longer than the tolerance are session breaks');
});
