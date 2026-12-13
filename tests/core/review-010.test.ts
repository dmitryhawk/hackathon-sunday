// Reproductions for the findings of review 010 (docs/review-010.md in the hub). Each `todo` test states the
// EXPECTED behaviour and fails today; remove the `todo` once the finding is fixed. Nothing in src/ was changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BarStore } from '../../src/core/bar-store.ts';
import { ChartModel } from '../../src/core/chart-model.ts';
import { Replay } from '../../src/core/replay.ts';
import type { Bar } from '../../src/core/types.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const H = 3600;
const hourly = (n: number): Bar[] => Array.from({ length: n }, (_, i) => ({ time: T0 + i * H, open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i }));
const minutes = (fromHour: number, toHour: number): Bar[] => {
  const out: Bar[] = [];
  for (let t = T0 + fromHour * H; t < T0 + toHour * H; t += 60) {
    const h = Math.floor((t - T0) / H);
    out.push({ time: t, open: 100 + h, high: 100.2 + h, low: 99.9 + h, close: 100.1 + h });
  }
  return out;
};
const minuteBars = (n: number): Bar[] => Array.from({ length: n }, (_, i) => ({ time: T0 + i * 60, open: 100 + (i % 7), high: 103 + (i % 7), low: 99 + (i % 7), close: 101 + (i % 7) }));
function mount(n = 300, options: ConstructorParameters<typeof ChartModel>[0] = {}): ChartModel {
  const m = new ChartModel({ timeframe: '1m', ...options });
  m.setSize(900, 450, 1);
  m.setData(minuteBars(n));
  m.buildMainScene();
  return m;
}

// [critical] R1 — the demo asks for 1m bars `from: replayStart, limit: 5000`; the vendor returns the LAST 5000 of the
// range, so when the start is more than 5000 minutes back the fine bars begin long after the cutoff.
test('R1 replay: fine bars that start after the cutoff must not skip ahead or drop bars (no look-ahead)', { todo: 'Replay.advance() consumes the next fine bar even when it belongs to a later candle' }, () => {
  const source = new BarStore();
  source.setAll(hourly(200));
  const replay = new Replay(source, T0 + 50 * H, H, { fineBars: minutes(150, 200) });
  assert.equal(replay.out.lastTime, T0 + 49 * H);
  let previous: number = replay.out.lastTime!;
  for (let i = 0; i < 40; i++) {
    assert.equal(replay.advance(), true);
    const last: number = replay.out.lastTime!;
    assert.ok(last - previous <= H, `step ${i}: the view jumped ${(last - previous) / H} hours into the future`);
    previous = last;
  }
  while (replay.advance()) { /* run to the end */ }
  assert.equal(replay.out.size, 200, 'every bar is revealed by the end');
});

test('R1b replay: a hole inside the fine bars is bridged by whole bars, then fine formation resumes', { todo: 'same defect as R1' }, () => {
  const source = new BarStore();
  source.setAll(hourly(20));
  const fine = [...minutes(5, 7), ...minutes(10, 12)]; // hours 7, 8, 9 have no minute data
  const replay = new Replay(source, T0 + 5 * H, H, { fineBars: fine });
  const seen: number[] = [];
  while (replay.advance()) seen.push(replay.out.lastTime!);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] - seen[i - 1] <= H, `jumped from hour ${(seen[i - 1] - T0) / H} to ${(seen[i] - T0) / H}`);
  assert.equal(replay.out.size, 20);
});

// [major] R2 — one bad number poisons the viewport for good.
test('R2 viewport: NaN / Infinity passed to panBy, zoomAt or setViewport is ignored, not stored', { todo: 'clampViewport() lets non-finite values through; every later frame is NaN' }, () => {
  for (const poison of [(m: ChartModel) => m.panBy(NaN), (m: ChartModel) => m.zoomAt(100, NaN), (m: ChartModel) => m.setViewport({ spacing: NaN, right: NaN }), (m: ChartModel) => m.panBy(Infinity)]) {
    const m = mount();
    poison(m);
    const vp = m.getViewport();
    assert.ok(Number.isFinite(vp.right) && Number.isFinite(vp.spacing), `viewport became ${JSON.stringify(vp)}`);
    m.panBy(10);
    assert.ok(m.visibleRangeInfo(), 'the chart still shows bars');
  }
});

