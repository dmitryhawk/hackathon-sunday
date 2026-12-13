// Drawings (level / trend / zone) and price indicators in the model: anchoring, hit-testing, values, caching, replay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BarStore } from '../../src/core/bar-store.ts';
import { ChartModel } from '../../src/core/chart-model.ts';
import { bollinger, ema, sma } from '../../src/core/indicators.ts';
import type { Scene } from '../../src/core/scene.ts';
import type { Bar } from '../../src/core/types.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const bars = (n: number, step = 60): Bar[] =>
  Array.from({ length: n }, (_, i) => {
    const open = 100 + Math.sin(i / 7) * 5 + i * 0.01, close = 100 + Math.sin((i + 1) / 7) * 5 + (i + 1) * 0.01;
    return { time: T0 + i * step, open, close, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5 };
  });
function mount(n = 300, options: ConstructorParameters<typeof ChartModel>[0] = {}): ChartModel {
  const m = new ChartModel({ timeframe: '1m', ...options });
  m.setSize(1000, 500, 1);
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
/** x of a bar index and y of a price in the current view (y via the crosshair, i.e. public API only). */
const xOf = (m: ChartModel, index: number) => m.layout().plotWidth - (m.getViewport().right - index) * m.getViewport().spacing;
function yOf(m: ChartModel, price: number): number {
  frame(m);
  const { plotHeight } = m.layout();
  let lo = -5000, hi = plotHeight + 5000; // also resolves prices that are off the scale
  m.setCrosshair({ x: 100, y: 0 }); const top = m.crosshairInfo()!.price;
  m.setCrosshair({ x: 100, y: plotHeight }); const bottom = m.crosshairInfo()!.price;
  m.setCrosshair(null);
  void lo; void hi;
  return ((top - price) / (top - bottom)) * plotHeight;
}
const texts = (s: Scene) => s.commands.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text);
const draw = (m: ChartModel, type: 'trend' | 'zone', x1: number, y1: number, x2: number, y2: number) => {
  assert.ok(m.beginDrawing(type, x1, y1));
  m.moveDrawing(x2, y2);
  const d = m.endDrawing();
  assert.ok(d);
  return d;
};

// ---------------------------------------------------------------------------------------- drawings

test('drawings are anchored to time and price: pan, zoom, resize and a manual price scale do not change them', () => {
  const m = mount();
  const trend = draw(m, 'trend', 300, 150, 600, 300);
  const zone = draw(m, 'zone', 400, 100, 500, 200);
  const level = m.addLevelAt(250)!;
  frame(m);
  const stored = m.getDrawings();
  assert.deepEqual(stored.map((d) => d.type), ['trend', 'zone', 'level']);
  assert.equal(trend.fromTime, m.store.time(Math.round(m.getViewport().right - (m.layout().plotWidth - 300) / m.getViewport().spacing)));
  near(yOf(m, trend.fromPrice), 150, 0.01);
  near(yOf(m, level.fromPrice), 250, 0.01);

  const check = (label: string) => {
    frame(m);
    assert.deepEqual(m.getDrawings(), stored, `${label}: stored anchors unchanged`);
    // and each one is found exactly where its bars and prices are now
    const i1 = m.store.lowerBound(trend.fromTime), i2 = m.store.lowerBound(trend.toTime);
    const mid = { x: (xOf(m, i1) + xOf(m, i2)) / 2, y: (yOf(m, trend.fromPrice) + yOf(m, trend.toPrice)) / 2 };
    assert.equal(m.drawingAt(mid.x, mid.y)?.id, trend.id, `${label}: trend under its midpoint`);
    const zx = (xOf(m, m.store.lowerBound(zone.fromTime)) + xOf(m, m.store.lowerBound(zone.toTime))) / 2;
    const zy = (yOf(m, zone.fromPrice) + yOf(m, zone.toPrice)) / 2;
    assert.ok([zone.id, trend.id].includes(m.drawingAt(zx, zy)!.id), `${label}: zone under its centre`);
  };
  check('initial');
  m.panBy(137); check('pan');
  m.zoomAt(500, 1.6); check('zoom in');
  m.zoomAt(200, 0.5); check('zoom out');
  m.setSize(700, 380, 2); check('resize');
  m.scalePriceBy(1.8, 100); check('manual price scale');
  m.panPriceBy(40); check('vertical pan');
  m.resetPriceScale(); m.scrollToLive(); check('reset');
});

