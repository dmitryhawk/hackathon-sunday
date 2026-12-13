// Series types (candles / line / area) and bar markers, in plain Node; plus the polygon primitive in the SVG renderer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChartModel } from '../../src/core/chart-model.ts';
import type { Marker } from '../../src/core/chart-model.ts';
import { SceneBuilder } from '../../src/core/scene.ts';
import type { Scene } from '../../src/core/scene.ts';
import { renderSceneToSVG } from '../../src/render/svg-renderer.ts';
import type { Bar } from '../../src/core/types.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const bars = (n: number, skip: (i: number) => boolean = () => false): Bar[] =>
  Array.from({ length: n }, (_, i) => {
    const open = 100 + Math.sin(i / 6) * 8, close = 100 + Math.sin((i + 1) / 6) * 8;
    return { time: T0 + i * 60, open, close, high: Math.max(open, close) + 2, low: Math.min(open, close) - 2 };
  }).filter((_, i) => !skip(i));

function mount(n = 100, options: ConstructorParameters<typeof ChartModel>[0] = {}, data: Bar[] = bars(n)): ChartModel {
  const m = new ChartModel({ timeframe: '1m', ...options });
  m.setSize(1200, 500, 1);
  if (data.length) m.setData(data);
  frame(m);
  return m;
}
function frame(m: ChartModel): Scene {
  let s = m.buildMainScene();
  for (let i = 0; i < 4 && m.mainDirty; i++) s = m.buildMainScene();
  return s;
}
const visible = (m: ChartModel) => { const r = m.visibleRangeInfo()!; return r.toIndex - r.fromIndex + 1; };
const candleRects = (m: ChartModel, s: Scene) => s.commands.reduce((n, c) => n + (c.type === 'rects' && (c.color === m.theme.up || c.color === m.theme.down) ? c.count : 0), 0);
const seriesLine = (m: ChartModel, s: Scene) => s.commands.find((c) => c.type === 'lines' && c.color === m.theme.line) as { count: number; data: Float32Array } | undefined;
const polygons = (s: Scene) => s.commands.filter((c) => c.type === 'polygon') as { color: string; count: number; points: Float32Array }[];
const texts = (s: Scene) => s.commands.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text);
const finite = (s: Scene) => {
  for (const c of s.commands) {
    if (c.type === 'rects' || c.type === 'lines') for (let i = 0; i < c.count * 4; i++) assert.ok(Number.isFinite(c.data[i]), `${c.type} coordinate`);
    if (c.type === 'polygon') for (let i = 0; i < c.count * 2; i++) assert.ok(Number.isFinite(c.points[i]), 'polygon coordinate');
  }
};

// ------------------------------------------------------------------------------------- series types

test('series type: candles by default; line and area draw the closes instead of candles', () => {
  const m = mount(100);
  assert.equal(m.seriesType, 'candles');
  let scene = frame(m);
  assert.equal(candleRects(m, scene), visible(m) * 2);
  assert.equal(seriesLine(m, scene), undefined);
  assert.equal(polygons(scene).length, 0);

  m.setSeriesType('line');
  scene = frame(m);
  assert.equal(m.seriesType, 'line');
  assert.equal(candleRects(m, scene), 0, 'no candle rects in a line chart');
  assert.equal(seriesLine(m, scene)!.count, visible(m) - 1, 'N visible bars → N − 1 segments');
  assert.equal(polygons(scene).length, 0);

  m.setSeriesType('area');
  scene = frame(m);
  assert.equal(candleRects(m, scene), 0);
  assert.equal(seriesLine(m, scene)!.count, visible(m) - 1);
  const fill = polygons(scene).filter((p) => p.color === m.theme.areaFill);
  assert.equal(fill.length, 1);
  assert.equal(fill[0].count, visible(m) + 2, 'N closes + two corners on the bottom of the plot');
  const { plotHeight } = m.layout();
  const n = visible(m);
  assert.equal(fill[0].points[n * 2 + 1], plotHeight);
  assert.equal(fill[0].points[n * 2 + 3], plotHeight);
  assert.equal(fill[0].points[n * 2], fill[0].points[(n - 1) * 2], 'drops straight down from the last close');
  assert.equal(fill[0].points[n * 2 + 2], fill[0].points[0], 'and comes back up under the first one');
  finite(scene);
});

