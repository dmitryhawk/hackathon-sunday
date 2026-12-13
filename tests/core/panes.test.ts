// Indicator panes (RSI, MACD) under the price plot: layout, values through the pane scale, clipping, crosshair, replay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BarStore } from '../../src/core/bar-store.ts';
import { ChartModel } from '../../src/core/chart-model.ts';
import { macd, rsi } from '../../src/core/indicators.ts';
import type { Scene } from '../../src/core/scene.ts';
import { renderSceneToSVG } from '../../src/render/svg-renderer.ts';
import type { Bar } from '../../src/core/types.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const bars = (n: number, step = 60): Bar[] =>
  Array.from({ length: n }, (_, i) => {
    const open = 100 + Math.sin(i / 7) * 5 + Math.sin(i / 31) * 9, close = 100 + Math.sin((i + 1) / 7) * 5 + Math.sin((i + 1) / 31) * 9;
    return { time: T0 + i * step, open, close, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5 };
  });
function mount(n = 300, w = 1000, h = 600): ChartModel {
  const m = new ChartModel({ timeframe: '1m' });
  m.setSize(w, h, 1);
  if (n) m.setData(bars(n));
  frame(m);
  return m;
}
function frame(m: ChartModel): Scene {
  let s = m.buildMainScene();
  for (let i = 0; i < 4 && m.mainDirty; i++) s = m.buildMainScene();
  return s;
}
const near = (a: number, b: number, eps = 1e-6, label = '') => assert.ok(Math.abs(a - b) <= eps, `${label} ${a} ≉ ${b}`);
const texts = (s: Scene) => s.commands.filter((c) => c.type === 'text').map((c) => c as { text: string; x: number; y: number });
const xOf = (m: ChartModel, index: number) => m.layout().plotWidth - (m.getViewport().right - index) * m.getViewport().spacing;
/** Value ↔ y inside a pane: 6 px of padding top and bottom (the documented mapping of the pane scale). */
const paneY = (pane: { top: number; height: number }, min: number, max: number, v: number) => pane.top + 6 + (1 - (v - min) / (max - min)) * Math.max(1, pane.height - 12);
/** Every y coordinate a scene draws inside the plot column [0, plotWidth], grouped by what it is. */
function extentOf(scene: Scene, pred: (c: Scene['commands'][number]) => boolean): { min: number; max: number } {
  let min = Infinity, max = -Infinity;
  for (const c of scene.commands) {
    if (!pred(c)) continue;
    if (c.type === 'rects') for (let i = 0; i < c.count; i++) { min = Math.min(min, c.data[i * 4 + 1]); max = Math.max(max, c.data[i * 4 + 1] + c.data[i * 4 + 3]); }
    if (c.type === 'lines') for (let i = 0; i < c.count; i++) { min = Math.min(min, c.data[i * 4 + 1], c.data[i * 4 + 3]); max = Math.max(max, c.data[i * 4 + 1], c.data[i * 4 + 3]); }
  }
  return { min, max };
}

// ------------------------------------------------------------------------------- no panes: nothing changed

test('without pane indicators the layout is exactly what it was: chartBottom === plotHeight, no panes', () => {
  const m = mount();
  const base = m.layout();
  assert.equal(base.chartBottom, base.plotHeight);
  assert.deepEqual(base.panes, []);
  assert.equal(base.plotHeight, 600 - base.axisHeight);
  const before = frame(m).commands.length;
  m.setIndicators([{ type: 'ema', period: 20 }, { type: 'sma', period: 50 }, { type: 'bollinger', period: 20 }]);
  frame(m);
  assert.deepEqual(m.layout(), base, 'overlays on the price do not change the layout');
  assert.ok(frame(m).commands.length > before);
  m.setIndicators([]);
  assert.deepEqual(m.layout(), base);
});

// ----------------------------------------------------------------------------------------------- layout

