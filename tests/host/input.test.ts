// Input handling of the browser host, driven through the counting fake DOM: mouse, touch, pinch, wheel,
// keyboard, measurements and replay. No browser — the host only needs events with the right fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChart } from '../../src/index.ts';
import type { Bar, Chart, CrosshairInfo, Measurement, ReplayState } from '../../src/index.ts';
import { indexToX, xToIndex } from '../../src/core/scales.ts';
import { installFakeDom } from './fake-dom.ts';
import type { FakeElement, FakeEnv } from './fake-dom.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const near = (a: number, b: number, eps = 1e-6, label = '') => assert.ok(Math.abs(a - b) <= eps, `${label} ${a} ≉ ${b}`);

function bars(count: number): Bar[] {
  return Array.from({ length: count }, (_, i) => {
    const open = 100 + Math.sin(i / 7) * 5, close = 100 + Math.sin((i + 1) / 7) * 5;
    return { time: T0 + i * 60, open, close, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5 };
  });
}

interface Rig {
  env: FakeEnv;
  chart: Chart;
  root: FakeElement;
  /** Dispatch a pointer event; returns whether preventDefault was called. */
  pointer(type: string, id: number, x: number, y: number, extra?: Record<string, unknown>): void;
  mouseDrag(x1: number, y1: number, x2: number, y2: number, extra?: Record<string, unknown>): void;
  frame(): void;
  indexAt(x: number): number;
  timeAt(x: number): number;
  xOf(index: number): number;
  plotWidth(): number;
  timers: { active: Set<number>; created: number; fire(): void };
}

/** Mount a chart with 300 one-minute bars in an 800×400 container, with counted fake timers. */
function rig(body: (r: Rig) => void, count = 300): void {
  const env = installFakeDom();
  const g = globalThis as unknown as { setInterval: unknown; clearInterval: unknown };
  const realSet = g.setInterval, realClear = g.clearInterval;
  const callbacks = new Map<number, () => void>();
  const timers = { active: new Set<number>(), created: 0, fire: () => { for (const cb of [...callbacks.values()]) cb(); } };
  let nextId = 1;
  g.setInterval = (cb: () => void) => { const id = nextId++; callbacks.set(id, cb); timers.active.add(id); timers.created++; return id; };
  g.clearInterval = (id: number) => { callbacks.delete(id); timers.active.delete(id); };
  let clock = 1000;
  try {
    const chart = createChart(env.container as unknown as HTMLElement, { timeframe: '1m' });
    if (count) chart.setData(bars(count));
    env.flushFrames();
    const root = env.container.children[0];
    const plotWidth = () => chart.model.layout().plotWidth;
    const r: Rig = {
      env, chart, root, timers, plotWidth,
      pointer(type, id, x, y, extra = {}) {
        clock += 20;
        root.dispatch(type, { pointerId: id, pointerType: 'mouse', button: 0, clientX: x, clientY: y, shiftKey: false, timeStamp: clock, ...extra });
      },
      mouseDrag(x1, y1, x2, y2, extra = {}) {
        r.pointer('pointerdown', 1, x1, y1, extra);
        r.pointer('pointermove', 1, (x1 + x2) / 2, (y1 + y2) / 2, extra);
        r.pointer('pointermove', 1, x2, y2, extra);
        r.pointer('pointerup', 1, x2, y2, extra);
      },
      frame: () => { env.flushFrames(); },
      indexAt: (x) => xToIndex(chart.model.getViewport(), plotWidth(), x),
      timeAt: (x) => chart.model.data.time(Math.max(0, Math.min(chart.model.data.size - 1, Math.round(xToIndex(chart.model.getViewport(), plotWidth(), x))))),
      xOf: (index) => indexToX(chart.model.getViewport(), plotWidth(), index),
    };
    body(r);
    chart.destroy();
    assert.equal(timers.active.size, 0, 'no interval survives destroy()');
    assert.equal(env.activeListeners(), 0);
  } finally {
    g.setInterval = realSet;
    g.clearInterval = realClear;
    env.uninstall();
  }
}
const touch = { pointerType: 'touch' };

// ---------------------------------------------------------------------------------------------- mouse

