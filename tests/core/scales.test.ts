import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BarStore } from '../../src/core/bar-store.ts';
import {
  MAX_SPACING, MIN_SPACING, clampViewport, indexToX, padRange, panBy, priceTicks, priceToY, timeTicks, visibleRange, xToIndex, yToPrice, zoomAt,
} from '../../src/core/scales.ts';
import type { Bar } from '../../src/core/types.ts';

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
const flat = (time: number): Bar => ({ time, open: 1, high: 1, low: 1, close: 1 });

test('indexToX and xToIndex are inverse; the right edge is `right`', () => {
  const vp = { spacing: 8, right: 99.5 };
  near(indexToX(vp, 800, 99.5), 800);
  near(indexToX(vp, 800, 0), 800 - 99.5 * 8);
  for (const x of [0, 13.7, 400, 800]) near(indexToX(vp, 800, xToIndex(vp, 800, x)), x);
});

test('zoomAt keeps the bar under the cursor exactly where it is', () => {
  for (const x of [0, 123, 400, 799]) {
    for (const factor of [0.5, 0.9, 1.1, 3]) {
      const vp = { spacing: 8, right: 250.25 };
      const under = xToIndex(vp, 800, x);
      const zoomed = zoomAt(vp, 800, x, factor);
      near(zoomed.spacing, 8 * factor);
      near(xToIndex(zoomed, 800, x), under, 1e-9);
    }
  }
});

test('zoom is clamped to [MIN_SPACING, MAX_SPACING] and still anchored', () => {
  const vp = { spacing: 8, right: 250 };
  const under = xToIndex(vp, 800, 300);
  const out = zoomAt(vp, 800, 300, 1e-6);
  const inn = zoomAt(vp, 800, 300, 1e6);
  assert.equal(out.spacing, MIN_SPACING);
  assert.equal(inn.spacing, MAX_SPACING);
  near(xToIndex(out, 800, 300), under, 1e-6);
  near(xToIndex(inn, 800, 300), under, 1e-6);
});

test('panBy moves by pixels: dragging right reveals older bars', () => {
  const vp = panBy({ spacing: 10, right: 100 }, 50);
  assert.deepEqual(vp, { spacing: 10, right: 95 });
  near(panBy(panBy({ spacing: 7, right: 100 }, 33), -33).right, 100);
});

test('clampViewport: the user can never scroll into emptiness on either side', () => {
  const size = 1000, width = 800, spacing = 8; // 100 bars on screen, at least 15 must stay
  const farLeft = clampViewport({ spacing, right: -5000 }, width, size);
  const farRight = clampViewport({ spacing, right: 5000 }, width, size);
  assert.ok(visibleRange(farLeft, width, size)!.to >= 13, 'bars remain visible at the left limit');
  assert.ok(visibleRange(farRight, width, size)!.from <= size - 14, 'bars remain visible at the right limit');
  near(farLeft.right, 14);
  near(farRight.right, size - 1 + 85);
  assert.deepEqual(clampViewport({ spacing, right: 500 }, width, size), { spacing, right: 500 });
  // fewer bars than fit on screen
  const few = clampViewport({ spacing, right: -100 }, width, 3);
  assert.ok(visibleRange(few, width, 3) !== null);
  // degenerate inputs do not throw or produce NaN
  for (const vp of [clampViewport({ spacing: 0, right: 10 }, width, size), clampViewport({ spacing, right: 10 }, 0, size), clampViewport({ spacing, right: 10 }, width, 0)]) {
    assert.ok(Number.isFinite(vp.spacing) && Number.isFinite(vp.right));
  }
});

test('visibleRange: integer indexes inside the plot, null when nothing can be shown', () => {
  assert.deepEqual(visibleRange({ spacing: 10, right: 99 }, 100, 1000), { from: 88, to: 100 });
  assert.equal(visibleRange({ spacing: 10, right: 99 }, 100, 0), null);
  assert.equal(visibleRange({ spacing: 10, right: 99 }, 0, 1000), null);
  assert.equal(visibleRange({ spacing: 10, right: -50 }, 100, 1000), null);
  assert.deepEqual(visibleRange({ spacing: 10, right: 5000 }, 100, 1000), null);
});

test('price mapping round-trips; padRange never returns an empty range', () => {
  const range = { min: 90, max: 110 };
  near(priceToY(range, 400, 110), 0);
  near(priceToY(range, 400, 90), 400);
  for (const p of [90, 97.3, 110]) near(yToPrice(range, 400, priceToY(range, 400, p)), p);
  for (const r of [{ min: 5, max: 5 }, { min: 0, max: 0 }, { min: -3, max: -3 }]) {
    const padded = padRange(r, 0.1);
    assert.ok(padded.max > padded.min);
    assert.ok(padded.min < r.min && padded.max > r.max);
  }
});