test('layout: panes are stacked between the price plot and the time axis and the heights add up', () => {
  for (const count of [1, 2, 3]) {
    const m = mount(300, 1000, 900);
    m.setIndicators(Array.from({ length: count }, (_, i) => (i % 2 ? { type: 'macd' as const } : { type: 'rsi' as const, period: 14 + i })));
    const L = m.layout();
    assert.equal(L.panes.length, count);
    assert.equal(L.chartBottom, 900 - L.axisHeight);
    assert.equal(L.panes[0].top, L.plotHeight, 'the first pane starts where the price plot ends');
    L.panes.forEach((p, k) => {
      if (k) assert.equal(p.top, L.panes[k - 1].top + L.panes[k - 1].height, 'no gaps, no overlaps');
      assert.ok(p.height >= 56 && p.height <= 150, `pane height ${p.height}`);
    });
    assert.equal(L.panes.at(-1)!.top + L.panes.at(-1)!.height, L.chartBottom);
    assert.equal(L.plotHeight + L.panes.reduce((n, p) => n + p.height, 0), L.chartBottom);
    assert.ok(L.plotHeight >= 140);
    assert.doesNotThrow(() => { frame(m); m.buildOverlayScene(); });
  }
});

test('layout: at most 3 panes; a short chart shows fewer panes rather than a price plot under 140 px', () => {
  const specs = [{ type: 'rsi' as const }, { type: 'macd' as const }, { type: 'rsi' as const, period: 7 }, { type: 'macd' as const, fast: 5, slow: 10 }, { type: 'rsi' as const, period: 21 }];
  // pane = 20% of the area above the time axis (56…150 px); a pane is dropped while the price plot would be under 140 px
  const expected: [number, number][] = [[900, 3], [400, 3], [330, 2], [250, 1], [200, 0], [150, 0], [60, 0], [0, 0]];
  for (const [height, panes] of expected) {
    const m = mount(300, 1000, height);
    m.setIndicators(specs);
    const L = m.layout();
    assert.equal(L.panes.length, panes, `height ${height}: ${L.panes.length} panes, price plot ${L.plotHeight}`);
    if (L.panes.length) assert.ok(L.plotHeight >= 140, `height ${height}: price plot ${L.plotHeight}`);
    else assert.equal(L.plotHeight, L.chartBottom);
    assert.equal(L.plotHeight + L.panes.reduce((n, p) => n + p.height, 0), L.chartBottom);
    assert.doesNotThrow(() => { frame(m); m.buildOverlayScene(); m.setCrosshair({ x: 10, y: height - 30 }); m.buildOverlayScene(); });
    assert.equal(m.getIndicators().length, 5, 'indicators that do not fit are kept, just not shown');
  }
});

test('resize makes panes appear and disappear without exceptions; adding or removing a pane never moves the time viewport', () => {
  const m = mount(500, 1000, 900);
  m.panBy(700);
  m.zoomAt(400, 1.3);
  const vp = m.getViewport();
  const edgeTime = m.store.time(Math.round(vp.right));
  m.setIndicators([{ type: 'rsi' }]);
  frame(m);
  assert.deepEqual(m.getViewport(), vp, 'adding a pane');
  m.setIndicators([{ type: 'rsi' }, { type: 'macd' }, { type: 'ema', period: 9 }]);
  frame(m);
  assert.deepEqual(m.getViewport(), vp, 'adding a second pane');
  for (const h of [900, 400, 250, 150, 20, 0, 150, 400, 900]) {
    assert.doesNotThrow(() => { m.setSize(1000, h, 1); frame(m); m.buildOverlayScene(); }, `height ${h}`);
    assert.deepEqual(m.getViewport(), vp, `height ${h}: the horizontal view is untouched`);
  }
  assert.equal(m.layout().panes.length, 2, 'both panes are back at full height');
  m.setIndicators([]);
  frame(m);
  assert.deepEqual(m.getViewport(), vp, 'removing panes');
  assert.equal(m.store.time(Math.round(m.getViewport().right)), edgeTime);
});

// ----------------------------------------------------------------------------------------------- values