test('mouse: dragging pans the viewport by exactly dx pixels', () => {
  rig((r) => {
    const before = r.chart.model.getViewport();
    r.mouseDrag(500, 200, 620, 260);
    const after = r.chart.model.getViewport();
    near(after.right, before.right - 120 / before.spacing);
    assert.equal(after.spacing, before.spacing);
    r.mouseDrag(620, 200, 500, 200);
    near(r.chart.model.getViewport().right, before.right);
    assert.equal(r.root.style.cursor, 'crosshair', 'cursor is restored after the drag');
  });
});

test('mouse: other buttons do not start a drag', () => {
  rig((r) => {
    const before = r.chart.model.getViewport();
    r.pointer('pointerdown', 1, 500, 200, { button: 2 });
    r.pointer('pointermove', 1, 600, 200);
    r.pointer('pointerup', 1, 600, 200, { button: 2 });
    assert.deepEqual(r.chart.model.getViewport(), before);
  });
});

test('mouse: hover shows the crosshair on the bar under the pointer, leaving hides it', () => {
  rig((r) => {
    const seen: (CrosshairInfo | null)[] = [];
    r.chart.on('crosshair', (info) => seen.push(info));
    r.pointer('pointermove', 1, 300, 150);
    r.frame();
    const info = r.chart.model.crosshairInfo()!;
    assert.equal(info.time, r.timeAt(300));
    assert.equal(seen.at(-1)?.time, info.time);
    r.pointer('pointerleave', 1, 900, 150);
    r.frame();
    assert.equal(r.chart.model.crosshairInfo(), null);
    assert.equal(seen.at(-1), null);
  });
});

test('mouse: a click without movement emits `click` with the bar under the cursor; a drag does not', () => {
  rig((r) => {
    const clicks: CrosshairInfo[] = [];
    r.chart.on('click', (info) => clicks.push(info));
    r.pointer('pointerdown', 1, 333, 180);
    r.pointer('pointerup', 1, 333, 180);
    assert.equal(clicks.length, 1);
    assert.equal(clicks[0].time, r.timeAt(333));
    assert.deepEqual(clicks[0].bar, r.chart.model.data.bar(clicks[0].index));
    r.mouseDrag(333, 180, 400, 180);
    assert.equal(clicks.length, 1, 'a drag is not a click');
    // a long press is not a click either
    r.pointer('pointerdown', 1, 333, 180, { timeStamp: 50_000 });
    r.pointer('pointerup', 1, 333, 180, { timeStamp: 51_000 });
    assert.equal(clicks.length, 1);
  });
});

test('mouse: double-click resets zoom and returns to the live edge', () => {
  rig((r) => {
    const initial = r.chart.model.getViewport();
    r.root.dispatch('wheel', { clientX: 300, clientY: 100, deltaX: 0, deltaY: -600, deltaMode: 0, ctrlKey: false });
    r.mouseDrag(300, 200, 700, 200);
    assert.notDeepEqual(r.chart.model.getViewport(), initial);
    r.root.dispatch('dblclick', { clientX: 300, clientY: 100 });
    assert.deepEqual(r.chart.model.getViewport(), initial);
    assert.equal(r.chart.model.isAtLiveEdge(), true);
  });
});

// ---------------------------------------------------------------------------------------------- touch

test('touch: one finger pans; the crosshair does not appear while dragging', () => {
  rig((r) => {
    const before = r.chart.model.getViewport();
    r.pointer('pointerdown', 7, 400, 200, touch);
    r.pointer('pointermove', 7, 450, 205, touch);
    r.pointer('pointermove', 7, 500, 210, touch);
    r.pointer('pointerup', 7, 500, 210, touch);
    near(r.chart.model.getViewport().right, before.right - 100 / before.spacing);
    assert.equal(r.chart.model.crosshairInfo(), null);
  });
});

