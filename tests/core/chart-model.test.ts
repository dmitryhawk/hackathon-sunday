// ChartModel is plain logic: these tests run in Node with no DOM, canvas or timers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChartModel } from '../../src/core/chart-model.ts';
import { xToIndex } from '../../src/core/scales.ts';
import type { Scene } from '../../src/core/scene.ts';
import type { Bar, Timeframe } from '../../src/core/types.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400); // midnight UTC
const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);

function bars(count: number, step = 60, start = T0): Bar[] {
  return Array.from({ length: count }, (_, i) => {
    const open = 100 + Math.sin(i / 7) * 5, close = 100 + Math.sin((i + 1) / 7) * 5;
    return { time: start + i * step, open, close, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5 };
  });
}

function mount(count = 500, options: { timeframe?: Timeframe; width?: number; height?: number } = {}): ChartModel {
  const model = new ChartModel({ timeframe: options.timeframe ?? '1m' });
  model.setSize(options.width ?? 1000, options.height ?? 500, 1);
  if (count) model.setData(bars(count, options.timeframe === '5m' ? 300 : 60));
  settle(model);
  return model;
}

/** What the host does every frame: build until the model stops asking for another pass. */
function settle(model: ChartModel): Scene {
  let scene = model.buildMainScene();
  for (let i = 0; i < 4 && model.mainDirty; i++) scene = model.buildMainScene();
  return scene;
}

/** Time of the bar drawn under plot pixel x. */
function timeAt(model: ChartModel, x: number): number {
  const { plotWidth } = model.layout();
  const i = Math.round(xToIndex(model.getViewport(), plotWidth, x));
  return model.store.time(Math.max(0, Math.min(model.store.size - 1, i)));
}
const rightEdgeTime = (model: ChartModel) => timeAt(model, model.layout().plotWidth);

test('initial view follows the newest bar', () => {
  const model = mount(500);
  assert.equal(model.isAtLiveEdge(), true);
  const info = model.visibleRangeInfo()!;
  assert.equal(info.toIndex, 499);
  assert.equal(info.atLiveEdge, true);
  assert.equal(info.to, T0 + 499 * 60);
  assert.ok(info.barsBefore > 0 && info.barsBefore === info.fromIndex);
});

test('zoomAt keeps the bar under the cursor in place, in and out', () => {
  const model = mount(2000);
  model.panBy(3000);
  for (const x of [50, 400, 700]) {
    for (const factor of [1.3, 0.6, 2, 0.25]) {
      const { plotWidth } = model.layout();
      const before = xToIndex(model.getViewport(), plotWidth, x);
      model.zoomAt(x, factor);
      near(xToIndex(model.getViewport(), plotWidth, x), before, 1e-6);
    }
  }
});

test('panBy scrolls back into history and leaves the live edge', () => {
  const model = mount(500);
  const before = model.getViewport();
  model.panBy(400);
  const after = model.getViewport();
  near(after.right, before.right - 400 / before.spacing);
  assert.equal(after.spacing, before.spacing);
  assert.equal(model.isAtLiveEdge(), false);
  assert.equal(model.visibleRangeInfo()!.atLiveEdge, false);
  model.scrollToLive();
  assert.equal(model.isAtLiveEdge(), true);
});

test('the view cannot be dragged into empty space', () => {
  const model = mount(500);
  model.panBy(1e7);
  assert.ok(model.visibleRangeInfo(), 'far left: bars are still on screen');
  assert.ok(model.visibleRangeInfo()!.toIndex >= 5);
  model.panBy(-1e7);
  assert.ok(model.visibleRangeInfo(), 'far right: bars are still on screen');
  assert.ok(model.visibleRangeInfo()!.fromIndex <= 499);
  for (let i = 0; i < 40; i++) model.zoomAt(500, 0.5);
  assert.ok(model.visibleRangeInfo());
  for (let i = 0; i < 40; i++) model.zoomAt(500, 2);
  assert.ok(model.visibleRangeInfo());
});

test('no jump at the live edge: a new bar shifts the view by exactly one bar', () => {
  const model = mount(500);
  const before = model.getViewport();
  const lastX = (m: ChartModel) => m.layout().plotWidth - (m.getViewport().right - (m.store.size - 1)) * m.getViewport().spacing;
  const x0 = lastX(model);
  assert.equal(model.applyTick({ time: T0 + 500 * 60 + 3, price: 101 }), 'appended');
  assert.deepEqual(model.getViewport(), { spacing: before.spacing, right: before.right + 1 });
  near(lastX(model), x0); // the newest bar is drawn where the previous newest was
  // more ticks into the same bar do not move anything
  assert.equal(model.applyTick({ time: T0 + 500 * 60 + 9, price: 102 }), 'updated');
  assert.deepEqual(model.getViewport(), { spacing: before.spacing, right: before.right + 1 });
  assert.equal(model.applyBar({ time: T0 + 501 * 60, open: 1, high: 2, low: 1, close: 2 }), 'appended');
  near(model.getViewport().right, before.right + 2);
});

