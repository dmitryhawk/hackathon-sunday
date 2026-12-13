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

/** Polyline points of one comparison line in the scene: the endpoints of its segments, by x. */
function linePoints(m: ChartModel, color: string): Map<number, number> {
  const scene = frame(m);
  const points = new Map<number, number>();
  for (const cmd of scene.commands) {
    if (cmd.type !== 'lines' || cmd.color !== color) continue;
    for (let i = 0; i < cmd.count * 4; i += 4) {
      points.set(Math.round(cmd.data[i] * 100) / 100, cmd.data[i + 1]);
      points.set(Math.round(cmd.data[i + 2] * 100) / 100, cmd.data[i + 3]);
    }
  }
  return points;
}
const segments = (m: ChartModel, color: string) => frame(m).commands.reduce((n, c) => n + (c.type === 'lines' && c.color === color ? c.count : 0), 0);

test('compare: at the anchor every line passes through the main close; a proportional series tracks the main series exactly', () => {
  const m = mount(100, (i) => 100 + 10 * Math.sin(i / 5));
  m.setCompare([
    { id: 'same', color: '#aa0001', bars: hourly(100, (i) => 3 * (100 + 10 * Math.sin(i / 5))) }, // main × 3
    { id: 'up', color: '#aa0002', bars: hourly(100, (i) => 20 + i) },
    { id: 'down', color: '#aa0003', bars: hourly(100, (i) => 900 - 4 * i) },
  ]);
  m.setCompareAnchor(T0 + 40 * H);
  const ax = Math.round(m.compareAnchorX()! * 100) / 100;
  const same = linePoints(m, '#aa0001'), up = linePoints(m, '#aa0002'), down = linePoints(m, '#aa0003');
  assert.ok(same.has(ax) && up.has(ax) && down.has(ax), 'every line has a point on the anchor');
  near(up.get(ax)!, same.get(ax)!, 1e-3);
  near(down.get(ax)!, same.get(ax)!, 1e-3);
  // away from the anchor the lines differ…
  const far = [...same.keys()].sort((a, b) => b - a)[0];
  assert.ok(Math.abs(up.get(far)! - same.get(far)!) > 5);
  // …and the proportional one reports exactly the main series' change
  near(pct(m, 'same'), m.getCompare().mainChangePct!, 1e-9);
});

test('compare: pan and zoom never change the percentages — only the anchor does (the newest bar stays on screen)', () => {
  const m = mount(100, (i) => 100 + i);
  m.setCompare([{ id: 'ETH', bars: hourly(100, (i) => 2000 + 10 * i) }, { id: 'SOL', bars: hourly(100, (i) => 150 - i / 2) }]);
  m.setCompareAnchor(T0 + 30 * H);
  const read = () => { frame(m); const c = m.getCompare(); return [c.mainChangePct, ...c.series.map((s) => s.changePct)]; };
  const before = read();
  near(before[1], (2990 / 2300 - 1) * 100); // hand calculation: ETH 2300 at the anchor, 2990 at the newest bar
  near(before[2], ((150 - 99 / 2) / (150 - 15) - 1) * 100);
  const plot = m.layout().plotWidth;
  const lastX = () => plot - (m.getViewport().right - 99) * m.getViewport().spacing; // zoom around the newest bar keeps it on screen
  for (const action of [() => m.zoomAt(lastX(), 3), () => m.zoomAt(lastX(), 0.4), () => m.panBy(-30), () => m.zoomAt(lastX(), 5), () => m.setSize(700, 300, 2), () => m.scalePriceBy(2)]) {
    action();
    assert.ok(m.visibleRangeInfo()!.toIndex === 99, 'precondition: the newest bar is still visible');
    assert.deepEqual(read(), before);
  }
  assert.ok(m.compareAnchorX()! < 0, 'the anchor itself may be far off screen; the numbers still refer to it');
  assert.equal(m.getCompare().anchor, T0 + 30 * H);
  m.setCompareAnchor(T0 + 60 * H);
  assert.notDeepEqual(read(), before);
  near(read()[1], (2990 / 2600 - 1) * 100);
});