test('touch: a tap pins the crosshair, a second tap removes it', () => {
  rig((r) => {
    r.pointer('pointerdown', 7, 350, 200, touch);
    r.pointer('pointerup', 7, 351, 201, touch);
    assert.equal(r.chart.model.crosshairInfo()?.time, r.timeAt(351));
    // panning with a pinned crosshair keeps it pinned
    r.pointer('pointerdown', 7, 400, 200, touch);
    r.pointer('pointermove', 7, 460, 200, touch);
    r.pointer('pointerup', 7, 460, 200, touch);
    assert.ok(r.chart.model.crosshairInfo());
    r.pointer('pointerdown', 7, 350, 200, touch);
    r.pointer('pointerup', 7, 350, 200, touch);
    assert.equal(r.chart.model.crosshairInfo(), null);
  });
});

/** Two fingers symmetric around x=400, moved in `steps` alternating events from half-distance d1 to d2. */
function pinch(r: Rig, d1: number, d2: number, steps: number): void {
  r.pointer('pointerdown', 1, 400 - d1, 200, touch);
  r.pointer('pointerdown', 2, 400 + d1, 200, touch);
  for (let i = 1; i <= steps; i++) {
    const d = d1 + ((d2 - d1) * i) / steps;
    r.pointer('pointermove', 1, 400 - d, 200, touch);
    r.pointer('pointermove', 2, 400 + d, 200, touch);
  }
  r.pointer('pointerup', 1, 400 - d2, 200, touch);
  r.pointer('pointerup', 2, 400 + d2, 200, touch);
}

test('touch: pinch scales spacing with the finger distance and keeps the bar under the pinch centre (±1 bar)', () => {
  rig((r) => {
    r.mouseDrag(300, 200, 700, 200); // scroll into history so both zoom directions have room
    const before = r.chart.model.getViewport();
    const centreBar = r.indexAt(400);
    pinch(r, 100, 150, 25); // fingers 200px → 300px apart, as a stream of small moves like a real screen sends
    near(r.chart.model.getViewport().spacing, before.spacing * 1.5, 1e-6);
    assert.ok(Math.abs(r.indexAt(400) - centreBar) <= 1, `bar under the pinch centre moved by ${r.indexAt(400) - centreBar}`);
    pinch(r, 150, 50, 50); // pinch in: 300px → 100px
    near(r.chart.model.getViewport().spacing, before.spacing * 0.5, 1e-6);
    assert.ok(Math.abs(r.indexAt(400) - centreBar) <= 1, `bar under the pinch centre moved by ${r.indexAt(400) - centreBar}`);
    assert.equal(r.chart.model.crosshairInfo(), null, 'lifting the fingers after a pinch is not a tap');
  });
});

// Known issue in src/host/chart.ts, reported to the owner (not fixed here): on a pinch move the host calls
// zoomAt(NEW centre) and then panBy(centre delta). The zoom must be anchored at the PREVIOUS centre, otherwise
// every event adds an error of (centre delta) × (1 − factor) pixels. With many tiny events it mostly cancels
// (the test above), with coarse events — a slow device, a dropped frame — the chart visibly slides.
test('touch: pinch anchoring is exact even when move events are coarse', () => {
  rig((r) => {
    r.mouseDrag(300, 200, 700, 200);
    const centreBar = r.indexAt(400);
    pinch(r, 150, 50, 1); // the whole pinch-in arrives as one event per finger
    near(r.indexAt(400), centreBar, 0.01, 'bar under the pinch centre');
  });
});

test('touch: a two-finger drag pans, a third finger and pointercancel leave no stuck state', () => {
  rig((r) => {
    const start = r.chart.model.getViewport();
    r.pointer('pointerdown', 1, 300, 200, touch);
    r.pointer('pointerdown', 2, 500, 200, touch);
    r.pointer('pointermove', 1, 340, 200, touch);
    r.pointer('pointermove', 2, 540, 200, touch); // same distance, centre +40
    near(r.chart.model.getViewport().spacing, start.spacing, 1e-9);
    near(r.chart.model.getViewport().right, start.right - 40 / start.spacing, 1e-6);

    r.pointer('pointerdown', 3, 100, 100, touch);
    r.pointer('pointermove', 3, 150, 150, touch);
    r.pointer('pointermove', 1, 345, 200, touch);
    r.pointer('pointercancel', 3, 150, 150, touch);
    r.pointer('pointercancel', 1, 345, 200, touch);
    r.pointer('pointercancel', 2, 540, 200, touch);
    r.pointer('pointercancel', 9, 0, 0, touch); // unknown pointer: ignored
    const vp = r.chart.model.getViewport();
    assert.ok(Number.isFinite(vp.right) && Number.isFinite(vp.spacing));
    assert.equal(r.chart.model.crosshairInfo(), null, 'a cancelled gesture is not a tap');

    r.pointer('pointerdown', 4, 400, 200, touch);
    r.pointer('pointermove', 4, 480, 200, touch);
    r.pointer('pointerup', 4, 480, 200, touch);
    near(r.chart.model.getViewport().right, vp.right - 80 / vp.spacing, 1e-6, 'single-finger pan works again');
    assert.equal(r.chart.model.getViewport().spacing, vp.spacing);
  });
});

