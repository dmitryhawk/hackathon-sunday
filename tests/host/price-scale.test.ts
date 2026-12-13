// Manual price scale: drag / wheel on the price axis, vertical pan in manual mode, AUTO reset.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChart } from '../../src/index.ts';
import type { Bar, Chart } from '../../src/index.ts';
import { installFakeDom } from './fake-dom.ts';
import type { FakeElement } from './fake-dom.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const near = (a: number, b: number, eps: number, label = '') => assert.ok(Math.abs(a - b) <= eps, `${label} ${a} ≉ ${b}`);
const bars = (count: number, base = 100): Bar[] =>
  Array.from({ length: count }, (_, i) => {
    const open = base + Math.sin(i / 7) * 5, close = base + Math.sin((i + 1) / 7) * 5;
    return { time: T0 + i * 60, open, close, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5 };
  });

interface Rig {
  chart: Chart;
  root: FakeElement;
  axisX: number; // an x inside the price axis
  plotH: number;
  pointer(type: string, x: number, y: number, extra?: Record<string, unknown>): void;
  drag(x1: number, y1: number, x2: number, y2: number, extra?: Record<string, unknown>): void;
  wheel(x: number, y: number, deltaY: number): void;
  /** Price drawn at plot pixel y (read through the crosshair, i.e. through the public model API). */
  priceAt(y: number): number;
  span(): number;
}

function rig(body: (r: Rig) => void): void {
  const env = installFakeDom();
  let clock = 1000;
  try {
    const chart = createChart(env.container as unknown as HTMLElement, { timeframe: '1m' });
    chart.setData(bars(300));
    env.flushFrames();
    const root = env.container.children[0];
    const L = chart.model.layout();
    const r: Rig = {
      chart, root, axisX: L.plotWidth + L.axisWidth / 2, plotH: L.plotHeight,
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
      wheel(x, y, deltaY) {
        root.dispatch('wheel', { clientX: x, clientY: y, deltaX: 0, deltaY, deltaMode: 0, ctrlKey: false });
        env.flushFrames();
      },
      priceAt(y) {
        env.flushFrames();
        const before = chart.model.crosshairInfo();
        chart.model.setCrosshair({ x: 300, y });
        const price = chart.model.crosshairInfo()!.price;
        chart.model.setCrosshair(before ? { x: before.x, y: before.y } : null);
        return price;
      },
      span: () => r.priceAt(0) - r.priceAt(r.plotH),
    };
    body(r);
    chart.destroy();
    assert.equal(env.activeListeners(), 0);
  } finally {
    env.uninstall();
  }
}

test('price scale starts in auto mode and refits when the visible bars change', () => {
  rig((r) => {
    assert.equal(r.chart.model.autoScale, true);
    const top = r.priceAt(0);
    r.chart.pushTick({ time: T0 + 300 * 60, price: 500 });
    assert.ok(r.priceAt(0) > top + 300, 'auto scale grows to contain the new price');
    assert.equal(r.chart.model.autoScale, true);
  });
});

test('dragging the price axis stretches the scale around the grabbed price and does not pan time', () => {
  rig((r) => {
    const vp = r.chart.model.getViewport();
    const span = r.span();
    const grabbed = r.priceAt(100);
    r.drag(r.axisX, 100, r.axisX, 200); // 100px down = wider range
    assert.equal(r.chart.model.autoScale, false);
    near(r.span(), span * Math.exp(100 * 0.006), span * 1e-6, 'span');
    assert.deepEqual(r.chart.model.getViewport(), vp, 'the time axis is untouched');
    // The anchor is the price under the pointer at each step, so the grabbed price stays within the dragged band.
    assert.ok(r.priceAt(200) < grabbed + span && r.priceAt(100) > grabbed - span);
    r.drag(r.axisX, 200, r.axisX, 100); // back up = narrower
    near(r.span(), span, span * 1e-6, 'span restored');
    assert.equal(r.chart.model.autoScale, false, 'still manual until reset');
    assert.equal(r.chart.getMeasurements().length, 0);
  });
});

test('a manual scale stays where the user put it when new prices arrive', () => {
  rig((r) => {
    r.drag(r.axisX, 100, r.axisX, 130);
    const top = r.priceAt(0), bottom = r.priceAt(r.plotH);
    r.chart.pushTick({ time: T0 + 300 * 60, price: 500 });
    r.chart.mergeData(bars(50).map((b) => ({ ...b, time: b.time - 3000 })));
    near(r.priceAt(0), top, 1e-9);
    near(r.priceAt(r.plotH), bottom, 1e-9);
  });
});