test('RSI pane: the line is rsi() of the store mapped onto a fixed 0…100 scale, with 30 / 70 guides', () => {
  const m = mount();
  m.setIndicators([{ type: 'rsi', period: 14, color: '#aa1101' }]);
  const scene = frame(m);
  const pane = m.layout().panes[0];
  const values = rsi(m.store, 14);
  const line = scene.commands.find((c) => c.type === 'lines' && c.color === '#aa1101') as { data: Float32Array; count: number };
  const range = m.visibleRangeInfo()!;
  assert.equal(line.count, range.toIndex - range.fromIndex, 'one segment between every two visible bars');
  for (let i = 0; i < line.count; i++) {
    const index = Math.round(m.getViewport().right - (m.layout().plotWidth - line.data[i * 4 + 2]) / m.getViewport().spacing);
    near(line.data[i * 4 + 3], paneY(pane, 0, 100, values[index]), 0.01, `rsi at bar ${index}`);
    assert.ok(line.data[i * 4 + 3] >= pane.top && line.data[i * 4 + 3] <= pane.top + pane.height);
  }
  const guide = scene.commands.filter((c) => c.type === 'lines' && c.dash > 0).flatMap((c) => { const d = (c as { data: Float32Array; count: number }); return Array.from({ length: d.count }, (_, i) => d.data[i * 4 + 1]); });
  for (const level of [30, 70]) assert.ok(guide.some((y) => Math.abs(y - paneY(pane, 0, 100, level)) < 1), `guide at ${level}`);
  const axis = texts(scene).filter((t) => t.x > m.layout().plotWidth && t.y > pane.top).map((t) => t.text);
  assert.ok(axis.includes('30') && axis.includes('70'));
  assert.ok(axis.some((t) => Math.abs(Number(t) - values[range.toIndex]) < 0.06), `the last value ${values[range.toIndex].toFixed(2)} is on the pane axis: ${axis.join(', ')}`);
});

test('MACD pane: two lines and a histogram on a scale that fits the visible values and always contains zero', () => {
  const m = mount();
  m.setIndicators([{ type: 'macd', fast: 12, slow: 26, signal: 9, color: '#aa2201' }]);
  const scene = frame(m);
  const pane = m.layout().panes[0];
  const r = macd(m.store, 12, 26, 9);
  const range = m.visibleRangeInfo()!;
  // recover the scale from two known points of the macd line
  const line = scene.commands.find((c) => c.type === 'lines' && c.color === '#aa2201') as { data: Float32Array; count: number };
  const signal = scene.commands.find((c) => c.type === 'lines' && c.color === m.theme.warning && (c as { count: number }).count === line.count && c !== line) as { data: Float32Array; count: number };
  assert.ok(line.count > 50 && signal, 'macd and signal lines are drawn');
  let lo = Infinity, hi = -Infinity;
  for (const a of [r.macd, r.signal, r.histogram]) for (let i = range.fromIndex; i <= range.toIndex; i++) if (a[i] === a[i]) { lo = Math.min(lo, a[i]); hi = Math.max(hi, a[i]); }
  lo = Math.min(lo, 0); hi = Math.max(hi, 0);
  const pad = (hi - lo) * 0.08;
  const min = lo - pad, max = hi + pad;
  const indexAt = (x: number) => Math.round(m.getViewport().right - (m.layout().plotWidth - x) / m.getViewport().spacing);
  for (let i = 0; i < line.count; i += 7) {
    near(line.data[i * 4 + 3], paneY(pane, min, max, r.macd[indexAt(line.data[i * 4 + 2])]), 0.02, 'macd line');
    near(signal.data[i * 4 + 3], paneY(pane, min, max, r.signal[indexAt(signal.data[i * 4 + 2])]), 0.02, 'signal line');
  }
  // histogram: one bar per defined value in view, colour by sign, every bar touches the zero line
  const up = scene.commands.find((c) => c.type === 'rects' && c.color === 'rgba(' + m.theme.heatUp + ',0.55)') as { data: Float32Array; count: number };
  const down = scene.commands.find((c) => c.type === 'rects' && c.color === 'rgba(' + m.theme.heatDown + ',0.55)') as { data: Float32Array; count: number };
  let positive = 0, negative = 0;
  for (let i = range.fromIndex; i <= range.toIndex; i++) { const v = r.histogram[i]; if (v !== v) continue; if (v >= 0) positive++; else negative++; }
  assert.equal(up.count, positive);
  assert.equal(down.count, negative);
  assert.ok(positive > 5 && negative > 5);
  const zero = paneY(pane, min, max, 0);
  for (let i = 0; i < up.count; i++) near(up.data[i * 4 + 1] + up.data[i * 4 + 3], zero, 1.01, 'a positive bar stands on zero');
  for (let i = 0; i < down.count; i++) near(down.data[i * 4 + 1], zero, 0.02, 'a negative bar hangs from zero');
  assert.ok(zero > pane.top && zero < pane.top + pane.height);
});