// ---------------------------------------------------------------------------------------------- wheel

test('wheel: vertical zooms around the cursor, horizontal pans, ctrl forces zoom; the page never scrolls', () => {
  rig((r) => {
    r.mouseDrag(300, 200, 700, 200);
    let prevented = 0;
    const wheel = (extra: Record<string, unknown>) =>
      r.root.dispatch('wheel', { clientX: 250, clientY: 120, deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, preventDefault: () => { prevented++; }, ...extra });

    let before = r.chart.model.getViewport();
    let under = r.indexAt(250);
    wheel({ deltaY: -300 });
    assert.ok(r.chart.model.getViewport().spacing > before.spacing, 'wheel up zooms in');
    near(r.indexAt(250), under, 1e-6, 'bar under the cursor');
    wheel({ deltaY: 500 });
    assert.ok(r.chart.model.getViewport().spacing < before.spacing, 'wheel down zooms out');
    near(r.indexAt(250), under, 1e-6, 'bar under the cursor');

    before = r.chart.model.getViewport();
    wheel({ deltaX: 80, deltaY: 3 });
    near(r.chart.model.getViewport().right, before.right + 80 / before.spacing, 1e-6);
    assert.equal(r.chart.model.getViewport().spacing, before.spacing);

    before = r.chart.model.getViewport();
    under = r.indexAt(250);
    wheel({ deltaX: 80, deltaY: -10, ctrlKey: true }); // trackpad pinch
    assert.ok(r.chart.model.getViewport().spacing > before.spacing);
    near(r.indexAt(250), under, 1e-6);

    before = r.chart.model.getViewport();
    wheel({ deltaY: -3, deltaMode: 1 }); // line units
    near(r.chart.model.getViewport().spacing, before.spacing * Math.exp(3 * 16 * 0.0018), 1e-6);
    assert.equal(prevented, 5);
    assert.equal(r.chart.model.crosshairInfo()?.time, r.timeAt(250), 'the crosshair follows the wheel position');
  });
});

// ------------------------------------------------------------------------------------------- keyboard

test('keyboard: arrows pan, + and − zoom, Home returns to live; unrelated keys are left alone', () => {
  rig((r) => {
    let prevented = 0;
    const key = (k: string) => r.root.dispatch('keydown', { key: k, preventDefault: () => { prevented++; } });
    const start = r.chart.model.getViewport();
    const step = Math.max(40, r.plotWidth() * 0.1);

    key('ArrowLeft');
    near(r.chart.model.getViewport().right, start.right - step / start.spacing);
    key('ArrowRight');
    near(r.chart.model.getViewport().right, start.right);
    key('ArrowLeft');
    key('ArrowLeft');
    key('+');
    near(r.chart.model.getViewport().spacing, start.spacing * 1.25);
    key('=');
    key('-');
    key('_');
    near(r.chart.model.getViewport().spacing, start.spacing * 1.25 * 1.25 * 0.8 * 0.8, 1e-9);
    assert.equal(r.chart.model.isAtLiveEdge(), false);
    key('Home');
    assert.equal(r.chart.model.isAtLiveEdge(), true);
    key('ArrowLeft');
    key('End');
    assert.equal(r.chart.model.isAtLiveEdge(), true);
    assert.equal(prevented, 11);
    const vp = r.chart.model.getViewport();
    key('a');
    key('Tab');
    key('Escape');
    assert.equal(prevented, 11, 'keys the chart does not use keep their default behaviour (focus can leave)');
    assert.deepEqual(r.chart.model.getViewport(), vp);
  });
});