test('no jump while reading history: new live bars do not move the picture', () => {
  const model = mount(500);
  model.panBy(1500);
  const vp = model.getViewport();
  const edge = rightEdgeTime(model);
  for (let i = 0; i < 5; i++) model.applyTick({ time: T0 + (500 + i) * 60, price: 100 + i });
  assert.deepEqual(model.getViewport(), vp);
  assert.equal(rightEdgeTime(model), edge);
});

test('no jump while reading history: older history merged on the left keeps the same bars on screen', () => {
  const model = mount(500);
  model.panBy(2000);
  const edge = rightEdgeTime(model);
  const centre = timeAt(model, 400);
  const spacing = model.getViewport().spacing;
  const older = bars(300, 60, T0 - 300 * 60);
  assert.equal(model.mergeBars(older), 300);
  assert.equal(model.store.size, 800);
  assert.equal(rightEdgeTime(model), edge);
  assert.equal(timeAt(model, 400), centre);
  assert.equal(model.getViewport().spacing, spacing);
});

test('no jump while reading history: an out-of-order bar inserted on the left keeps the right edge', () => {
  const sparse = bars(500).filter((_, i) => i !== 100 && i !== 101); // two bars missing far to the left
  const model = new ChartModel({ timeframe: '1m' });
  model.setSize(1000, 500, 1);
  model.setData(sparse);
  model.panBy(800);
  const edge = rightEdgeTime(model);
  const right = model.getViewport().right;
  assert.equal(model.applyBar({ time: T0 + 100 * 60, open: 1, high: 2, low: 1, close: 2 }, 'backfill'), 'inserted');
  assert.equal(rightEdgeTime(model), edge);
  near(model.getViewport().right, right + 1);
  assert.equal(model.applyTick({ time: T0 + 101 * 60 + 5, price: 99 }), 'inserted'); // late tick fills the other hole
  assert.equal(rightEdgeTime(model), edge);
});

test('duplicates and garbage change nothing and request no redraw', () => {
  const model = mount(500);
  model.panBy(500);
  settle(model);
  const vp = model.getViewport();
  const version = model.store.version;
  assert.equal(model.applyBar(model.store.bar(250)!, 'history'), 'ignored'); // same bar from the same source
  assert.equal(model.applyTick({ time: NaN, price: 1 }), 'ignored');
  assert.equal(model.applyTick({ time: T0, price: Infinity }), 'ignored');
  assert.equal(model.mergeBars([]), 0);
  assert.equal(model.store.version, version);
  assert.deepEqual(model.getViewport(), vp);
  assert.equal(model.mainDirty, false);
});

test('timeframe switch keeps the moment in the centre of the screen', () => {
  const model = mount(3000); // 50 hours of 1m bars
  model.panBy(6000);
  const { plotWidth } = model.layout();
  const centre = timeAt(model, plotWidth / 2);
  const fiveMinute: Bar[] = [];
  for (let t = T0; t < T0 + 3000 * 60; t += 300) fiveMinute.push({ time: t, open: 100, high: 101, low: 99, close: 100 });
  model.setData(fiveMinute, { timeframe: '5m' });
  assert.equal(model.timeframe, '5m');
  const after = timeAt(model, plotWidth / 2);
  assert.ok(Math.abs(after - centre) <= 300, `centre moved by ${after - centre}s`);
  assert.equal(model.isAtLiveEdge(), false);
});

test('timeframe switch at the live edge stays at the live edge; plain setData resets to live', () => {
  const model = mount(1000);
  const fiveMinute = bars(200, 300);
  model.setData(fiveMinute, { timeframe: '5m' });
  assert.equal(model.isAtLiveEdge(), true);
  assert.equal(model.visibleRangeInfo()!.toIndex, 199);
  model.panBy(500);
  model.setData(bars(300));
  assert.equal(model.isAtLiveEdge(), true);
});

test('resize keeps the right edge; the left side gains or loses bars', () => {
  const model = mount(1000);
  model.panBy(900);
  const vp = model.getViewport();
  const edge = rightEdgeTime(model);
  const fromBefore = model.visibleRangeInfo()!.fromIndex;
  model.setSize(600, 300, 1);
  assert.deepEqual(model.getViewport(), vp);
  assert.equal(rightEdgeTime(model), edge);
  assert.ok(model.visibleRangeInfo()!.fromIndex > fromBefore);
  model.setSize(1600, 900, 2);
  assert.equal(rightEdgeTime(model), edge);
  assert.equal(model.pixelRatio, 2);
  // at the live edge a resize keeps following the newest bar
  model.scrollToLive();
  model.setSize(700, 400, 1);
  assert.equal(model.isAtLiveEdge(), true);
  assert.equal(model.visibleRangeInfo()!.toIndex, 999);
});