test('series type: the line passes through the closes, segment by segment', () => {
  const m = mount(60, { seriesType: 'line' });
  const scene = frame(m);
  const line = seriesLine(m, scene)!;
  // read two price levels through the crosshair to recover the y → price mapping
  const { plotHeight } = m.layout();
  m.setCrosshair({ x: 100, y: 0 });
  const top = m.crosshairInfo()!.price;
  m.setCrosshair({ x: 100, y: plotHeight });
  const bottom = m.crosshairInfo()!.price;
  m.setCrosshair(null);
  const priceAtY = (y: number) => top + ((bottom - top) * y) / plotHeight;
  const from = m.visibleRangeInfo()!.fromIndex;
  for (let i = 0; i < line.count; i++) {
    const a = m.store.close(from + i), b = m.store.close(from + i + 1);
    assert.ok(Math.abs(priceAtY(line.data[i * 4 + 1]) - a) < 0.02, `segment ${i} starts at close ${a}`);
    assert.ok(Math.abs(priceAtY(line.data[i * 4 + 3]) - b) < 0.02, `segment ${i} ends at close ${b}`);
    assert.ok(line.data[i * 4 + 2] > line.data[i * 4], 'x increases');
  }
});

test('series type: switching touches neither the data, the viewport nor the other layers', () => {
  const m = mount(300);
  m.panBy(400);
  m.zoomAt(300, 1.5);
  m.setProfile(true);
  m.setHeat([{ time: T0 + 200 * 60, price: 100, value: 3, side: 'up' }], { label: 'L', unit: 'u' });
  m.setMarkers([{ time: T0 + 250 * 60, text: 'M' }]);
  m.setCompare([{ id: 'X', bars: bars(300).map((b) => ({ ...b, close: b.close * 2 })) }]);
  m.beginMeasure(200, 100); m.moveMeasure(400, 250);
  assert.ok(m.endMeasure());
  frame(m);
  const snapshot = () => ({
    vp: m.getViewport(), size: m.store.size, version: m.store.version, range: m.visibleRangeInfo(), profile: m.profileEnabled, heat: m.heatCount,
    markers: m.getMarkers(), measures: m.getMeasures(), compare: m.getCompare(), auto: m.autoScale, exported: m.exportData({ range: 'all' }),
  });
  const before = snapshot();
  for (const type of ['line', 'area', 'candles', 'area'] as const) {
    m.setSeriesType(type);
    frame(m);
    assert.deepEqual(snapshot(), before, `after switching to ${type}`);
  }
  // an unknown type and the current type are no-ops (no redraw requested)
  frame(m);
  m.setSeriesType('bars' as never);
  m.setSeriesType('area');
  assert.equal(m.mainDirty, false);
  assert.equal(m.seriesType, 'area');
  assert.equal(new ChartModel({ seriesType: 'nonsense' as never }).seriesType, 'candles');
});

test('series type: one bar and an empty store do not throw in any mode', () => {
  for (const type of ['candles', 'line', 'area'] as const) {
    const empty = mount(0, { seriesType: type }, []);
    assert.ok(texts(frame(empty)).includes('No data'));
    empty.buildOverlayScene();

    const one = mount(1, { seriesType: type });
    const scene = frame(one);
    finite(scene);
    if (type !== 'candles') {
      assert.equal(seriesLine(one, scene)!.count, 1, 'a single point is drawn as a short dash');
      assert.equal(polygons(scene).filter((p) => p.color === one.theme.areaFill).length, 0, 'no fill under a single point');
    }
    one.setCrosshair({ x: 600, y: 200 });
    one.buildOverlayScene();
    assert.equal(one.applyTick({ time: T0 + 60, price: 101 }), 'appended');
    finite(frame(one));
  }
});

// ------------------------------------------------------------------------------------------ markers