// --------------------------------------------------------------------------------------- measurements

test('measure mode: a drag creates a measurement with correct stats and does not move the viewport', () => {
  rig((r) => {
    const events: Measurement[][] = [];
    r.chart.on('measure', (list) => events.push(list));
    r.chart.setMeasureMode(true);
    const vp = r.chart.model.getViewport();
    const fromTime = r.timeAt(200), toTime = r.timeAt(420);
    r.mouseDrag(200, 100, 420, 260);
    assert.deepEqual(r.chart.model.getViewport(), vp, 'measuring must not pan');
    const list = r.chart.getMeasurements();
    assert.equal(list.length, 1);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], list);
    const m = list[0];
    assert.equal(m.fromTime, fromTime);
    assert.equal(m.toTime, toTime);
    assert.equal(m.live, false);
    assert.ok(m.toPrice < m.fromPrice, 'dragging down measures a fall');
    const stats = r.chart.model.measureStats(m)!;
    assert.equal(stats.bars, (toTime - fromTime) / 60);
    assert.equal(stats.seconds, toTime - fromTime);
    near(stats.change, m.toPrice - m.fromPrice, 1e-9);
    near(stats.changePct, ((m.toPrice - m.fromPrice) / m.fromPrice) * 100, 1e-9);

    // The measurement is anchored to time and price: panning and zooming do not change it.
    r.chart.setMeasureMode(false);
    r.mouseDrag(300, 200, 500, 200);
    r.root.dispatch('wheel', { clientX: 300, clientY: 100, deltaX: 0, deltaY: -200, deltaMode: 0 });
    r.frame();
    assert.deepEqual(r.chart.getMeasurements(), list);
    assert.deepEqual(r.chart.model.measureStats(r.chart.getMeasurements()[0]), stats);
  });
});

test('measure: Shift+drag measures without the mode; a plain drag still pans; a click creates nothing', () => {
  rig((r) => {
    const vp = r.chart.model.getViewport();
    r.mouseDrag(200, 100, 380, 150, { shiftKey: true });
    assert.equal(r.chart.getMeasurements().length, 1);
    assert.deepEqual(r.chart.model.getViewport(), vp);
    r.mouseDrag(200, 100, 260, 100);
    assert.equal(r.chart.getMeasurements().length, 1);
    assert.notDeepEqual(r.chart.model.getViewport(), vp, 'without Shift the drag pans again');

    r.chart.setMeasureMode(true);
    let events = 0;
    r.chart.on('measure', () => events++);
    r.pointer('pointerdown', 1, 300, 200);
    r.pointer('pointerup', 1, 300, 200);
    r.pointer('pointerdown', 1, 300, 200);
    r.pointer('pointermove', 1, 302, 201); // 3px of jitter is still a click
    r.pointer('pointerup', 1, 302, 201);
    assert.equal(r.chart.getMeasurements().length, 1);
    assert.equal(events, 0);
    // a cancelled drag pins nothing
    r.pointer('pointerdown', 1, 300, 200);
    r.pointer('pointermove', 1, 400, 250);
    r.pointer('pointercancel', 1, 400, 250);
    assert.equal(r.chart.getMeasurements().length, 1);
    // leaving the mode mid-drag drops the draft
    r.pointer('pointerdown', 1, 300, 200);
    r.pointer('pointermove', 1, 400, 250);
    r.chart.setMeasureMode(false);
    r.pointer('pointerup', 1, 400, 250);
    assert.equal(r.chart.getMeasurements().length, 1);
  });
});

