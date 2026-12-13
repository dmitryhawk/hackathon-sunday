// Gestures and crosshair events when indicator panes are shown: panes pan and zoom like the plot, everything that
// belongs to the price (drawing, measuring, levels, price-axis scaling) stays in the price plot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChart } from '../../src/index.ts';
import type { Bar, Chart, CrosshairInfo } from '../../src/index.ts';
import { xToIndex } from '../../src/core/scales.ts';
import { installFakeDom } from './fake-dom.ts';
import type { FakeElement, FakeEnv } from './fake-dom.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const bars = (n: number): Bar[] =>
  Array.from({ length: n }, (_, i) => {
    const open = 100 + Math.sin(i / 7) * 5, close = 100 + Math.sin((i + 1) / 7) * 5;
    return { time: T0 + i * 60, open, close, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5 };
  });

interface Rig {
  env: FakeEnv; chart: Chart; root: FakeElement;
  paneY: number; plotY: number; axisX: number;
  pointer(type: string, x: number, y: number, extra?: Record<string, unknown>): void;
  drag(x1: number, y1: number, x2: number, y2: number, extra?: Record<string, unknown>): void;
  click(x: number, y: number): void;
  priceAtTop(): number;
}

function rig(body: (r: Rig) => void): void {
  const env = installFakeDom();
  env.container.rect = { left: 0, top: 0, width: 900, height: 700 };
  let clock = 1000;
  try {
    const chart = createChart(env.container as unknown as HTMLElement, { timeframe: '1m' });
    const root = env.container.children[0];
    root.rect = { left: 0, top: 0, width: 900, height: 700 };
    chart.resize();
    chart.setData(bars(400));
    chart.setIndicators([{ type: 'rsi' }, { type: 'macd' }, { type: 'ema', period: 20 }]);
    env.flushFrames();
    const L = chart.model.layout();
    assert.equal(L.panes.length, 2, 'precondition: two panes are shown');
    const r: Rig = {
      env, chart, root,
      paneY: L.panes[0].top + L.panes[0].height / 2, plotY: L.plotHeight / 2, axisX: L.plotWidth + L.axisWidth / 2,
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
      click(x, y) { r.pointer('pointerdown', x, y); r.pointer('pointerup', x, y); env.flushFrames(); },
      priceAtTop() { env.flushFrames(); chart.model.setCrosshair({ x: 100, y: 0 }); const p = chart.model.crosshairInfo()!.price; chart.model.setCrosshair(null); return p; },
    };
    body(r);
    chart.destroy();
    assert.equal(env.activeListeners(), 0);
    assert.deepEqual(chart.model.layout().panes, [], 'destroy clears the panes');
  } finally {
    env.uninstall();
  }
}

test('pane: a drag pans time exactly like in the plot; a wheel zooms around the cursor', () => {
  rig((r) => {
    const vp = r.chart.model.getViewport();
    r.drag(400, r.paneY, 520, r.paneY + 10);
    near(r.chart.model.getViewport().right, vp.right - 120 / vp.spacing);
    assert.equal(r.chart.model.getViewport().spacing, vp.spacing);
    assert.equal(r.chart.model.autoScale, true, 'the price scale stays automatic');

    const before = r.chart.model.getViewport();
    const plotWidth = r.chart.model.layout().plotWidth;
    const under = xToIndex(before, plotWidth, 300);
    let prevented = 0;
    r.root.dispatch('wheel', { clientX: 300, clientY: r.paneY, deltaX: 0, deltaY: -240, deltaMode: 0, ctrlKey: false, preventDefault: () => { prevented++; } });
    r.env.flushFrames();
    assert.ok(r.chart.model.getViewport().spacing > before.spacing);
    near(xToIndex(r.chart.model.getViewport(), plotWidth, 300), under, 1e-6);
    assert.equal(prevented, 1);
    assert.equal(r.chart.model.autoScale, true, 'a wheel in a pane zooms time, it does not stretch the price');
  });
});

test('pane: clicks, drawing tools and Shift+drag that start in a pane create nothing', () => {
  rig((r) => {
    let clicks = 0, drawings = 0, measures = 0;
    r.chart.on('click', () => clicks++);
    r.chart.on('drawing', () => drawings++);
    r.chart.on('measure', () => measures++);
    r.click(400, r.paneY);
    assert.equal(clicks, 0, 'a click in a pane is not a click on a bar');
    r.chart.setDrawTool('level');
    r.click(400, r.paneY);
    assert.deepEqual(r.chart.getDrawings(), [], 'no level in a pane');
    for (const tool of ['trend', 'zone'] as const) {
      r.chart.setDrawTool(tool);
      r.drag(300, r.paneY - 10, 500, r.paneY + 20);
      assert.deepEqual(r.chart.getDrawings(), [], `${tool} started in a pane draws nothing`);
    }
    r.chart.setDrawTool(null);
    r.drag(300, r.paneY, 500, r.paneY + 20, { shiftKey: true });
    r.chart.setMeasureMode(true);
    r.drag(300, r.paneY, 500, r.paneY + 20);
    assert.deepEqual(r.chart.getMeasurements(), []);
    assert.equal(drawings + measures + clicks, 0);
    // the same gestures in the price plot still work
    r.drag(300, 100, 500, 200);
    assert.equal(r.chart.getMeasurements().length, 1);
    r.chart.setMeasureMode(false);
    r.chart.setDrawTool('level');
    r.click(400, r.plotY);
    assert.equal(r.chart.getDrawings().length, 1);
  });
});