test('compare: scrolled back, the percentages describe the newest bar ON SCREEN, still from the same anchor', () => {
  const m = mount(300, (i) => 100 + i);
  m.setCompare([{ id: 'ETH', bars: hourly(300, (i) => 1000 + 10 * i) }]);
  m.setCompareAnchor(T0 + 100 * H);
  m.panBy(600);
  frame(m);
  const lastVisible = m.visibleRangeInfo()!.toIndex;
  assert.ok(lastVisible < 299);
  near(pct(m, 'ETH'), ((1000 + 10 * lastVisible) / 2000 - 1) * 100);
  near(m.getCompare().mainChangePct, ((100 + lastVisible) / 200 - 1) * 100);
});

test('compare: a hole longer than 3 bars breaks the line; a shorter one is bridged with the last known value', () => {
  const full = hourly(100, (i) => 50 + i);
  const m = mount(100, () => 100);
  m.setCompare([{ id: 'full', color: '#bb0001', bars: full }]);
  m.setCompareAnchor(T0 + 30 * H);
  const visible = () => { const r = m.visibleRangeInfo()!; return r.toIndex - r.fromIndex + 1; };
  assert.equal(segments(m, '#bb0001'), visible() - 1, 'a complete series is one unbroken polyline');

  m.setCompare([{ id: 'short-hole', color: '#bb0002', bars: full.filter((_, i) => i < 60 || i > 62) }]); // 3 bars missing
  assert.equal(segments(m, '#bb0002'), visible() - 1, 'up to 3 missing bars are bridged');

  m.setCompare([{ id: 'long-hole', color: '#bb0003', bars: full.filter((_, i) => i < 60 || i > 69) }]); // 10 bars missing
  const broken = segments(m, '#bb0003');
  assert.ok(broken < visible() - 1 - 5, `segments ${broken}: the line is interrupted instead of being drawn across the hole`);
  assert.ok(broken > 0);
  near(pct(m, 'long-hole'), ((50 + 99) / 80 - 1) * 100); // and resumes with real values after it
});

// ---- findings of the review: fixed ones are plain tests now, an open one is marked `todo` ----

// [major] Same promise as the replay itself: no look-ahead. While a candle is forming minute by minute, the comparison
// line already shows the FINAL close of that hour.
test('compare in replay: the line never shows a bar that has not closed yet (candle forming from minute data)', () => {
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

// [minor] "The first call puts it at the left edge": the default anchor is the second visible bar, whose centre can lie a few
// pixels LEFT of the plot when the first bar is only partly visible. The line is then not drawn and cannot be grabbed.
test('compare: the default anchor line is inside the plot, where it can be seen and dragged', { todo: 'resetCompareAnchor() picks range.from + 1 without checking that its x is >= 0' }, () => {
  const m = new ChartModel({ timeframe: '1h' });
  m.setSize(800, 400, 1);
  m.setData(hourly(300, (i) => 100 + i));
  frame(m);
  m.setCompare([{ id: 'E', bars: hourly(300, (i) => 2000 + 10 * i) }]);
  frame(m);
  const x = m.compareAnchorX()!;
  assert.ok(x >= 0 && x <= m.layout().plotWidth, `anchor line at x=${x}`);
});

test('compare: an entry without bars is skipped, not thrown', () => {
  const m = mount();
  assert.doesNotThrow(() => m.setCompare([{ id: 'a' } as never, { id: 'b', bars: null } as never]));
});

test('compare: figures are cleared when there is nothing on screen', () => {
  const m = mount(100, (i) => 100 + i);
  m.setCompare([{ id: 'ETH', bars: hourly(100, (i) => 2000 + 10 * i) }]);
  frame(m);
  m.setData([]);
  frame(m);
  assert.equal(m.getCompare().mainChangePct, null);
  assert.equal(m.getCompare().series[0].changePct, null);
});
