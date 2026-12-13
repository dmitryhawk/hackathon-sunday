// Comparison lines rebased to an anchor ("0% point"): the maths, the anchor, live ticks, and replay honesty.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChartModel } from '../../src/core/chart-model.ts';
import type { Bar } from '../../src/core/types.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const H = 3600;
const near = (a: number | null, b: number, eps = 1e-9) => assert.ok(a !== null && Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
const hourly = (n: number, price: (i: number) => number): Bar[] =>
  Array.from({ length: n }, (_, i) => ({ time: T0 + i * H, open: price(i), high: price(i) + 1, low: price(i) - 1, close: price(i) }));

function mount(n = 100, price: (i: number) => number = (i) => 100 + i): ChartModel {
  const m = new ChartModel({ timeframe: '1h' });
  m.setSize(1200, 400, 1); // 100 bars at the default spacing fit on screen
  m.setData(hourly(n, price));
  frame(m);
  return m;
}
function frame(m: ChartModel) {
  let scene = m.buildMainScene();
  for (let i = 0; i < 4 && m.mainDirty; i++) scene = m.buildMainScene();
  return scene;
}
const pct = (m: ChartModel, id: string) => { frame(m); return m.getCompare().series.find((s) => s.id === id)!.changePct; };

test('compare: % change is measured from the anchor for the main series and for every line', () => {
  const m = mount(100, (i) => 100 + i); // 100 → 199
  m.setCompare([
    { id: 'ETH', bars: hourly(100, (i) => 2000 + 10 * i) }, // 2000 → 2990
    { id: 'FLAT', label: 'Flat one', color: '#123456', bars: hourly(100, () => 7) },
  ]);
  m.setCompareAnchor(T0 + 50 * H); // main 150, ETH 2500
  frame(m);
  const info = m.getCompare();
  assert.equal(info.anchor, T0 + 50 * H);
  near(info.mainChangePct, (199 / 150 - 1) * 100);
  near(pct(m, 'ETH'), (2990 / 2500 - 1) * 100);
  near(pct(m, 'FLAT'), 0);
  assert.deepEqual(info.series.map((s) => [s.id, s.label, s.color]), [['ETH', 'ETH', info.series[0].color], ['FLAT', 'Flat one', '#123456']]);
  assert.match(info.series[0].color, /^#/);
});

test('compare: moving the anchor rebases everything; the anchor snaps to a bar and survives pan/zoom', () => {
  const m = mount(100, (i) => 100 + i);
  m.setCompare([{ id: 'ETH', bars: hourly(100, (i) => 2000 + 10 * i) }]);
  m.setCompareAnchor(T0 + 20 * H + 1234); // not on a bar boundary
  assert.equal(m.getCompare().anchor, T0 + 21 * H, 'snapped to the next bar');
  near(pct(m, 'ETH'), (2990 / 2210 - 1) * 100);
  const x = m.compareAnchorX()!;
  m.panBy(40);
  frame(m);
  near(m.compareAnchorX()!, x + 40, 1e-6);
  assert.equal(m.getCompare().anchor, T0 + 21 * H, 'the anchor is a moment in time, not a pixel');
  m.setCompareAnchorAtX(m.compareAnchorX()! + 3 * m.getViewport().spacing);
  assert.equal(m.getCompare().anchor, T0 + 24 * H);
  m.setCompareAnchor(NaN);
  m.setCompareAnchor(T0 + 9999 * H); // beyond the data: clamps to the newest bar
  assert.equal(m.getCompare().anchor, T0 + 99 * H);
  near(pct(m, 'ETH'), 0);
});

test('compare: the first setCompare puts the anchor on screen; [] removes lines and anchor', () => {
  const m = mount();
  assert.deepEqual(m.getCompare(), { anchor: null, mainChangePct: null, series: [] });
  assert.equal(m.compareAnchorX(), null);
  m.setCompare([{ id: 'A', bars: hourly(100, () => 5) }]);
  const x = m.compareAnchorX()!;
  assert.ok(x >= 0 && x <= m.layout().plotWidth, 'the anchor line is visible');
  const anchor = m.getCompare().anchor;
  m.setCompare([{ id: 'B', bars: hourly(100, () => 5) }]);
  assert.equal(m.getCompare().anchor, anchor, 'replacing the lines keeps the anchor');
  m.setCompare([]);
  assert.deepEqual(m.getCompare().series, []);
  assert.equal(m.getCompare().anchor, null);
  assert.equal(m.compareAnchorX(), null);
});

test('compare: live ticks and merged history update a line; unknown ids and duplicates are ignored', () => {
  const m = mount(100, () => 100);
  m.setCompare([{ id: 'A', bars: hourly(100, () => 50) }, { id: 'A', bars: hourly(100, () => 999) }]);
  assert.equal(m.getCompare().series.length, 1, 'a duplicate id is dropped');
  m.setCompareAnchor(T0 + 10 * H);
  near(pct(m, 'A'), 0);
  m.applyCompareTick('A', { time: T0 + 99 * H + 30, price: 55 }); // inside the newest bar
  near(pct(m, 'A'), 10);
  m.mergeCompare('A', [{ time: T0 + 10 * H, open: 25, high: 25, low: 25, close: 25 }]); // a correction AT the anchor
  near(pct(m, 'A'), 120);
  m.applyCompareTick('nope', { time: T0, price: 1 });
  m.mergeCompare('nope', hourly(3, () => 1));
  assert.equal(m.getCompare().series.length, 1);
});

test('compare: a line with no data at the anchor, a zero price or a long hole draws nothing instead of guessing', () => {
  const m = mount(100, () => 100);
  m.setCompare([
    { id: 'late', bars: hourly(10, () => 7).map((b) => ({ ...b, time: b.time + 90 * H })) }, // starts after the anchor
    { id: 'zero', bars: hourly(100, () => 0) },
    { id: 'sparse', bars: hourly(100, (i) => 50 + i).filter((_, i) => i < 20) }, // ends long before the right edge
  ]);
  m.setCompareAnchor(T0 + 10 * H);
  const scene = frame(m);
  assert.equal(pct(m, 'late'), null);
  assert.equal(pct(m, 'zero'), null);
  near(pct(m, 'sparse'), ((50 + 19 + 3) / 60 - 1) * 100, 10); // last value it really had (within the 3-bar tolerance)
  for (const cmd of scene.commands) {
    if (cmd.type === 'lines') for (let i = 0; i < cmd.count * 4; i++) assert.ok(Number.isFinite(cmd.data[i]));
  }
});

test('compare: auto-scale keeps the lines on screen', () => {
  const m = mount(100, () => 100);
  frame(m);
  m.setCrosshair({ x: 300, y: 0 });
  const topBefore = m.crosshairInfo()!.price;
  m.setCompare([{ id: 'moon', bars: hourly(100, (i) => 10 * (1 + i / 20)) }]); // +495% over the range
  m.setCompareAnchor(T0);
  frame(m);
  m.setCrosshair({ x: 300, y: 0 });
  assert.ok(m.crosshairInfo()!.price > topBefore * 3, 'the price axis grew to contain the rebased line');
});

test('compare in replay: bars after the replay clock are not drawn (whole-bar steps)', () => {
  const m = mount(40, () => 100);
  m.setCompare([{ id: 'x', bars: hourly(40, (i) => (i >= 20 ? 200 : 100)) }]); // doubles at hour 20
  m.setCompareAnchor(T0 + 5 * H);
  m.startReplay(T0 + 20 * H);
  near(pct(m, 'x'), 0, 1e-9); // hours 0…19 only
  m.stepReplay(1); // reveals the whole bar of hour 20
  near(pct(m, 'x'), 100);
  m.stopReplay();
  near(pct(m, 'x'), 100);
});

// ---- open findings (reported to the owner of src/core; expected behaviour is asserted, hence `todo`) ----

// [major] Same promise as the replay itself: no look-ahead. While a candle is forming minute by minute, the comparison
// line already shows the FINAL close of that hour.
test('compare in replay: the line never shows a bar that has not closed yet (candle forming from minute data)', { todo: 'prepareCompare() hides a bar only when it OPENS after the replay clock; it must hide it until it has CLOSED' }, () => {
  const m = mount(40, () => 100);
  m.setCompare([{ id: 'x', bars: hourly(40, (i) => (i === 20 ? 200 : 100)) }]);
  m.setCompareAnchor(T0 + 5 * H);
  const fine: Bar[] = [];
  for (let t = T0 + 20 * H; t < T0 + 22 * H; t += 60) fine.push({ time: t, open: 100, high: 100, low: 100, close: 100 });
  m.startReplay(T0 + 20 * H, { fineBars: fine });
  m.stepReplay(5); // five minutes into hour 20; its close lies 55 minutes in the future
  near(pct(m, 'x'), 0);
  m.stepReplay(55); // the hour has closed
  near(pct(m, 'x'), 100);
});

test('compare: an entry without bars is skipped, not thrown', { todo: 'setCompare() reads s.bars.length before validating' }, () => {
  const m = mount();
  assert.doesNotThrow(() => m.setCompare([{ id: 'a' } as never, { id: 'b', bars: null } as never]));
});

test('compare: figures are cleared when there is nothing on screen', { todo: 'getCompare() keeps the last percentages after setData([])' }, () => {
  const m = mount(100, (i) => 100 + i);
  m.setCompare([{ id: 'ETH', bars: hourly(100, (i) => 2000 + 10 * i) }]);
  frame(m);
  m.setData([]);
  frame(m);
  assert.equal(m.getCompare().mainChangePct, null);
  assert.equal(m.getCompare().series[0].changePct, null);
});