test('panes: empty store, one bar and a period longer than the data draw nothing and do not throw', () => {
  for (const n of [0, 1, 5]) {
    const m = mount(n, 1000, 600);
    m.setIndicators([{ type: 'rsi', period: 14, color: '#aa3301' }, { type: 'macd', color: '#aa3302' }]);
    let scene!: Scene;
    assert.doesNotThrow(() => { scene = frame(m); m.setCrosshair({ x: 300, y: 500 }); m.buildOverlayScene(); });
    for (const color of ['#aa3301', '#aa3302']) {
      const drawn = scene.commands.filter((c) => c.type === 'lines' && c.color === color).reduce((k, c) => k + (c as { count: number }).count, 0);
      assert.equal(drawn, 0, `n=${n}: no ${color} line`);
    }
    for (const t of [...texts(scene), ...texts(m.buildOverlayScene())]) assert.ok(!/NaN|undefined|Infinity/.test(t.text), `n=${n}: "${t.text}"`);
    for (const c of scene.commands) if (c.type === 'rects' || c.type === 'lines') for (let i = 0; i < c.count * 4; i++) assert.ok(Number.isFinite(c.data[i]));
  }
  const garbage = mount();
  garbage.setIndicators([{ type: 'rsi', period: -5 }, { type: 'macd', fast: NaN, slow: 'x' as never }, { type: 'stochastic' as never, period: 14 }] as never);
  assert.doesNotThrow(() => { frame(garbage); garbage.buildOverlayScene(); });
});

test('panes in replay are computed from the revealed bars only', () => {
  const m = mount(300);
  m.mergeBars(bars(300).slice(200).map((b) => ({ ...b, open: 900, high: 905, low: 895, close: 900 }))); // a very different future
  m.setIndicators([{ type: 'rsi', period: 14 }, { type: 'macd' }]);
  m.startReplay(T0 + 200 * 60);
  frame(m);
  const truncated = new BarStore();
  truncated.setAll(bars(300).slice(0, 200));
  const info = m.getIndicators();
  near(info[0].values[0], rsi(truncated, 14)[199], 1e-9, 'RSI at the last revealed bar');
  near(info[1].values[0], macd(truncated).macd[199], 1e-9, 'MACD at the last revealed bar');
  assert.ok(info[0].values[0] < 95, 'no trace of the jump to 900 that happens next');
  m.stepReplay(1);
  frame(m);
  assert.ok(m.getIndicators()[0].values[0] > 95, 'once revealed, the jump shows');
  m.stopReplay();
});

// -------------------------------------------------------------------------------------------- clipping