test('priceTicks are round numbers (1 / 2 / 2.5 / 5 × 10ⁿ), inside the range, far enough apart', () => {
  const cases = [
    { min: 48012.3, max: 48655.9, h: 500 }, { min: 1.0781, max: 1.0803, h: 400 }, { min: 0.000012, max: 0.000019, h: 300 },
    { min: 99.2, max: 100.9, h: 600 }, { min: -5, max: 5, h: 200 }, { min: 1e6, max: 9e6, h: 800 },
  ];
  for (const { min, max, h } of cases) {
    const t = priceTicks({ min, max }, h, 48);
    assert.ok(t.values.length >= 2 && t.values.length <= Math.floor(h / 48) + 1, `${min}..${max}: ${t.values.length} ticks`);
    const mantissa = t.step / 10 ** Math.floor(Math.log10(t.step) + 1e-9);
    assert.ok([1, 2, 2.5, 5, 10].some((m) => Math.abs(mantissa - m) < 1e-6), `step ${t.step} is not round`);
    for (const v of t.values) {
      assert.ok(v >= min - 1e-12 && v <= max + 1e-12);
      near(v / t.step, Math.round(v / t.step), 1e-6);
      // The label printed with `decimals` must be the value itself, not a rounded neighbour.
      near(Number(v.toFixed(t.decimals)), v, t.step * 1e-6);
    }
    const gapPx = (t.step / (max - min)) * h;
    assert.ok(gapPx >= 48 - 1e-6, `labels ${gapPx.toFixed(1)}px apart`);
  }
  assert.deepEqual(priceTicks({ min: 5, max: 5 }, 400).values, []);
  assert.deepEqual(priceTicks({ min: 1, max: 2 }, 0).values, []);
});

test('timeTicks follow real timestamps: correct across a hole and across midnight', () => {
  const store = new BarStore();
  const day = 1_800_057_600; // 00:00 UTC
  const times: number[] = [];
  for (let t = day - 3 * 3600; t < day + 3 * 3600; t += 60) {
    if (t >= day - 3600 && t < day - 600) continue; // 50 minutes of missing bars before midnight
    times.push(t);
  }
  store.setAll(times.map(flat));
  const vp = { spacing: 6, right: store.size - 1 };
  const range = visibleRange(vp, 1200, store.size)!;
  const ticks = timeTicks(store, vp, 1200, range, 60);
  assert.ok(ticks.length >= 4);
  for (const tick of ticks) {
    assert.equal(tick.time, store.time(tick.index), 'a label always sits on a real bar');
    assert.ok(tick.index >= range.from && tick.index <= range.to);
  }
  assert.ok(ticks.every((t, i) => i === 0 || t.index > ticks[i - 1].index), 'ascending, no duplicates');
  const midnight = ticks.find((t) => t.time === day);
  assert.ok(midnight, 'midnight gets a label');
  assert.equal(midnight!.major, true);
  assert.equal(midnight!.unit, 'day');
  assert.equal(ticks.filter((t) => t.major).length, 1);
  // The first bar after the hole crosses a boundary and is labelled with ITS time, not an interpolated one.
  const afterHole = ticks.find((t) => t.time >= day - 600 && t.time < day);
  if (afterHole) assert.equal(afterHole.time % 60, 0);
  // Labels never overlap.
  const xs = ticks.map((t) => indexToX(vp, 1200, t.index));
  assert.ok(xs.every((x, i) => i === 0 || x - xs[i - 1] >= 84 * 0.7 - 1e-6), 'labels keep their minimum distance');
  // A display time zone moves the day boundary: UTC-1 turns midnight into 01:00 UTC.
  const shifted = timeTicks(store, vp, 1200, range, 60, -60);
  assert.equal(shifted.find((t) => t.major)?.time, day + 3600);
});

test('timeTicks on daily bars: labels sit on real bars, ascending; tiny inputs do not throw', () => {
  const store = new BarStore();
  const start = Date.UTC(2026, 9, 1) / 1000;
  store.setAll(Array.from({ length: 120 }, (_, i) => flat(start + i * 86400)));
  const vp = { spacing: 10, right: 119 };
  const ticks = timeTicks(store, vp, 1200, visibleRange(vp, 1200, store.size)!, 86400);
  assert.ok(ticks.length >= 3);
  assert.ok(ticks.every((t, i) => t.time === store.time(t.index) && (i === 0 || t.index > ticks[i - 1].index)));
  const one = new BarStore();
  one.setAll([flat(start)]);
  assert.deepEqual(timeTicks(one, vp, 1200, { from: 0, to: 0 }, 86400), []);
});

// Known issue in src/core/scales.ts, reported to the owner (not fixed here): month-sized steps are a fixed
// 30 × 86400 s lattice from the epoch, so on a daily chart the "month" labels land on the 2nd–4th day of a
// month instead of the 1st, and none of them is `major`. Expected behaviour is written down below.
test('timeTicks on daily bars put month labels on the first bar of each month', { todo: 'month steps are epoch-aligned, not calendar-aligned' }, () => {
  const store = new BarStore();
  const start = Date.UTC(2026, 9, 1) / 1000;
  store.setAll(Array.from({ length: 120 }, (_, i) => flat(start + i * 86400)));
  const vp = { spacing: 10, right: 119 };
  const ticks = timeTicks(store, vp, 1200, visibleRange(vp, 1200, store.size)!, 86400);
  const labelled = ticks.filter((t) => t.unit === 'month').map((t) => new Date(t.time * 1000).toISOString().slice(0, 10));
  assert.deepEqual(labelled, ['2026-11-01', '2026-12-01', '2027-01-01']);
});