test('markers: kept sorted by time; getMarkers returns copies; null and [] remove them', () => {
  const m = mount(100);
  m.setMarkers([{ time: T0 + 50 * 60, text: 'b' }, { time: T0 + 10 * 60, text: 'a' }, { time: T0 + 90 * 60, text: 'c' }]);
  assert.deepEqual(m.getMarkers().map((x) => x.text), ['a', 'b', 'c']);
  m.addMarkers([{ time: T0 + 30 * 60, text: 'ab' }, { time: T0 + 5 * 60, text: 'first' }]);
  assert.deepEqual(m.getMarkers().map((x) => x.text), ['first', 'a', 'ab', 'b', 'c']);
  const copy = m.getMarkers();
  copy[0].text = 'changed';
  copy.pop();
  assert.equal(m.getMarkers()[0].text, 'first');
  assert.equal(m.getMarkers().length, 5);
  m.setMarkers(null);
  assert.deepEqual(m.getMarkers(), []);
  m.setMarkers([{ time: T0 }]);
  m.setMarkers([]);
  assert.deepEqual(m.getMarkers(), []);
});

test('markers: addMarkers with an existing id replaces that marker (and moves it if its time changed)', () => {
  const m = mount(100);
  m.setMarkers([{ id: 'order-1', time: T0 + 10 * 60, text: 'buy' }, { time: T0 + 20 * 60, text: 'x' }]);
  m.addMarkers([{ id: 'order-1', time: T0 + 40 * 60, text: 'buy (filled)' }]);
  assert.deepEqual(m.getMarkers().map((x) => [x.id, x.text, (x.time - T0) / 60]), [[undefined, 'x', 20], ['order-1', 'buy (filled)', 40]]);
  m.addMarkers([{ time: T0 + 20 * 60, text: 'x' }]); // no id → always added
  assert.equal(m.getMarkers().length, 3);
  m.addMarkers([{ id: 'order-2', time: T0 + 1 }, { id: 'order-2', time: T0 + 2 }]); // the same id twice in one call
  assert.equal(m.getMarkers().filter((x) => x.id === 'order-2').length, 1);
});

test('markers: garbage is dropped, never thrown on', () => {
  const m = mount(100);
  const garbage = [null, undefined, 5, 'x', {}, { time: NaN }, { time: 'now' }, { time: Infinity }, { time: T0, position: 'price' }, { time: T0, position: 'price', price: NaN }] as never[];
  assert.doesNotThrow(() => m.setMarkers(garbage));
  assert.deepEqual(m.getMarkers(), []);
  assert.doesNotThrow(() => m.addMarkers(garbage));
  assert.doesNotThrow(() => m.addMarkers(null as never));
  assert.doesNotThrow(() => m.setMarkers('markers' as never));
  assert.deepEqual(m.getMarkers(), []);
  m.setMarkers([...garbage, { time: T0 + 60, position: 'price', price: 100 }, { time: T0 + 120, position: 'sideways' as never, shape: 'star' as never }]);
  assert.equal(m.getMarkers().length, 2, 'a valid price marker is kept; an unknown position/shape falls back to defaults');
  finite(frame(m));
  frame(m);
  assert.doesNotThrow(() => m.buildOverlayScene());
});

test('markers: attached to their bar by time — exact, inside the bar, in a hole, before the data', () => {
  const m = mount(100, {}, bars(100, (i) => i >= 40 && i < 45)); // bars 40…44 are missing
  const at = (minute: number, seconds = 0): Marker => ({ time: T0 + minute * 60 + seconds, text: `m${minute}:${seconds}` });
  m.setMarkers([at(10), at(10, 59), at(11), at(42), at(44, 59), at(45), at(-5)]);
  const index = (minute: number) => m.store.indexOf(T0 + minute * 60);
  assert.deepEqual(m.markersAt(index(10)).map((x) => x.text), ['m10:0', 'm10:59'], 'a time inside the bar belongs to that bar');
  assert.deepEqual(m.markersAt(index(11)).map((x) => x.text), ['m11:0']);
  assert.deepEqual(m.markersAt(index(39)).map((x) => x.text), ['m42:0', 'm44:59'], 'a marker in a hole hangs on the last bar before it');
  assert.deepEqual(m.markersAt(index(45)).map((x) => x.text), ['m45:0']);
  assert.deepEqual(m.markersAt(index(12)), []);
  assert.deepEqual(m.markersAt(-1), []);
  assert.deepEqual(m.markersAt(9999), []);
  // drawn once each; the one before the first bar has no bar to hang on and is not drawn
  const drawn = texts(frame(m)).filter((t) => /^m-?\d+:\d+$/.test(t));
  assert.deepEqual(drawn.sort(), ['m10:0', 'm10:59', 'm11:0', 'm42:0', 'm44:59', 'm45:0'].sort());
});