test('measure: released on the last-price line it is live and follows ticks; elsewhere on the newest bar it stays put', () => {
  rig((r) => {
    r.chart.setMeasureMode(true);
    const lastX = r.xOf(r.chart.model.data.size - 1);
    const model = r.chart.model;
    // y of the last-price line: the pixel row whose price is closest to the newest close
    const close0 = model.data.close(model.data.size - 1);
    let lineY = 0;
    let best = Infinity;
    for (let y = 0; y < model.layout().plotHeight; y++) {
      model.setCrosshair({ x: lastX, y });
      const d = Math.abs(model.crosshairInfo()!.price - close0);
      if (d < best) {
        best = d;
        lineY = y;
      }
    }

    // Released on the newest bar but AWAY from the price line: stays exactly where the user put it.
    const awayY = lineY > 150 ? lineY - 120 : lineY + 120;
    r.mouseDrag(lastX - 200, 150, lastX, awayY);
    const pinned = r.chart.getMeasurements()[0];
    assert.equal(pinned.live, false, 'reaching the right edge alone must not snap the measurement to the live price');
    model.setCrosshair({ x: lastX, y: awayY });
    near(pinned.toPrice, model.crosshairInfo()!.price, 1e-9, 'the end price is the released price');
    r.chart.clearMeasurements();

    // Released ON the last-price line: live.
    r.mouseDrag(lastX - 200, 150, lastX, lineY);
    const m = r.chart.getMeasurements()[0];
    assert.equal(m.live, true);
    assert.equal(m.toTime, r.chart.model.data.lastTime);
    const before = r.chart.model.measureStats(m)!;
    const lastClose = r.chart.model.data.close(r.chart.model.data.size - 1);
    near(before.change, lastClose - m.fromPrice, 1e-9, 'a live measurement ends at the last price, not at the pointer');

    assert.equal(r.chart.pushTick({ time: T0 + 299 * 60 + 30, price: lastClose + 3 }), 'updated');
    const afterTick = r.chart.model.measureStats(r.chart.getMeasurements()[0])!;
    near(afterTick.change, before.change + 3, 1e-9);
    assert.notEqual(afterTick.changePct, before.changePct);
    assert.equal(afterTick.bars, before.bars);

    assert.equal(r.chart.pushTick({ time: T0 + 300 * 60 + 5, price: lastClose + 5 }), 'appended');
    const afterBar = r.chart.model.measureStats(r.chart.getMeasurements()[0])!;
    assert.equal(afterBar.bars, before.bars + 1, 'a live measurement extends to the new bar');
    near(afterBar.change, before.change + 5, 1e-9);

    // one that ends earlier is frozen
    r.mouseDrag(lastX - 400, 150, lastX - 300, 200);
    const frozen = r.chart.getMeasurements()[1];
    assert.equal(frozen.live, false);
    const frozenStats = r.chart.model.measureStats(frozen);
    r.chart.pushTick({ time: T0 + 300 * 60 + 9, price: lastClose + 9 });
    assert.deepEqual(r.chart.model.measureStats(r.chart.getMeasurements()[1]), frozenStats);
  });
});

test('measure: double-click on a measurement removes it; elsewhere it resets the view; clearMeasurements removes all', () => {
  rig((r) => {
    r.chart.setMeasureMode(true);
    r.mouseDrag(200, 100, 300, 200);
    r.mouseDrag(450, 100, 550, 200);
    r.chart.setMeasureMode(false);
    r.frame();
    const events: Measurement[][] = [];
    r.chart.on('measure', (list) => events.push(list));
    const [first, second] = r.chart.getMeasurements();

    r.mouseDrag(300, 300, 420, 300); // pan away from live so a view reset would be observable
    r.frame();
    const vp = r.chart.model.getViewport();
    r.root.dispatch('dblclick', { clientX: 250 + 120, clientY: 150 }); // the first measurement moved with the pan
    assert.deepEqual(r.chart.getMeasurements().map((m) => m.id), [second.id]);
    assert.deepEqual(r.chart.model.getViewport(), vp, 'removing a measurement does not reset the view');
    assert.equal(events.length, 1);
    assert.ok(!events[0].some((m) => m.id === first.id));

    r.root.dispatch('dblclick', { clientX: 60, clientY: 350 });
    assert.equal(r.chart.getMeasurements().length, 1, 'a double-click on empty space leaves measurements alone');
    assert.equal(r.chart.model.isAtLiveEdge(), true);

    r.chart.clearMeasurements();
    assert.deepEqual(r.chart.getMeasurements(), []);
    assert.deepEqual(events.at(-1), []);
  });
});