test('nothing from the price plot is drawn in the pane area, and nothing from a pane above it', () => {
  const m = mount(300, 1000, 700);
  m.setIndicators([{ type: 'rsi', color: '#aa4401' }, { type: 'macd', color: '#aa4402' }, { type: 'bollinger', period: 20 }]);
  m.setProfile(true);
  m.setHeat(bars(300).map((b) => ({ time: b.time, price: b.low - 3, value: 1, side: 'down' as const })), { label: 'L', unit: 'u' });
  m.setCompare([{ id: 'X', bars: bars(300).map((b) => ({ ...b, close: b.close * (1 + (b.time - T0) / 2e5) })) }]);
  m.setMarkers(bars(300).filter((_, i) => i % 20 === 0).map((b) => ({ time: b.time, position: 'below' as const, shape: 'square' as const, color: '#aa4403', text: 'm' })));
  m.addLevelAt(100);
  assert.ok(m.beginDrawing('zone', 300, 50)); m.moveDrawing(600, 5000); assert.ok(m.endDrawing()); // dragged far below the plot
  assert.ok(m.beginMeasure(200, 50)); m.moveMeasure(500, 5000); assert.ok(m.endMeasure());
  const scene = frame(m);
  const L = m.layout();
  assert.equal(L.panes.length, 2);

  // 1. structure: every clip is closed, and the price-plot clip ends at plotHeight
  let depth = 0;
  const clips: { y: number; h: number }[] = [];
  for (const c of scene.commands) { if (c.type === 'clip') { depth++; clips.push({ y: c.y, h: c.h }); } if (c.type === 'unclip') depth--; assert.ok(depth >= 0 && depth <= 1, 'clips are not nested or unbalanced'); }
  assert.equal(depth, 0);
  assert.ok(clips.some((c) => c.y === 0 && c.h === L.plotHeight), 'the price plot is clipped to its own height');
  for (const p of L.panes) assert.ok(clips.some((c) => c.y === p.top && c.h === p.height), 'each pane has its own clip');

  // 2. every price-plot primitive that can reach below plotHeight sits inside the price-plot clip
  let inPlotClip = false, inPaneClip = false;
  for (const c of scene.commands) {
    if (c.type === 'clip') { inPlotClip = c.y === 0; inPaneClip = c.y >= L.plotHeight; continue; }
    if (c.type === 'unclip') { inPlotClip = inPaneClip = false; continue; }
    if (c.type !== 'rects' && c.type !== 'lines' && c.type !== 'polygon') continue;
    const e = extentOf({ ...scene, commands: [c] }, () => true);
    if (c.type === 'polygon' || !Number.isFinite(e.max)) continue;
    const isPaneSeries = c.color === '#aa4401' || c.color === '#aa4402' || /^rgba\(.*0\.55\)$/.test(c.color);
    if (isPaneSeries) {
      assert.ok(inPaneClip, `pane series (${c.color}) is drawn inside a pane clip`);
      assert.ok(e.min >= L.plotHeight - 0.5, `pane series (${c.color}) does not reach into the price plot: ${e.min}`);
    } else if (e.max > L.plotHeight + 0.5 && e.min < L.plotHeight - 0.5 && !inPlotClip) {
      // crossing the boundary unclipped is allowed only for full-height furniture: grid lines and the frame
      assert.ok(c.type === 'lines' || c.color === m.theme.background, `unclipped ${c.type} (${c.color}) spans ${e.min.toFixed(0)}…${e.max.toFixed(0)} across the pane boundary`);
    }
  }
  // 3. markers "below" near the bottom edge are inside the plot clip
  const markerCmd = scene.commands.findIndex((c) => c.type === 'rects' && c.color === '#aa4403');
  const lastClipBefore = scene.commands.slice(0, markerCmd).map((c) => c.type).lastIndexOf('clip');
  const lastUnclipBefore = scene.commands.slice(0, markerCmd).map((c) => c.type).lastIndexOf('unclip');
  assert.ok(markerCmd > 0 && lastClipBefore > lastUnclipBefore, 'markers are drawn inside the price-plot clip');
  // 4. overlay: drawings and measurements are clipped to the price plot too
  const overlay = m.buildOverlayScene();
  const oClips = overlay.commands.filter((c) => c.type === 'clip') as { y: number; h: number }[];
  assert.ok(oClips.every((c) => c.y + c.h <= L.plotHeight + 0.5 || c.y >= L.plotHeight), 'overlay clips stop at the price plot');
});