test('markers: above sits over the high, below under the low, price at its price; in a line chart they hang on the close', () => {
  const data = bars(100);
  const m = mount(100, {}, data);
  const t = T0 + 60 * 60;
  const i = m.store.indexOf(t);
  m.setMarkers([
    { time: t, position: 'above', shape: 'square', color: '#010101' },
    { time: t, position: 'below', shape: 'square', color: '#020202' },
    { time: t, position: 'price', price: m.store.close(i), shape: 'square', color: '#030303' },
  ]);
  const { plotHeight } = m.layout();
  const yOf = (scene: Scene, color: string) => { const c = scene.commands.find((x) => x.type === 'rects' && x.color === color) as { data: Float32Array }; return c.data[1] + c.data[3] / 2; };
  const priceY = (price: number) => { // via the crosshair: find y whose price matches
    let lo = 0, hi = plotHeight;
    for (let k = 0; k < 40; k++) { const mid = (lo + hi) / 2; m.setCrosshair({ x: 100, y: mid }); if (m.crosshairInfo()!.price > price) lo = mid; else hi = mid; }
    m.setCrosshair(null);
    return (lo + hi) / 2;
  };
  let scene = frame(m);
  assert.ok(yOf(scene, '#010101') < priceY(m.store.high(i)), 'above: over the high');
  assert.ok(yOf(scene, '#020202') > priceY(m.store.low(i)), 'below: under the low');
  assert.ok(Math.abs(yOf(scene, '#030303') - priceY(m.store.close(i))) < 1, 'price: exactly at the price');
  const candleGapAbove = priceY(m.store.high(i)) - yOf(scene, '#010101');

  m.setSeriesType('line');
  scene = frame(m);
  const lineGapAbove = priceY(m.store.close(i)) - yOf(scene, '#010101');
  assert.ok(Math.abs(lineGapAbove - candleGapAbove) < 1.5, 'the same clearance, measured from the close instead of the high');
  assert.ok(yOf(scene, '#020202') > priceY(m.store.close(i)));
  assert.ok(yOf(scene, '#020202') < priceY(m.store.low(i)) + 20, 'and no longer pushed out by a wick that is not drawn');
});

test('markers: several on one bar stack outwards instead of covering each other; default shapes and colours', () => {
  const m = mount(100);
  const t = T0 + 70 * 60;
  m.setMarkers([
    { time: t, position: 'above', shape: 'square', color: '#0a0a01' },
    { time: t + 5, position: 'above', shape: 'square', color: '#0a0a02' },
    { time: t + 9, position: 'above', shape: 'square', color: '#0a0a03', text: 'third' },
    { time: t, position: 'below', shape: 'square', color: '#0b0b01' },
    { time: t + 1, position: 'below', shape: 'square', color: '#0b0b02' },
  ]);
  const scene = frame(m);
  const y = (color: string) => (scene.commands.find((x) => x.type === 'rects' && x.color === color) as { data: Float32Array }).data[1];
  const size = (scene.commands.find((x) => x.type === 'rects' && x.color === '#0a0a01') as { data: Float32Array }).data[3];
  assert.ok(y('#0a0a02') <= y('#0a0a01') - size, 'second "above" is further up');
  assert.ok(y('#0a0a03') <= y('#0a0a02') - size, 'third is further still');
  assert.ok(y('#0b0b02') >= y('#0b0b01') + size, 'second "below" is further down');
  assert.ok(texts(scene).includes('third'));

  // defaults: above → a down arrow in the down colour, below → an up arrow in the up colour, price → a circle
  m.setMarkers([{ time: t }, { time: t, position: 'below' }, { time: t, position: 'price', price: m.store.close(m.store.indexOf(t)) }]);
  const shapes = polygons(frame(m));
  assert.deepEqual(shapes.map((p) => [p.color, p.count]).sort(), [[m.theme.down, 3], [m.theme.up, 3], [m.theme.provisional, 12]].sort());
});