test('zero, tiny, negative and fractional sizes never throw and never produce NaN', () => {
  const model = mount(300);
  for (const [w, h] of [[0, 0], [1, 1], [30, 15], [39, 19], [41, 21], [-5, -5], [0, 500], [500, 0], [333.7, 222.2], [1000, 500]]) {
    model.setSize(w, h, 1);
    const main = settle(model);
    const overlay = model.buildOverlayScene();
    model.setCrosshair({ x: 5, y: 5 });
    model.buildOverlayScene();
    model.zoomAt(10, 1.1);
    model.panBy(3);
    for (const scene of [main, overlay]) {
      for (const cmd of scene.commands) {
        if (cmd.type === 'rects' || cmd.type === 'lines') {
          for (let i = 0; i < cmd.count * 4; i++) assert.ok(Number.isFinite(cmd.data[i]), `${cmd.type} has a non-finite coordinate at ${w}×${h}`);
        } else if (cmd.type === 'text') {
          assert.ok(Number.isFinite(cmd.x) && Number.isFinite(cmd.y) && !/NaN|undefined|Infinity/.test(cmd.text), `text "${cmd.text}" at ${w}×${h}`);
        }
      }
    }
    const vp = model.getViewport();
    assert.ok(Number.isFinite(vp.right) && Number.isFinite(vp.spacing));
  }
  assert.ok(model.visibleRangeInfo(), 'the chart recovers when it gets a real size again');
});

test('scene: one wick and one body per visible bar; bodies disappear when bars get too thin', () => {
  const model = mount(1000);
  const candleRects = (scene: Scene) =>
    scene.commands.reduce((n, c) => n + (c.type === 'rects' && (c.color === model.theme.up || c.color === model.theme.down) ? c.count : 0), 0);
  const visible = () => { const r = model.visibleRangeInfo()!; return r.toIndex - r.fromIndex + 1; };

  let scene = settle(model);
  assert.ok(model.getViewport().spacing >= 4);
  assert.equal(candleRects(scene), visible() * 2);

  model.setViewport({ spacing: 2, right: 800 });
  scene = settle(model);
  assert.equal(candleRects(scene), visible(), 'at 2px per bar only wicks are drawn');

  model.setViewport({ spacing: 0.5, right: 900 });
  scene = settle(model);
  assert.equal(candleRects(scene), visible());
  assert.ok(visible() > 1000 * 0.9, 'everything fits at 0.5px per bar');

  // Only the visible range is turned into draw commands, whatever the size of the store.
  model.setViewport({ spacing: 20, right: 500 });
  scene = settle(model);
  assert.ok(visible() < 60);
  assert.equal(candleRects(scene), visible() * 2);
});

test('scene: empty store says "No data"; data replaces the message', () => {
  const model = new ChartModel({ timeframe: '1m' });
  model.setSize(800, 400, 1);
  const texts = (scene: Scene) => scene.commands.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text);
  assert.ok(texts(settle(model)).includes('No data'));
  assert.equal(model.visibleRangeInfo(), null);
  assert.equal(model.crosshairInfo(), null);
  model.setData(bars(50));
  assert.ok(!texts(settle(model)).includes('No data'));
  model.clear();
  assert.ok(texts(settle(model)).includes('No data'));
  // first tick into an empty chart
  assert.equal(model.applyTick({ time: T0 + 5, price: 42 }), 'appended');
  assert.ok(!texts(settle(model)).includes('No data'));
  assert.equal(model.visibleRangeInfo()!.toIndex, 0);
});

test('scene is rebuilt only when something changed (dirty flags)', () => {
  const model = mount(500);
  settle(model);
  model.buildOverlayScene();
  assert.equal(model.mainDirty, false);
  model.setCrosshair({ x: 300, y: 200 });
  assert.equal(model.mainDirty, false, 'moving the crosshair does not invalidate candles');
  assert.equal(model.overlayDirty, true);
  model.buildOverlayScene();
  model.panBy(0);
  model.zoomAt(100, 1);
  assert.equal(model.mainDirty, false, 'a no-op pan/zoom requests nothing');
  model.panBy(10);
  assert.equal(model.mainDirty, true);
});

test('crosshair reports the bar and price under the pointer', () => {
  const model = mount(500);
  const { plotWidth, plotHeight } = model.layout();
  model.setCrosshair({ x: plotWidth / 2, y: plotHeight / 2 });
  const info = model.crosshairInfo()!;
  assert.equal(info.time, timeAt(model, plotWidth / 2));
  assert.deepEqual(info.bar, model.store.bar(info.index));
  assert.ok(Number.isFinite(info.price));
  model.setCrosshair(null);
  assert.equal(model.crosshairInfo(), null);
});