test('measure: a second finger turns the gesture into a pinch and discards the draft', () => {
  rig((r) => {
    r.chart.setMeasureMode(true);
    let events = 0;
    r.chart.on('measure', () => events++);
    r.pointer('pointerdown', 1, 300, 200, touch);
    r.pointer('pointermove', 1, 360, 240, touch);
    r.pointer('pointerdown', 2, 500, 200, touch);
    const spacing = r.chart.model.getViewport().spacing;
    r.pointer('pointermove', 2, 640, 200, touch);
    assert.ok(r.chart.model.getViewport().spacing > spacing, 'the two fingers now pinch');
    r.pointer('pointerup', 2, 640, 200, touch);
    r.pointer('pointerup', 1, 360, 240, touch);
    assert.deepEqual(r.chart.getMeasurements(), []);
    assert.equal(events, 0);
    // and a clean one-finger measurement still works afterwards
    r.pointer('pointerdown', 3, 300, 200, touch);
    r.pointer('pointermove', 3, 400, 260, touch);
    r.pointer('pointerup', 3, 400, 260, touch);
    assert.equal(r.chart.getMeasurements().length, 1);
    assert.equal(r.chart.model.crosshairInfo(), null, 'no crosshair is left behind after a touch measurement');
  });
});

test('measure: nothing to measure on an empty chart', () => {
  rig((r) => {
    r.chart.setMeasureMode(true);
    r.mouseDrag(200, 100, 400, 200);
    assert.deepEqual(r.chart.getMeasurements(), []);
    r.root.dispatch('dblclick', { clientX: 300, clientY: 150 });
    r.frame();
  }, 0);
});

// --------------------------------------------------------------------------------------------- replay

test('replay: start hides the future, step reveals it, stop restores the live series', () => {
  rig((r) => {
    const states: (ReplayState | null)[] = [];
    r.chart.on('replay', (s) => states.push(s));
    const cut = T0 + 200 * 60;
    r.chart.replay.start(cut);
    assert.ok(r.chart.model.data.size < r.chart.model.store.size);
    assert.equal(r.chart.model.data.size, 200);
    assert.ok(r.chart.model.data.lastTime! < cut, 'nothing at or after the cutoff is visible');
    assert.equal(r.chart.replay.getState()!.playing, false);
    assert.equal(states.at(-1)!.done, false);

    assert.equal(r.chart.replay.step(), true);
    assert.equal(r.chart.model.data.size, 201);
    assert.equal(r.chart.replay.step(5), true);
    assert.equal(r.chart.model.data.size, 206);
    // `time` is the moment revealed so far: the end of the newest visible bar, never beyond it.
    const revealed = r.chart.replay.getState()!.time;
    assert.ok(revealed > r.chart.model.data.lastTime! && revealed <= r.chart.model.data.lastTime! + 60, `revealed ${revealed}`);
    assert.equal(r.chart.describe()!.mode, 'replay');

    r.chart.replay.stop();
    assert.equal(r.chart.model.data, r.chart.model.store);
    assert.equal(r.chart.model.data.size, 300);
    assert.equal(states.at(-1), null);
    assert.equal(r.chart.replay.getState(), null);
    assert.equal(r.chart.replay.step(), false, 'stepping outside replay does nothing');
  });
});