test('pane axis: dragging it changes nothing; a wheel over it zooms time but never the price; the price axis above still scales the price', () => {
  rig((r) => {
    const vp = r.chart.model.getViewport();
    r.drag(r.axisX, r.paneY - 15, r.axisX, r.paneY + 15);
    assert.equal(r.chart.model.autoScale, true, 'the pane axis is not the price axis');
    assert.deepEqual(r.chart.model.getViewport(), vp, 'a drag on the pane axis neither pans nor zooms');
    r.root.dispatch('wheel', { clientX: r.axisX, clientY: r.paneY, deltaX: 0, deltaY: 300, deltaMode: 0 });
    r.env.flushFrames();
    assert.equal(r.chart.model.autoScale, true, 'a wheel over the pane axis does not stretch the price scale');
    assert.ok(r.chart.model.getViewport().spacing < vp.spacing, 'it zooms time, like a wheel over the time axis does');
    const zoomed = r.chart.model.getViewport();
    r.drag(r.axisX, 100, r.axisX, 160);
    assert.equal(r.chart.model.autoScale, false, 'the real price axis still works');
    assert.deepEqual(r.chart.model.getViewport(), zoomed);
    assert.doesNotThrow(() => { r.root.dispatch('dblclick', { clientX: r.axisX, clientY: r.paneY }); r.env.flushFrames(); });
  });
});

test('pane: a double-click resets the view (same as on empty plot space)', () => {
  rig((r) => {
    r.drag(300, r.plotY, 600, r.plotY);
    r.root.dispatch('wheel', { clientX: 300, clientY: r.plotY, deltaX: 0, deltaY: -300, deltaMode: 0 });
    r.env.flushFrames();
    assert.equal(r.chart.model.isAtLiveEdge(), false);
    r.root.dispatch('dblclick', { clientX: 400, clientY: r.paneY });
    r.env.flushFrames();
    assert.equal(r.chart.model.isAtLiveEdge(), true);
  });
});

test('pane: the crosshair event reports null inside a pane and the bar again back in the plot', () => {
  rig((r) => {
    const seen: (CrosshairInfo | null)[] = [];
    r.chart.on('crosshair', (info) => seen.push(info));
    r.pointer('pointermove', 400, r.plotY);
    r.env.flushFrames();
    assert.ok(seen.at(-1) && Number.isFinite(seen.at(-1)!.price));
    r.pointer('pointermove', 400, r.paneY);
    r.env.flushFrames();
    assert.equal(seen.at(-1), null, 'no bar/price payload while the pointer is in a pane');
    r.pointer('pointermove', 410, r.paneY + 5);
    r.env.flushFrames();
    assert.ok(seen.every((s) => s === null || (Number.isFinite(s.price) && Number.isFinite(s.time))), 'never a half-filled payload');
    r.pointer('pointermove', 400, r.plotY);
    r.env.flushFrames();
    assert.ok(seen.at(-1));
    r.pointer('pointerleave', 950, r.paneY);
    r.env.flushFrames();
    assert.equal(seen.at(-1), null);
  });
});


// ---- open finding of review 021 (reported with a patch) -------------------------------------------------

test('manual price scale: a vertical drag inside a pane does not move the PRICE scale', { todo: 'pointermove calls panPriceBy() for any one-finger drag, also when it started in a pane' }, () => {
  rig((r) => {
    r.drag(r.axisX, 100, r.axisX, 140); // manual price scale
    assert.equal(r.chart.model.autoScale, false);
    const top = r.priceAtTop();
    r.drag(400, r.paneY - 20, 400, r.paneY + 20); // a purely vertical drag inside the RSI pane
    near(r.priceAtTop(), top, 1e-9);
  });
});

test('a double-click inside a pane never deletes a drawing or a measurement of the price plot', () => {
  rig((r) => {
    r.chart.setDrawTool('zone');
    r.drag(300, 60, 600, r.plotY * 2 - 60);
    r.chart.setDrawTool(null);
    r.drag(650, 60, 800, r.plotY * 2 - 60, { shiftKey: true });
    r.chart.model.scalePriceBy(0.25, r.plotY); // both now extend below the price plot
    r.env.flushFrames();
    r.root.dispatch('dblclick', { clientX: 450, clientY: r.paneY });
    r.root.dispatch('dblclick', { clientX: 720, clientY: r.paneY });
    r.env.flushFrames();
    assert.equal(r.chart.getDrawings().length, 1, 'the zone survives');
    assert.equal(r.chart.getMeasurements().length, 1, 'the measurement survives');
  });
});

function near(a: number, b: number, eps = 1e-6): void {
  assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
}