test('markers in replay: nothing from the hidden future is drawn or reported', () => {
  const m = mount(100);
  m.setMarkers([{ time: T0 + 30 * 60, text: 'past' }, { time: T0 + 60 * 60, text: 'at-cutoff' }, { time: T0 + 80 * 60, text: 'future' }]);
  m.startReplay(T0 + 60 * 60);
  let drawn = texts(frame(m));
  assert.ok(drawn.includes('past'));
  assert.ok(!drawn.includes('at-cutoff') && !drawn.includes('future'));
  const last = m.data.size - 1;
  assert.deepEqual(m.markersAt(last).map((x) => x.text), [], 'the last visible bar (minute 59) has none');
  m.stepReplay(1); // minute 60 is revealed
  drawn = texts(frame(m));
  assert.ok(drawn.includes('at-cutoff') && !drawn.includes('future'));
  assert.deepEqual(m.markersAt(m.data.size - 1).map((x) => x.text), ['at-cutoff']);
  m.stepReplay(25);
  assert.ok(texts(frame(m)).includes('future'));
  m.stopReplay();
  assert.equal(m.getMarkers().length, 3, 'replay never removes markers, it only hides them');
});

test('markers in replay: a marker later in the bar that is still forming stays hidden until its moment', () => {
  const five = new ChartModel({ timeframe: '5m' });
  five.setSize(1200, 500, 1);
  five.setData(Array.from({ length: 40 }, (_, i) => ({ time: T0 + i * 300, open: 100, high: 101, low: 99, close: 100 })));
  five.setMarkers([{ time: T0 + 30 * 300 + 60, text: 'minute-1' }, { time: T0 + 30 * 300 + 240, text: 'minute-4' }]);
  five.startReplay(T0 + 30 * 300, { fineBars: Array.from({ length: 10 }, (_, i) => ({ time: T0 + 30 * 300 + i * 60, open: 100, high: 101, low: 99, close: 100 })) });
  five.stepReplay(2); // two minutes into the candle
  const names = () => five.markersAt(five.data.size - 1).map((x) => x.text);
  assert.deepEqual(names(), ['minute-1']);
  assert.ok(!texts(frame(five)).includes('minute-4'));
  five.stepReplay(3);
  assert.deepEqual(names(), ['minute-1', 'minute-4']);
});

test('markers: bounded at 5000 (oldest dropped); dispose() clears them', () => {
  const m = mount(100);
  for (let k = 0; k < 6; k++) m.addMarkers(Array.from({ length: 1000 }, (_, i) => ({ time: T0 + k * 1000 + i })));
  assert.equal(m.getMarkers().length, 5000);
  assert.equal(m.getMarkers()[0].time, T0 + 1000, 'the oldest thousand were dropped');
  m.dispose();
  assert.deepEqual(m.getMarkers(), []);
  assert.equal(m.store.size, 0);
});

test('markers: tooltip appears in the overlay only for the bar under the crosshair', () => {
  const m = mount(100);
  const t = T0 + 70 * 60;
  m.setMarkers([{ time: t, text: 'B', tooltip: 'Bought 0.5 BTC @ 100.2' }, { time: t + 10, text: 'note only' }, { time: T0 + 20 * 60, tooltip: 'far away' }]);
  frame(m);
  const overlay = () => texts(m.buildOverlayScene());
  assert.ok(!overlay().some((x) => x.includes('Bought')), 'no crosshair → no tooltip');
  const { plotWidth } = m.layout();
  const vp = m.getViewport();
  const x = plotWidth - (vp.right - m.store.indexOf(t)) * vp.spacing;
  m.setCrosshair({ x, y: 200 });
  let shown = overlay();
  assert.ok(shown.includes('Bought 0.5 BTC @ 100.2'));
  assert.ok(shown.includes('note only'), 'a marker without a tooltip shows its text');
  assert.ok(!shown.includes('far away'));
  m.setCrosshair({ x: x - 5 * vp.spacing, y: 200 });
  shown = overlay();
  assert.ok(!shown.some((s) => s.includes('Bought') || s === 'note only'));
  m.setCrosshair(null);
  assert.ok(!overlay().some((s) => s.includes('Bought')));
});