test('R2b size: setSize(NaN, NaN) keeps the previous size', { todo: 'Math.floor(NaN) is stored as the width; chart.resize(NaN, NaN) reaches it' }, () => {
  const m = mount();
  m.setSize(NaN, NaN, NaN);
  assert.ok(Number.isFinite(m.width) && Number.isFinite(m.height));
});

// [major] R3 — README: "update, pushTick … never throw on bad input".
test('R3 bad input: null instead of a tick / bar list is ignored, not thrown', { todo: 'applyTick(null), setData(null), mergeBars(null), addHeat(null) throw TypeError' }, () => {
  const m = mount(10);
  assert.equal(m.applyBar(null as never), 'ignored'); // this one already works
  assert.doesNotThrow(() => assert.equal(m.applyTick(null as never), 'ignored'));
  assert.doesNotThrow(() => assert.equal(m.mergeBars(null as never), 0));
  assert.doesNotThrow(() => m.setData(null as never));
  assert.doesNotThrow(() => m.addHeat(null as never));
});

// [major] R4 — "no layout jumps": when the store is full, every new bar drops the oldest one and all indexes shift.
test('R4 maxBars: trimming old bars while the user reads history does not move the picture', { todo: 'mutate() re-anchors only when store.size changed; after a trim the size is the same' }, () => {
  const m = mount(200, { maxBars: 200 });
  m.panBy(600);
  const edge = () => m.store.time(Math.max(0, Math.min(m.store.size - 1, Math.round(m.getViewport().right))));
  const before = edge();
  for (let i = 0; i < 100; i++) m.applyTick({ time: T0 + (200 + i) * 60, price: 100 });
  assert.equal(m.store.size, 200);
  assert.equal(edge(), before, `the bar under the right edge moved by ${(edge() - before) / 60} bars`);
});

// [minor] R5 — a typo in the timeframe silently disables live updates.
test('R5 timeframe: an unknown timeframe is rejected or falls back, instead of making every tick "ignored"', { todo: 'TIMEFRAMES[tf] is undefined → barSeconds undefined → applyTick returns ignored forever' }, () => {
  const m = new ChartModel({ timeframe: '1H' as never });
  m.setSize(900, 450, 1);
  m.setData(minuteBars(20));
  assert.ok(m.barSeconds > 0, `barSeconds is ${m.barSeconds}`);
  assert.notEqual(m.applyTick({ time: T0 + 5000 * 60, price: 5 }), 'ignored');
});

// [minor] R6 — measurements are anchored to time AND price, so they do not survive a symbol change.
test('R6 measurements: replacing the series with another instrument drops measurements that no longer fit', { todo: 'setData() keeps measurements; a 100-priced box is drawn (off-scale) on a 2500-priced chart and still counted' }, () => {
  const m = mount(300);
  m.beginMeasure(200, 100);
  m.moveMeasure(500, 300);
  assert.ok(m.endMeasure());
  m.setData(minuteBars(300).map((b) => ({ ...b, open: 2500, high: 2501, low: 2499, close: 2500 })));
  assert.deepEqual(m.getMeasures(), []);
});

// [minor] R7 — bars whose times are not aligned to the timeframe are stored as-is; a tick then opens a second bar.
test('R7 alignment: history with unaligned open times and ticks end up in the same bars', { todo: 'setAll() does not snap times to the timeframe grid; applyTick() does' }, () => {
  const m = new ChartModel({ timeframe: '5m' });
  m.setSize(900, 450, 1);
  m.setData(Array.from({ length: 10 }, (_, i) => ({ time: T0 + i * 300 + 17, open: 1, high: 2, low: 0.5, close: 1.5 })));
  m.applyTick({ time: T0 + 9 * 300 + 60, price: 1.6 });
  assert.equal(m.store.size, 10);
});