// ------------------------------------------------------------------------------------------- crosshair

test('crosshair: one vertical line through plot and panes; in a pane the axis label reads the pane scale', () => {
  const m = mount(300, 1000, 700);
  m.setIndicators([{ type: 'rsi' }, { type: 'macd' }]);
  frame(m);
  const L = m.layout();
  const overlayAt = (x: number, y: number) => { m.setCrosshair({ x, y }); frame(m); return m.buildOverlayScene(); };
  const cross = (s: Scene) => s.commands.find((c) => c.type === 'lines' && c.color === m.theme.crosshair) as { data: Float32Array; count: number } | undefined;

  // in the price plot
  let s = overlayAt(400, 150);
  let lines = cross(s)!;
  assert.equal(lines.count, 2);
  assert.deepEqual([lines.data[1], lines.data[3]], [0, L.chartBottom], 'the vertical line runs down through every pane');
  assert.ok(m.crosshairInfo());
  const timeLabel = (sc: Scene) => texts(sc).find((t) => Math.abs(t.y - (L.chartBottom + L.axisHeight / 2)) < 1);
  assert.ok(timeLabel(s), 'time label on the axis');

  // in the RSI pane: the label is the RSI level under the pointer
  const pane = L.panes[0];
  const y = pane.top + pane.height / 2;
  s = overlayAt(400, y);
  lines = cross(s)!;
  assert.deepEqual([lines.data[1], lines.data[3]], [0, L.chartBottom]);
  assert.equal(m.crosshairInfo(), null, 'no price under the pointer in a pane — by design');
  const expected = (1 - (y - pane.top - 6) / (pane.height - 12)) * 100;
  const label = texts(s).find((t) => t.x > L.plotWidth && Math.abs(t.y - y) < 1.5);
  assert.ok(label, 'an axis label next to the horizontal line');
  near(Number(label!.text), expected, 0.06, 'RSI level under the pointer');
  assert.equal(timeLabel(s)!.text, timeLabel(overlayAt(400, 150))!.text, 'the same time label in the plot and in a pane');

  // in the MACD pane the label is a small number around zero, not a price
  const second = L.panes[1];
  s = overlayAt(400, second.top + second.height / 2);
  const macdLabel = texts(s).find((t) => t.x > L.plotWidth && Math.abs(t.y - (second.top + second.height / 2)) < 1.5)!;
  assert.ok(Math.abs(Number(macdLabel.text)) < 50, `MACD level: ${macdLabel.text}`);

  // pane titles follow the hovered bar
  const index = Math.round(m.getViewport().right - (L.plotWidth - 400) / m.getViewport().spacing);
  const title = texts(s).find((t) => t.text.startsWith('RSI 14'))!;
  assert.ok(title.text.includes(rsi(m.store, 14)[index].toFixed(2).slice(0, 4)), `${title.text} vs ${rsi(m.store, 14)[index]}`);
  assert.ok(texts(s).some((t) => t.text.startsWith('MACD 12 26 9') && t.text.includes('signal') && t.text.includes('hist')));

  // on the time axis and outside: no crosshair at all
  s = overlayAt(400, L.chartBottom + 5);
  assert.equal(cross(s), undefined);
  m.setCrosshair(null);
  assert.equal(cross(m.buildOverlayScene()), undefined);
});