test('replay: play owns exactly one interval; pause, stop, the end of data and destroy all release it', () => {
  rig((r) => {
    r.chart.replay.play();
    assert.equal(r.timers.active.size, 0, 'play outside replay does nothing');

    r.chart.replay.start(T0 + 290 * 60);
    r.chart.replay.play(4);
    assert.equal(r.timers.active.size, 1);
    assert.deepEqual([r.chart.replay.getState()!.playing, r.chart.replay.getState()!.speed], [true, 4]);
    r.chart.replay.play(10);
    r.chart.replay.play();
    assert.equal(r.timers.active.size, 1, 'calling play again replaces the timer instead of stacking');
    assert.equal(r.chart.replay.getState()!.speed, 10);

    r.timers.fire();
    assert.equal(r.chart.model.data.size, 291);
    r.chart.replay.pause();
    assert.equal(r.timers.active.size, 0);
    assert.equal(r.chart.replay.getState()!.playing, false);
    r.timers.fire();
    assert.equal(r.chart.model.data.size, 291, 'paused: nothing advances');

    const states: (ReplayState | null)[] = [];
    r.chart.on('replay', (s) => states.push(s));
    r.chart.replay.play();
    for (let i = 0; i < 20; i++) r.timers.fire();
    assert.equal(r.chart.model.data.size, 300);
    assert.equal(r.timers.active.size, 0, 'reaching the newest bar stops the timer by itself');
    assert.equal(states.at(-1)!.done, true);
    assert.equal(states.at(-1)!.playing, false);

    r.chart.replay.start(T0 + 100 * 60);
    r.chart.replay.play();
    r.chart.replay.stop();
    assert.equal(r.timers.active.size, 0);

    r.chart.replay.start(T0 + 100 * 60);
    r.chart.replay.play(120); // faster than a timer can tick: several steps per tick
    r.timers.fire();
    assert.ok(r.chart.model.data.size > 101);
    assert.equal(r.timers.active.size, 1);
    r.chart.destroy();
    assert.equal(r.timers.active.size, 0, 'destroy() during play leaves no timer');
    const created = r.timers.created;
    r.chart.replay.start(T0 + 100 * 60);
    r.chart.replay.play();
    assert.equal(r.chart.replay.step(), false);
    assert.equal(r.timers.created, created, 'replay controls are inert after destroy');
    assert.equal(r.chart.replay.getState(), null);
  });
});

test('replay: live data keeps flowing into the store but never into the replayed view', () => {
  rig((r) => {
    r.chart.replay.start(T0 + 150 * 60);
    const shown = r.chart.model.data.size;
    const lastShown = r.chart.model.data.bar(shown - 1);
    assert.equal(r.chart.pushTick({ time: T0 + 300 * 60 + 1, price: 123 }), 'appended');
    assert.equal(r.chart.update({ time: T0 + 301 * 60, open: 1, high: 2, low: 1, close: 2 }), 'appended');
    assert.equal(r.chart.mergeData(bars(10).map((b) => ({ ...b, time: b.time - 600 }))), 10);
    assert.equal(r.chart.model.store.size, 312);
    assert.equal(r.chart.model.data.size, shown);
    assert.deepEqual(r.chart.model.data.bar(shown - 1), lastShown);
    r.chart.replay.stop();
    assert.equal(r.chart.model.data.size, 312, 'nothing was lost while replaying');
  });
});

test('replay: setData leaves replay, stops the timer and reports it', () => {
  rig((r) => {
    const states: (ReplayState | null)[] = [];
    r.chart.on('replay', (s) => states.push(s));
    r.chart.replay.start(T0 + 150 * 60);
    r.chart.replay.play();
    assert.equal(r.timers.active.size, 1);
    r.chart.setData(bars(50));
    assert.equal(r.timers.active.size, 0);
    assert.equal(states.at(-1), null);
    assert.equal(r.chart.replay.getState(), null);
    assert.equal(r.chart.model.data.size, 50);
    const n = states.length;
    r.chart.setData(bars(60));
    assert.equal(states.length, n, 'no replay event when there was no replay');
  });
});

// ------------------------------------------------------------------------------------------ lifecycle

test('on() after destroy() returns a no-op and the handler is never called', () => {
  rig((r) => {
    let calls = 0;
    const offLive = r.chart.on('visibleRange', () => calls++);
    r.mouseDrag(300, 200, 400, 200);
    r.frame();
    assert.ok(calls > 0);
    r.chart.destroy();
    const before = calls;
    const off = r.chart.on('crosshair', () => calls++);
    const off2 = r.chart.on('click', () => calls++);
    assert.equal(typeof off, 'function');
    r.pointer('pointermove', 1, 300, 150);
    r.pointer('pointerdown', 1, 300, 150);
    r.pointer('pointerup', 1, 300, 150);
    r.chart.setMeasureMode(true);
    r.chart.clearMeasurements();
    assert.deepEqual(r.chart.getMeasurements(), []);
    r.frame();
    off();
    off2();
    offLive();
    offLive();
    assert.equal(calls, before);
  });
});