test('drawings survive a timeframe switch and stay on the same moments in time', () => {
  const m = mount(600);
  m.panBy(600);
  frame(m);
  const trend = draw(m, 'trend', 300, 150, 600, 300);
  const before = m.getDrawings();
  const five: Bar[] = [];
  for (let i = 0; i < 120; i++) five.push({ time: T0 + i * 300, open: 100, high: 106, low: 94, close: 101 });
  m.setData(five, { timeframe: '5m' });
  frame(m);
  assert.deepEqual(m.getDrawings(), before);
  // on 5m bars each end lands on the bar at (or right after) its time: within one bar of where the time really is
  for (const t of [trend.fromTime, trend.toTime]) {
    const i = m.store.lowerBound(t);
    assert.ok(m.store.time(i) - t >= 0 && m.store.time(i) - t < 300, `end at ${t} is drawn on the bar ${m.store.time(i) - t}s later`);
  }
  m.setData(bars(100).map((b) => ({ ...b, open: 2500, high: 2501, low: 2499, close: 2500 })));
  assert.deepEqual(m.getDrawings(), [], 'a new series drops them');
});

test('drawingAt: distance to a trend SEGMENT (not its infinite line), inside a zone, on a level; topmost first', () => {
  const m = mount();
  const trend = draw(m, 'trend', 300, 300, 500, 100); // rises to the right
  frame(m);
  const i1 = m.store.lowerBound(trend.fromTime), i2 = m.store.lowerBound(trend.toTime);
  const a = { x: xOf(m, i1), y: yOf(m, trend.fromPrice) }, b = { x: xOf(m, i2), y: yOf(m, trend.toPrice) };
  const along = (t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  for (const t of [0, 0.3, 0.5, 1]) assert.equal(m.drawingAt(along(t).x, along(t).y)?.id, trend.id, `on the segment at t=${t}`);
  assert.equal(m.drawingAt(along(0.5).x + 4, along(0.5).y + 4)?.id, trend.id, 'within the grab distance');
  assert.equal(m.drawingAt(along(0.5).x + 20, along(0.5).y + 20), null, 'well off the line');
  assert.equal(m.drawingAt(along(1.4).x, along(1.4).y), null, 'on the extension of the line beyond its end: not a hit');
  assert.equal(m.drawingAt(along(-0.4).x, along(-0.4).y), null);
  assert.equal(m.drawingAt(along(0.5).x + 20, along(0.5).y + 20, 40)?.id, trend.id, 'a larger slop (touch) reaches it');

  const zone = draw(m, 'zone', 600, 100, 700, 200);
  frame(m);
  assert.equal(m.drawingAt(650, 150)?.id, zone.id);
  assert.equal(m.drawingAt(720, 150), null);
  assert.equal(m.drawingAt(650, 230), null);

  const level = m.addLevelAt(150)!;
  frame(m);
  assert.equal(m.drawingAt(50, 152)?.id, level.id, 'a level is hit anywhere along its width');
  assert.equal(m.drawingAt(650, 150)?.id, level.id, 'the newest drawing is on top');
  assert.equal(m.drawingAt(50, 170), null);
  assert.equal(m.removeDrawing(level.id), true);
  assert.equal(m.removeDrawing(level.id), false);
  assert.equal(m.drawingAt(650, 150)?.id, zone.id);
});

test('a level shows the live distance to the last price and its price on the axis; off the scale it is not drawn', () => {
  const m = mount();
  const last = m.store.close(m.store.size - 1);
  const level = m.addLevelAt(yOf(m, last * 0.98))!;
  near(level.fromPrice, last * 0.98, 1e-6);
  const label = () => texts(frame(m)).find((t) => t.includes('from this level'));
  assert.equal(label(), 'price is +2.04% from this level');
  m.applyTick({ time: m.store.lastTime! + 5, price: level.fromPrice * 0.99 });
  assert.equal(label(), 'price is -1.00% from this level', 'the level stays, the number moves with the price');
  assert.equal(m.getDrawings()[0].fromPrice, level.fromPrice);

  // stretch the scale and move the level out of view: no line, no label
  m.scalePriceBy(0.05, 10);
  frame(m);
  const y = yOf(m, level.fromPrice);
  const { plotHeight } = m.layout();
  assert.ok(y > plotHeight + 50 || y < -50, `precondition: the level is far off the scale (y=${y.toFixed(0)})`);
  assert.equal(label(), undefined);
  assert.equal(m.drawingAt(300, plotHeight - 2), null);
  assert.equal(m.drawingAt(300, 2), null);
});

// Found while writing these tests, reported to the owner of src/core: an off-scale level within the grab distance of
// the plot edge is invisible but still catchable — a drag that starts at the very top or bottom moves it.
test('a level just outside the visible price range cannot be grabbed (it is not drawn there)', { todo: 'drawingAt() does not skip levels whose y is outside the plot' }, () => {
  const m = mount();
  const level = m.addLevelAt(100)!;
  m.scalePriceBy(1.0001, 0);
  frame(m);
  // put the level 3px above the top edge
  const top = yOf(m, level.fromPrice);
  m.panPriceBy(-(top + 3));
  frame(m);
  near(yOf(m, level.fromPrice), -3, 0.5);
  assert.ok(!texts(frame(m)).some((t) => t.includes('from this level')), 'precondition: it is not drawn');
  assert.equal(m.drawingAt(300, 1), null);
});

test('drawings: nothing to draw on an empty chart; a click-sized drag creates nothing; ids are unique; dispose clears', () => {
  const empty = mount(0);
  assert.equal(empty.addLevelAt(100), null);
  assert.equal(empty.beginDrawing('trend', 10, 10), false);
  assert.equal(empty.drawingAt(10, 10), null);
  const m = mount();
  assert.ok(m.beginDrawing('zone', 300, 200));
  assert.equal(m.endDrawing(), null, 'no movement');
  assert.equal(m.beginDrawing('level' as never, 300, 200), false, 'a level is placed by a click, not dragged out');
  m.moveDrawing(10, 10);
  assert.equal(m.endDrawing(), null);
  assert.ok(m.beginDrawing('trend', 300, 200));
  m.moveDrawing(400, 250);
  m.cancelDrawing();
  assert.equal(m.endDrawing(), null);
  const a = draw(m, 'trend', 100, 100, 200, 200), b = draw(m, 'zone', 100, 100, 200, 200), c = m.addLevelAt(50)!;
  assert.equal(new Set([a.id, b.id, c.id]).size, 3);
  m.moveLevelTo(a.id, 300); // not a level: ignored
  assert.deepEqual(m.getDrawings()[0], a);
  m.moveLevelTo(c.id, 300);
  near(yOf(m, m.getDrawings()[2].fromPrice), 300, 0.01);
  m.getDrawings()[0].fromPrice = -1; // a copy
  assert.equal(m.getDrawings()[0].fromPrice, a.fromPrice);
  m.setIndicators([{ type: 'sma', period: 5 }]);
  m.dispose();
  assert.deepEqual(m.getDrawings(), []);
  assert.deepEqual(m.getIndicators(), []);
});

// --------------------------------------------------------------------------------------- indicators

/** Segment end points (index → y) of the line drawn in `color`. */
function lineYs(m: ChartModel, color: string, nth = 0): Map<number, number> {
  const cmds = frame(m).commands.filter((c) => c.type === 'lines' && c.color === color) as { data: Float32Array; count: number }[];
  const out = new Map<number, number>();
  const cmd = cmds[nth];
  if (!cmd) return out;
  const { plotWidth } = m.layout();
  const vp = m.getViewport();
  for (let i = 0; i < cmd.count; i++) {
    out.set(Math.round(vp.right - (plotWidth - cmd.data[i * 4]) / vp.spacing), cmd.data[i * 4 + 1]);
    out.set(Math.round(vp.right - (plotWidth - cmd.data[i * 4 + 2]) / vp.spacing), cmd.data[i * 4 + 3]);
  }
  return out;
}

test('indicators: the lines in the scene are exactly sma / ema / bollinger of the store', () => {
  const m = mount();
  m.setIndicators([{ type: 'sma', period: 20, color: '#aa0101' }, { type: 'ema', period: 9, color: '#aa0202' }, { type: 'bollinger', period: 20, multiplier: 2.5, color: '#aa0303' }]);
  frame(m);
  const expected: [string, number, Float64Array][] = [
    ['#aa0101', 0, sma(m.store, 20)], ['#aa0202', 0, ema(m.store, 9)],
    ['#aa0303', 0, bollinger(m.store, 20, 2.5).middle], ['#aa0303', 1, bollinger(m.store, 20, 2.5).upper], ['#aa0303', 2, bollinger(m.store, 20, 2.5).lower],
  ];
  const range = m.visibleRangeInfo()!;
  for (const [color, nth, values] of expected) {
    const ys = lineYs(m, color, nth);
    assert.ok(ys.size >= range.toIndex - range.fromIndex, `${color}#${nth}: one point per visible bar`);
    for (const [index, y] of ys) near(y, yOf(m, values[index]), 0.01, `${color}#${nth} at bar ${index}`);
  }
  const info = m.getIndicators();
  assert.deepEqual(info.map((i) => i.label), ['SMA 20', 'EMA 9', 'BB 20']);
  assert.deepEqual(info.map((i) => i.color), ['#aa0101', '#aa0202', '#aa0303']);
  near(info[0].values[0], sma(m.store, 20)[range.toIndex], 1e-12);
  assert.equal(info[2].values.length, 3);
  near(info[2].values[1], bollinger(m.store, 20, 2.5).upper[range.toIndex], 1e-9);
  // the legend names them
  const legend = texts(m.buildOverlayScene()).join(' | ');
  for (const label of ['SMA 20', 'EMA 9', 'BB 20']) assert.ok(legend.includes(label), `legend has ${label}: ${legend}`);
});

test('indicators are recomputed only when the data changes — not on pan, zoom, resize or crosshair moves', () => {
  let closeReads = 0;
  const m = mount();
  const original = m.store.close.bind(m.store);
  m.store.close = (i: number) => { closeReads++; return original(i); };
  m.setIndicators([{ type: 'sma', period: 20 }, { type: 'bollinger', period: 20 }]);
  frame(m);
  // count only the reads a full recompute makes: one pass per indicator is ≥ store.size reads
  const full = m.store.size;
  const reads = (action: () => void) => { closeReads = 0; action(); frame(m); m.buildOverlayScene(); return closeReads; };
  assert.ok(reads(() => m.setIndicators([{ type: 'sma', period: 20 }, { type: 'bollinger', period: 20 }])) >= 2 * full, 'setIndicators computes');
  for (const [label, action] of [['pan', () => m.panBy(50)], ['zoom', () => m.zoomAt(300, 1.3)], ['resize', () => m.setSize(900, 450, 1)], ['crosshair', () => m.setCrosshair({ x: 200, y: 200 })], ['getIndicators', () => void m.getIndicators()], ['price scale', () => m.scalePriceBy(1.2)]] as const) {
    assert.ok(reads(action) < full, `${label}: no recompute (${closeReads} close reads for ${full} bars)`);
  }
  assert.ok(reads(() => m.applyTick({ time: m.store.lastTime! + 61, price: 101 })) >= 2 * full, 'a new bar recomputes');
  assert.ok(reads(() => m.applyTick({ time: m.store.lastTime! + 1, price: 105 })) >= 2 * full, 'a tick that moves the close recomputes');
  assert.ok(reads(() => m.applyTick({ time: m.store.lastTime! + 1, price: 105 })) < full, 'a duplicate tick changes nothing → no recompute');
});

test('indicators follow the data: the last value moves with a tick and a new bar extends the line', () => {
  const m = mount(100);
  m.setIndicators([{ type: 'sma', period: 5 }, { type: 'ema', period: 5 }]);
  m.scrollToLive();
  frame(m);
  const before = m.getIndicators().map((i) => i.values[0]);
  near(before[0], sma(m.store, 5)[99], 1e-12);
  m.applyTick({ time: m.store.lastTime! + 10, price: m.store.close(99) + 10 }); // same bar, close +10
  frame(m);
  const after = m.getIndicators().map((i) => i.values[0]);
  near(after[0], before[0] + 10 / 5, 1e-9, 'SMA 5 moves by a fifth of the price change');
  near(after[1], ema(m.store, 5)[99], 1e-12);
  assert.ok(after[1] > before[1]);
  m.applyTick({ time: m.store.lastTime! + 60, price: 150 });
  frame(m);
  assert.equal(m.store.size, 101);
  near(m.getIndicators()[0].values[0], sma(m.store, 5)[100], 1e-12);
});

test('indicators in replay are computed from the revealed bars only — an average never sees the future', () => {
  const m = mount(300);
  // make the hidden future very different, so any leak would show
  m.mergeBars(bars(300).slice(200).map((b) => ({ ...b, open: 900, high: 905, low: 895, close: 900 })));
  m.setIndicators([{ type: 'sma', period: 20 }, { type: 'ema', period: 20 }, { type: 'bollinger', period: 20 }]);
  m.startReplay(T0 + 200 * 60);
  frame(m);
  const truncated = new BarStore();
  const check = (shown: number) => {
    truncated.setAll(bars(300).slice(0, Math.min(shown, 200)).concat(shown > 200 ? bars(300).slice(200, shown).map((b) => ({ ...b, open: 900, high: 905, low: 895, close: 900 })) : []));
    assert.equal(m.data.size, shown);
    const info = m.getIndicators();
    near(info[0].values[0], sma(truncated, 20)[shown - 1], 1e-9, `SMA with ${shown} bars revealed`);
    near(info[1].values[0], ema(truncated, 20)[shown - 1], 1e-9, `EMA with ${shown} bars revealed`);
    near(info[2].values[1], bollinger(truncated, 20).upper[shown - 1], 1e-9, `upper band with ${shown} bars revealed`);
  };
  check(200);
  assert.ok(m.getIndicators()[0].values[0] < 200, 'no trace of the 900-priced future');
  m.stepReplay(1); frame(m); check(201);
  assert.ok(m.getIndicators()[0].values[0] > 130, 'the revealed bar now counts');
  m.stepReplay(5); frame(m); check(206);
  m.stopReplay(); frame(m);
  near(m.getIndicators()[0].values[0], sma(m.store, 20)[m.visibleRangeInfo()!.toIndex], 1e-9, 'back on the full series');
});

test('indicators: period longer than the data → no line, no crash; garbage specs are dropped; at most 12', () => {
  const m = mount(10);
  m.setIndicators([{ type: 'sma', period: 50, color: '#bb0101' }, { type: 'bollinger', period: 50, color: '#bb0202' }]);
  const scene = frame(m);
  assert.equal(scene.commands.filter((c) => c.type === 'lines' && (c.color === '#bb0101' || c.color === '#bb0202') && c.count > 0).length, 0);
  assert.ok(m.getIndicators().every((i) => i.values.every(Number.isNaN)));
  assert.doesNotThrow(() => m.buildOverlayScene());
  assert.ok(!texts(m.buildOverlayScene()).some((t) => /NaN|undefined/.test(t)), 'the legend does not print NaN');

  const garbage = [null, undefined, 5, 'sma', {}, { type: 'rsi', period: 14 }, { type: 'sma' }, { type: 'sma', period: 0 }, { type: 'sma', period: -3 }, { type: 'ema', period: NaN }, { type: 'ema', period: '9' }, { type: 'bollinger', period: Infinity }] as never[];
  assert.doesNotThrow(() => m.setIndicators(garbage));
  assert.deepEqual(m.getIndicators(), []);
  assert.doesNotThrow(() => m.setIndicators(null as never));
  assert.doesNotThrow(() => m.setIndicators('x' as never));
  m.setIndicators([...garbage, { type: 'sma', period: 2.6 }, { type: 'bollinger', period: 3, multiplier: NaN }]);
  assert.deepEqual(m.getIndicators().map((i) => i.label), ['SMA 3', 'BB 3'], 'valid ones survive; a fractional period is rounded');
  assert.doesNotThrow(() => frame(m));

  m.setIndicators(Array.from({ length: 30 }, (_, i) => ({ type: 'sma' as const, period: i + 2 })));
  assert.equal(m.getIndicators().length, 12);
  m.setIndicators([]);
  assert.deepEqual(m.getIndicators(), []);
  const empty = mount(0);
  empty.setIndicators([{ type: 'ema', period: 5 }]);
  assert.doesNotThrow(() => { frame(empty); empty.buildOverlayScene(); });
  assert.equal(empty.applyTick({ time: T0, price: 5 }), 'appended');
  assert.doesNotThrow(() => frame(empty));
});

test('indicators keep working across setData, a timeframe switch and maxBars trimming', () => {
  const m = mount(200, { maxBars: 200 });
  m.setIndicators([{ type: 'sma', period: 10 }]);
  frame(m);
  for (let i = 0; i < 50; i++) m.applyTick({ time: T0 + (200 + i) * 60, price: 100 + i });
  frame(m);
  assert.equal(m.store.size, 200);
  near(m.getIndicators()[0].values[0], sma(m.store, 10)[199], 1e-9, 'after the oldest bars were trimmed');
  m.setData(bars(40, 300), { timeframe: '5m' }); // fewer bars than before: a longer cached array must not leak old values
  frame(m);
  assert.equal(m.getIndicators().length, 1, 'indicators are a view setting: they survive new data');
  near(m.getIndicators()[0].values[0], sma(m.store, 10)[39], 1e-9);
  const ys = lineYs(m, m.getIndicators()[0].color);
  assert.ok([...ys.keys()].every((i) => i >= 9 && i <= 39), 'the line covers exactly the bars that have a value');
  m.setData([]);
  assert.doesNotThrow(() => frame(m));
});