// Found in review 021, reported to the owner of src/core: drawingAt()/measureAt() test the geometry only, so a zone or a
// measurement that extends past the price plot is "found" at a point inside a pane. The host never asks there (its own
// zone check comes first — see tests/host/panes.test.ts), so this is an API-level inconsistency, not a visible defect.
test('drawings and measurements whose geometry continues below the price plot are not caught from inside a pane', () => {
  const m = mount(300, 1000, 700);
  m.setIndicators([{ type: 'rsi' }, { type: 'macd' }]);
  frame(m);
  const L = m.layout();
  assert.ok(m.beginDrawing('zone', 300, 40)); m.moveDrawing(600, L.plotHeight - 40); const zone = m.endDrawing()!;
  assert.ok(m.beginMeasure(650, 40)); m.moveMeasure(800, L.plotHeight - 40); const measure = m.endMeasure()!;
  frame(m);
  assert.equal(m.drawingAt(450, L.plotHeight / 2)?.id, zone.id);
  assert.equal(m.measureAt(700, L.plotHeight / 2)?.id, measure.id);
  // stretch the price scale: both rectangles now extend far beyond the price plot, "behind" the panes
  m.scalePriceBy(0.25, L.plotHeight / 2);
  frame(m);
  assert.equal(m.drawingAt(450, L.plotHeight - 5)?.id, zone.id, 'still hit at the bottom of the price plot');
  for (const p of m.layout().panes) {
    assert.equal(m.drawingAt(450, p.top + p.height / 2), null, 'the zone is not hit inside a pane');
    assert.equal(m.measureAt(700, p.top + p.height / 2), null, 'the measurement is not hit inside a pane');
  }
});

// ------------------------------------------------------------------------------------- dispose and SVG

test('dispose clears panes; a scene with panes renders to well-formed SVG', () => {
  const m = mount(300, 1000, 700);
  m.setIndicators([{ type: 'rsi' }, { type: 'macd' }, { type: 'ema', period: 20 }]);
  m.setCrosshair({ x: 400, y: 600 });
  const svg = renderSceneToSVG([frame(m), m.buildOverlayScene()]);
  const count = (needle: string) => svg.split(needle).length - 1;
  assert.ok(!/NaN|Infinity|undefined/.test(svg));
  assert.equal(count('<g '), count('</g>'));
  assert.ok(count('<clipPath') >= 3, 'price plot + two panes');
  assert.ok(svg.includes('RSI 14') && svg.includes('MACD 12 26 9'));
  m.dispose();
  assert.deepEqual(m.getIndicators(), []);
  assert.deepEqual(m.layout().panes, []);
  assert.equal(m.layout().chartBottom, m.layout().plotHeight);
});

test('a pane that does not fit is not dropped silently: the chart says how many are hidden', () => {
  const notice = (m: ChartModel) => texts(frame(m)).map((t) => t.text).find((t) => t.includes('hidden'));
  const m = mount(300, 1000, 900);
  m.setIndicators([{ type: 'rsi' }, { type: 'macd' }, { type: 'rsi', period: 7 }]);
  assert.equal(m.layout().panes.length, 3);
  assert.equal(notice(m), undefined, 'everything fits: no notice');

  m.setSize(1000, 330, 1); // room for two
  assert.equal(m.layout().panes.length, 2);
  assert.equal(notice(m), '1 indicator pane hidden — not enough height');
  m.setSize(1000, 250, 1); // room for one
  assert.equal(notice(m), '2 indicator panes hidden — not enough height');
  m.setSize(1000, 180, 1); // room for none
  assert.equal(m.layout().panes.length, 0);
  assert.equal(notice(m), '3 indicator panes hidden — not enough height');
  const at = texts(frame(m)).find((t) => t.text.includes('hidden'))!;
  assert.ok(at.y > 0 && at.y < m.layout().plotHeight && at.x < m.layout().plotWidth, 'the notice is inside the price plot');

  m.setSize(1000, 900, 1);
  assert.equal(notice(m), undefined, 'the notice goes away when the panes are back');
  m.setIndicators([{ type: 'ema', period: 20 }]);
  m.setSize(1000, 180, 1);
  assert.equal(notice(m), undefined, 'overlays on the price never trigger it');
  // more than three pane indicators: the cap of three is a documented limit, the notice counts only what height took away
  m.setSize(1000, 900, 1);
  m.setIndicators([{ type: 'rsi' }, { type: 'macd' }, { type: 'rsi', period: 7 }, { type: 'macd', fast: 5, slow: 10 }]);
  assert.equal(m.layout().panes.length, 3);
  assert.equal(notice(m), undefined);
});
