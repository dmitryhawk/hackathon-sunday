// Host behaviour added after the review: embedded mode (pageScroll), dragging the comparison anchor,
// and the replay state telling whether candles form from finer bars.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChart } from '../../src/index.ts';
import type { Bar, Chart, ChartOptions, ReplayState } from '../../src/index.ts';
import { installFakeDom } from './fake-dom.ts';
import type { FakeElement, FakeEnv } from './fake-dom.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const H = 3600;
const hourly = (n: number, price: (i: number) => number): Bar[] =>
  Array.from({ length: n }, (_, i) => ({ time: T0 + i * H, open: price(i), high: price(i) + 1, low: price(i) - 1, close: price(i) }));

interface Rig {
  env: FakeEnv;
  chart: Chart;
  root: FakeElement;
  pointer(type: string, x: number, y: number, extra?: Record<string, unknown>): void;
  drag(x1: number, y1: number, x2: number, y2: number, extra?: Record<string, unknown>): void;
  /** Dispatch a wheel event; returns true when the chart called preventDefault (i.e. took the event from the page). */
  wheel(extra: Record<string, unknown>): boolean;
}

function rig(options: ChartOptions, body: (r: Rig) => void): void {
  const env = installFakeDom();
  const g = globalThis as unknown as { setInterval: unknown; clearInterval: unknown };
  const realSet = g.setInterval, realClear = g.clearInterval;
  g.setInterval = () => 1;
  g.clearInterval = () => {};
  let clock = 1000;
  try {
    const chart = createChart(env.container as unknown as HTMLElement, { timeframe: '1h', ...options });
    chart.setData(hourly(300, (i) => 100 + i));
    env.flushFrames();
    const root = env.container.children[0];
    const r: Rig = {
      env, chart, root,
      pointer(type, x, y, extra = {}) {
        clock += 20;
        root.dispatch(type, { pointerId: 1, pointerType: 'mouse', button: 0, clientX: x, clientY: y, shiftKey: false, timeStamp: clock, ...extra });
      },
      drag(x1, y1, x2, y2, extra = {}) {
        r.pointer('pointerdown', x1, y1, extra);
        r.pointer('pointermove', (x1 + x2) / 2, (y1 + y2) / 2, extra);
        r.pointer('pointermove', x2, y2, extra);
        r.pointer('pointerup', x2, y2, extra);
        env.flushFrames();
      },
      wheel(extra) {
        let prevented = false;
        root.dispatch('wheel', { clientX: 300, clientY: 150, deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, metaKey: false, preventDefault: () => { prevented = true; }, ...extra });
        env.flushFrames();
        return prevented;
      },
    };
    body(r);
    chart.destroy();
    assert.equal(env.activeListeners(), 0);
  } finally {
    g.setInterval = realSet;
    g.clearInterval = realClear;
    env.uninstall();
  }
}

// ------------------------------------------------------------------------------------------ pageScroll

test('pageScroll: a plain vertical wheel is left to the page; Ctrl / ⌘ + wheel zooms; horizontal wheel still pans', () => {
  rig({ pageScroll: true }, (r) => {
    const vp = r.chart.model.getViewport();
    assert.equal(r.wheel({ deltaY: -300 }), false, 'the page keeps the event');
    assert.equal(r.wheel({ deltaY: 300 }), false);
    assert.deepEqual(r.chart.model.getViewport(), vp, 'and the chart does not zoom');

    assert.equal(r.wheel({ deltaY: -100, ctrlKey: true }), true);
    assert.ok(r.chart.model.getViewport().spacing > vp.spacing, 'Ctrl+wheel (and a trackpad pinch) zooms');
    const zoomed = r.chart.model.getViewport().spacing;
    assert.equal(r.wheel({ deltaY: -100, metaKey: true }), true);
    assert.ok(r.chart.model.getViewport().spacing > zoomed, '⌘+wheel zooms');

    const before = r.chart.model.getViewport();
    assert.equal(r.wheel({ deltaX: 60, deltaY: 2 }), true, 'a horizontal gesture is the chart\'s own');
    assert.ok(r.chart.model.getViewport().right > before.right);
  });
});

test('default mode: the chart takes every wheel event (documented behaviour)', () => {
  rig({}, (r) => {
    const vp = r.chart.model.getViewport();
    assert.equal(r.wheel({ deltaY: -300 }), true);
    assert.ok(r.chart.model.getViewport().spacing > vp.spacing);
    assert.equal(r.root.style.touchAction, 'none');
  });
});

test('pageScroll: vertical touch pans belong to the page (touch-action: pan-y), except while measuring', () => {
  rig({ pageScroll: true }, (r) => {
    assert.equal(r.root.style.touchAction, 'pan-y');
    r.chart.setMeasureMode(true);
    assert.equal(r.root.style.touchAction, 'none', 'a measurement needs the vertical drag');
    r.chart.setMeasureMode(false);
    assert.equal(r.root.style.touchAction, 'pan-y');
    // horizontal one-finger pan still works
    const right = r.chart.model.getViewport().right;
    r.drag(400, 200, 480, 200, { pointerType: 'touch' });
    assert.ok(r.chart.model.getViewport().right < right);
  });
});