test('markers follow their bar through pan, zoom and a timeframe switch', () => {
  const m = mount(300);
  const t = T0 + 200 * 60;
  m.setMarkers([{ time: t, shape: 'square', color: '#0c0c0c' }]);
  const markerX = () => { const c = frame(m).commands.find((x) => x.type === 'rects' && x.color === '#0c0c0c') as { data: Float32Array }; return c.data[0] + c.data[2] / 2; };
  const barX = () => m.layout().plotWidth - (m.getViewport().right - m.store.lowerBound(t)) * m.getViewport().spacing;
  assert.ok(Math.abs(markerX() - barX()) < 0.01);
  m.panBy(123);
  assert.ok(Math.abs(markerX() - barX()) < 0.01);
  m.zoomAt(500, 1.7);
  assert.ok(Math.abs(markerX() - barX()) < 0.01);
  // 5-minute bars: the marker at minute 200 lands on the bar that opens at minute 200
  const five: Bar[] = [];
  for (let i = 0; i < 60; i++) five.push({ time: T0 + i * 300, open: 100, high: 104, low: 96, close: 101 });
  m.setData(five, { timeframe: '5m' });
  m.fitContent();
  assert.deepEqual(m.markersAt(m.store.indexOf(T0 + 200 * 60)).length, 1);
  assert.ok(Math.abs(markerX() - barX()) < 0.01);
});

// --------------------------------------------------------------------------------- polygon in SVG

test('SVG renderer: a polygon becomes one closed path; degenerate and non-finite input is safe', () => {
  const b = new SceneBuilder();
  b.begin(100, 100);
  b.polygon('#ff0000', new Float32Array([10, 10, 50, 10, 30.126, 40]), 3);
  b.polygon('rgba(1,2,3,0.5)"><script>', new Float32Array([0, 0, NaN, Infinity, 5, 5, 9, 9]), 4);
  b.polygon('#00ff00', new Float32Array([1, 1, 2, 2]), 2); // fewer than 3 vertices: not a polygon
  b.polygon('#0000ff', new Float32Array([0, 0, 10, 0, 10, 10, 0, 10, 99, 99]), 4); // only `count` vertices are used
  const svg = renderSceneToSVG(b.end());
  assert.ok(svg.includes('<path fill="#ff0000" d="M10 10L50 10L30.13 40z"/>'));
  assert.ok(!/NaN|Infinity/.test(svg));
  assert.ok(!svg.includes('<script>'), 'the colour string cannot inject markup');
  assert.ok(!svg.includes('#00ff00'));
  assert.ok(svg.includes('<path fill="#0000ff" d="M0 0L10 0L10 10L0 10z"/>'));
});

test('SVG renderer: an area chart with markers renders headlessly to well-formed markup', () => {
  const m = mount(200, { seriesType: 'area', title: 'Area' });
  m.setMarkers([{ time: T0 + 150 * 60, position: 'below', text: 'Buy' }, { time: T0 + 180 * 60, text: 'Sell', tooltip: 'x' }, { time: T0 + 190 * 60, position: 'price', price: 100 }]);
  const svg = renderSceneToSVG([frame(m), m.buildOverlayScene()]);
  assert.ok(!/NaN|Infinity|undefined/.test(svg));
  assert.ok(svg.includes(`fill="${m.theme.areaFill}"`));
  assert.ok(svg.includes('>Buy</text>') && svg.includes('>Sell</text>'));
  const count = (needle: string) => svg.split(needle).length - 1;
  assert.equal(count('<g '), count('</g>'));
  assert.equal(count('<text'), count('</text>'));
  assert.ok(count('z"/>') >= 4, 'area fill + three marker shapes');
});