test('wheel over the price axis scales price; over the plot it still zooms time', () => {
  rig((r) => {
    const vp = r.chart.model.getViewport();
    const span = r.span();
    const anchor = r.priceAt(150);
    r.wheel(r.axisX, 150, 200);
    near(r.span(), span * Math.exp(200 * 0.0018), span * 1e-6);
    near(r.priceAt(150), anchor, span * 1e-6, 'the price under the wheel stays put');
    assert.deepEqual(r.chart.model.getViewport(), vp);
    r.wheel(r.axisX, 150, -200);
    near(r.span(), span, span * 1e-6);
    r.wheel(300, 150, -200);
    assert.ok(r.chart.model.getViewport().spacing > vp.spacing, 'wheel over the plot zooms time');
  });
});

test('in manual mode a drag on the plot moves the chart vertically too; in auto mode it does not', () => {
  rig((r) => {
    const autoTop = r.priceAt(0);
    r.drag(300, 100, 300, 180);
    near(r.priceAt(0), autoTop, 1e-9, 'auto: vertical drag changes nothing');

    r.wheel(r.axisX, 150, 100); // go manual
    const span = r.span();
    const grabbed = r.priceAt(100);
    const right = r.chart.model.getViewport().right;
    r.drag(300, 100, 360, 180);
    near(r.priceAt(180), grabbed, span * 1e-6, 'the price under the finger follows it down');
    near(r.span(), span, span * 1e-6, 'panning does not rescale');
    assert.ok(r.chart.model.getViewport().right < right, 'and the horizontal pan still works');
  });
});

test('double-click on the axis, a click on the corner badge, and setData all return to auto', () => {
  rig((r) => {
    const top = r.priceAt(0);
    const cornerY = r.plotH + 10;

    r.wheel(r.axisX, 150, 300);
    assert.equal(r.chart.model.autoScale, false);
    r.root.dispatch('dblclick', { clientX: r.axisX, clientY: 150 });
    assert.equal(r.chart.model.autoScale, true);
    near(r.priceAt(0), top, 1e-9);

    r.wheel(r.axisX, 150, 300);
    r.pointer('pointermove', r.axisX, cornerY);
    assert.equal(r.root.style.cursor, 'pointer', 'the AUTO badge looks clickable while the scale is manual');
    r.pointer('pointerdown', r.axisX, cornerY);
    r.pointer('pointerup', r.axisX, cornerY);
    assert.equal(r.chart.model.autoScale, true);
    r.pointer('pointermove', r.axisX, cornerY);
    assert.equal(r.root.style.cursor, 'crosshair', 'no badge to click in auto mode');

    r.wheel(r.axisX, 150, 300);
    r.root.dispatch('dblclick', { clientX: r.axisX, clientY: cornerY });
    assert.equal(r.chart.model.autoScale, true);

    r.wheel(r.axisX, 150, 300);
    r.chart.setData(bars(100, 2500)); // another instrument: a stale manual range would show nothing
    assert.equal(r.chart.model.autoScale, true);
    assert.ok(r.priceAt(0) > 2400);

    // a double-click on the axis in auto mode is harmless and does not reset the time view
    r.drag(300, 200, 500, 200);
    const vp = r.chart.model.getViewport();
    r.root.dispatch('dblclick', { clientX: r.axisX, clientY: 150 });
    assert.deepEqual(r.chart.model.getViewport(), vp);
  });
});

test('hovering the axis shows a resize cursor; scale limits hold under extreme input', () => {
  rig((r) => {
    r.pointer('pointermove', r.axisX, 100);
    assert.equal(r.root.style.cursor, 'ns-resize');
    r.pointer('pointermove', 300, 100);
    assert.equal(r.root.style.cursor, 'crosshair');
    for (let i = 0; i < 200; i++) r.wheel(r.axisX, 150, 5000);
    assert.ok(Number.isFinite(r.span()) && r.span() > 0, `span ${r.span()}`);
    for (let i = 0; i < 400; i++) r.wheel(r.axisX, 150, -5000);
    assert.ok(Number.isFinite(r.span()) && r.span() > 0, `span ${r.span()}`);
    r.chart.model.scalePriceBy(NaN);
    r.chart.model.scalePriceBy(0);
    r.chart.model.scalePriceBy(-2);
    r.chart.model.panPriceBy(NaN);
    assert.ok(Number.isFinite(r.priceAt(0)) && Number.isFinite(r.priceAt(r.plotH)), 'garbage factors are ignored');
  });
});

test('price scale on an empty chart: nothing happens, nothing throws', () => {
  const env = installFakeDom();
  try {
    const chart = createChart(env.container as unknown as HTMLElement, { timeframe: '1m' });
    const root = env.container.children[0];
    const L = chart.model.layout();
    root.dispatch('wheel', { clientX: L.plotWidth + 10, clientY: 100, deltaX: 0, deltaY: 300, deltaMode: 0 });
    root.dispatch('dblclick', { clientX: L.plotWidth + 10, clientY: 100 });
    env.flushFrames();
    assert.equal(chart.model.autoScale, true);
    chart.destroy();
  } finally {
    env.uninstall();
  }
});