// ------------------------------------------------------------------------------------- compare anchor

test('compare: dragging the anchor line moves the anchor — not the viewport, and it is not a measurement or a click', () => {
  rig({}, (r) => {
    r.chart.setCompare([{ id: 'ETH', bars: hourly(300, (i) => 2000 + 10 * i) }]);
    r.chart.setCompareAnchor(T0 + 240 * H); // somewhere in the middle of the screen
    r.env.flushFrames();
    const start = r.chart.getCompare();
    const ax = r.chart.model.compareAnchorX()!;
    assert.ok(start.anchor !== null && ax >= 0);
    const vp = r.chart.model.getViewport();
    let clicks = 0, measures = 0;
    r.chart.on('click', () => clicks++);
    r.chart.on('measure', () => measures++);
    r.chart.setMeasureMode(true); // even in measure mode the anchor wins when grabbed

    const bars = 12;
    r.drag(ax + 2, 200, ax + 2 + bars * vp.spacing, 260);
    assert.deepEqual(r.chart.model.getViewport(), vp, 'the viewport did not move');
    assert.equal(r.chart.getCompare().anchor, start.anchor! + bars * H, 'the anchor moved by the dragged number of bars');
    assert.deepEqual(r.chart.getMeasurements(), []);
    assert.equal(measures, 0);
    assert.equal(clicks, 0);
    assert.notEqual(r.chart.getCompare().series[0].changePct, start.series[0].changePct, 'percentages are rebased');

    // a drag that starts away from the anchor measures (mode is on) and leaves the anchor alone
    const anchor = r.chart.getCompare().anchor;
    r.drag(ax + 300, 100, ax + 380, 200);
    assert.equal(r.chart.getCompare().anchor, anchor);
    assert.equal(r.chart.getMeasurements().length, 1);

    // without measure mode the same drag pans
    r.chart.setMeasureMode(false);
    r.drag(ax + 300, 100, ax + 380, 100);
    assert.notDeepEqual(r.chart.model.getViewport(), vp);
    assert.equal(r.chart.getCompare().anchor, anchor, 'panning keeps the anchor at its moment in time');
  });
});

test('compare: public API round trip — set, tick, merge, anchor, remove; inert after destroy', () => {
  rig({}, (r) => {
    assert.deepEqual(r.chart.getCompare(), { anchor: null, mainChangePct: null, series: [] });
    r.chart.setCompare([{ id: 'A', label: 'Alpha', bars: hourly(300, () => 50) }]);
    r.chart.setCompareAnchor(T0 + 100 * H);
    r.env.flushFrames();
    assert.equal(r.chart.getCompare().anchor, T0 + 100 * H);
    assert.equal(r.chart.getCompare().series[0].label, 'Alpha');
    assert.equal(r.chart.getCompare().series[0].changePct, 0);
    r.chart.pushCompareTick('A', { time: T0 + 299 * H + 60, price: 75 });
    r.env.flushFrames();
    assert.equal(r.chart.getCompare().series[0].changePct, 50);
    r.chart.mergeCompare('A', [{ time: T0 + 100 * H, open: 25, high: 25, low: 25, close: 25 }]);
    r.env.flushFrames();
    assert.equal(r.chart.getCompare().series[0].changePct, 200);
    r.chart.setCompare([]);
    assert.equal(r.chart.getCompare().anchor, null);
    r.chart.destroy();
    const frames = r.env.framesRequested;
    r.chart.setCompare([{ id: 'B', bars: hourly(10, () => 1) }]);
    r.chart.setCompareAnchor(T0);
    r.chart.pushCompareTick('B', { time: T0, price: 2 });
    r.chart.mergeCompare('B', []);
    assert.equal(r.env.framesRequested, frames, 'nothing is scheduled after destroy');
  });
});

// ----------------------------------------------------------------------------------- ReplayState.fine

test('replay state says whether the candle forms from finer bars or steps by whole bars', () => {
  rig({}, (r) => {
    const states: (ReplayState | null)[] = [];
    r.chart.on('replay', (s) => states.push(s));
    const minutes: Bar[] = [];
    for (let t = T0 + 200 * H; t < T0 + 202 * H; t += 60) minutes.push({ time: t, open: 300, high: 301, low: 299, close: 300 });

    r.chart.replay.start(T0 + 200 * H); // no fine bars at all
    assert.equal(r.chart.replay.getState()!.fine, false);
    r.chart.replay.stop();

    r.chart.replay.start(T0 + 200 * H, { fineBars: minutes }); // minute data for hours 200 and 201 only
    assert.equal(r.chart.replay.getState()!.fine, true);
    assert.equal(states.at(-1)!.fine, true);
    r.chart.replay.step(30);
    assert.equal(r.chart.replay.getState()!.fine, true, 'half-way through hour 200');
    assert.equal(r.chart.model.data.lastTime, T0 + 200 * H);
    r.chart.replay.step(90); // minute data is used up
    assert.equal(r.chart.replay.getState()!.fine, false, 'from here the replay honestly reports whole-bar steps');
    const size = r.chart.model.data.size;
    r.chart.replay.step();
    assert.equal(r.chart.model.data.size, size + 1);
    assert.equal(states.at(-1)!.fine, false);
  });
});
