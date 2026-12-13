// Drawing tools in the host: which gesture does what, and that tools do not steal each other's gestures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChart } from '../../src/index.ts';
import type { Bar, Chart, ChartOptions, Drawing } from '../../src/index.ts';
import { installFakeDom } from './fake-dom.ts';
import type { FakeElement, FakeEnv } from './fake-dom.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const bars = (n: number): Bar[] =>
  Array.from({ length: n }, (_, i) => {
    const open = 100 + Math.sin(i / 7) * 5, close = 100 + Math.sin((i + 1) / 7) * 5;
    return { time: T0 + i * 60, open, close, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5 };
  });

interface Rig {
  env: FakeEnv;
  chart: Chart;
  root: FakeElement;
  events: Drawing[][];
  pointer(type: string, x: number, y: number, extra?: Record<string, unknown>): void;
  drag(x1: number, y1: number, x2: number, y2: number, extra?: Record<string, unknown>): void;
  click(x: number, y: number, extra?: Record<string, unknown>): void;
  dbl(x: number, y: number): void;
  /** Pixel y of a price, recovered through the crosshair. */
  yOf(price: number): number;
}

function rig(options: ChartOptions, body: (r: Rig) => void): void {
  const env = installFakeDom();
  let clock = 1000;
  try {
    const chart = createChart(env.container as unknown as HTMLElement, { timeframe: '1m', ...options });
    chart.setData(bars(300));
    env.flushFrames();
    const root = env.container.children[0];
    const events: Drawing[][] = [];
    chart.on('drawing', (list) => events.push(list));
    const r: Rig = {
      env, chart, root, events,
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
      click(x, y, extra = {}) {
        r.pointer('pointerdown', x, y, extra);
        r.pointer('pointerup', x, y, extra);
        env.flushFrames();
      },
      dbl(x, y) {
        root.dispatch('dblclick', { clientX: x, clientY: y });
        env.flushFrames();
      },
      yOf(price) {
        env.flushFrames();
        const { plotHeight } = chart.model.layout();
        let lo = 0, hi = plotHeight;
        for (let k = 0; k < 40; k++) {
          const mid = (lo + hi) / 2;
          chart.model.setCrosshair({ x: 100, y: mid });
          if (chart.model.crosshairInfo()!.price > price) lo = mid; else hi = mid;
        }
        chart.model.setCrosshair(null);
        return (lo + hi) / 2;
      },
    };
    body(r);
    chart.destroy();
    assert.equal(env.activeListeners(), 0);
  } finally {
    env.uninstall();
  }
}

test('trend and zone tools: a drag draws, and does not pan, measure or click', () => {
  for (const tool of ['trend', 'zone'] as const) {
    rig({}, (r) => {
      let clicks = 0, measures = 0;
      r.chart.on('click', () => clicks++);
      r.chart.on('measure', () => measures++);
      const vp = r.chart.model.getViewport();
      r.chart.setDrawTool(tool);
      r.drag(200, 120, 420, 260);
      assert.deepEqual(r.chart.model.getViewport(), vp, `${tool}: the viewport did not move`);
      const list = r.chart.getDrawings();
      assert.equal(list.length, 1);
      assert.equal(list[0].type, tool);
      assert.ok(list[0].toTime > list[0].fromTime && list[0].toPrice < list[0].fromPrice, 'dragged right and down');
      assert.deepEqual(r.events.at(-1), list);
      assert.equal(r.chart.getMeasurements().length, 0);
      assert.equal(measures + clicks, 0);
      // the tool stays armed: a second drag draws a second one
      r.drag(450, 100, 520, 140);
      assert.equal(r.chart.getDrawings().length, 2);
      // a click or 3px of jitter draws nothing; a cancelled gesture draws nothing
      r.click(300, 300);
      r.pointer('pointerdown', 300, 300); r.pointer('pointermove', 302, 301); r.pointer('pointerup', 302, 301);
      r.pointer('pointerdown', 300, 300); r.pointer('pointermove', 400, 350); r.pointer('pointercancel', 400, 350);
      assert.equal(r.chart.getDrawings().length, 2);
      // switching the tool off mid-drag drops the draft, and the drag that follows pans again
      r.pointer('pointerdown', 300, 300); r.pointer('pointermove', 400, 350);
      r.chart.setDrawTool(null);
      r.pointer('pointerup', 400, 350);
      assert.equal(r.chart.getDrawings().length, 2);
      r.drag(300, 320, 380, 320);
      assert.notDeepEqual(r.chart.model.getViewport(), vp);
    });
  }
});

test('level tool: a click places a level at the clicked price; a drag with the level tool is an ordinary pan', () => {
  rig({}, (r) => {
    r.chart.setDrawTool('level');
    const vp = r.chart.model.getViewport();
    r.click(300, 150);
    const [level] = r.chart.getDrawings();
    assert.equal(level.type, 'level');
    assert.ok(Math.abs(r.yOf(level.fromPrice) - 150) < 0.5, 'at the price under the click');
    assert.equal(r.events.length, 1);
    assert.deepEqual(r.chart.model.getViewport(), vp);
    r.drag(300, 200, 420, 200);
    assert.equal(r.chart.getDrawings().length, 1, 'a drag does not place a level');
    assert.ok(r.chart.model.getViewport().right < vp.right, 'it pans');
    // clicks outside the plot (price axis, time axis) place nothing
    const L = r.chart.model.layout();
    r.click(L.plotWidth + 10, 100);
    r.click(300, L.plotHeight + 10);
    assert.equal(r.chart.getDrawings().length, 1);
    assert.equal(r.chart.model.autoScale, true);
  });
});

test('no tool: dragging a level moves the level, not the chart; dragging elsewhere pans', () => {
  rig({}, (r) => {
    r.chart.setDrawTool('level');
    r.click(300, 150);
    r.chart.setDrawTool(null);
    const before = r.chart.getDrawings()[0];
    const vp = r.chart.model.getViewport();
    const events = r.events.length;

    r.drag(500, 151, 560, 230); // grabbed within a few px of the line, anywhere along it
    const after = r.chart.getDrawings()[0];
    assert.deepEqual(r.chart.model.getViewport(), vp, 'the chart did not move');
    assert.equal(after.id, before.id);
    assert.ok(after.fromPrice < before.fromPrice);
    assert.ok(Math.abs(r.yOf(after.fromPrice) - 230) < 0.5, 'the level is where it was dropped');
    assert.equal(r.events.length, events + 1, 'one `drawing` event for the move');
    assert.equal(r.chart.getMeasurements().length, 0);

    r.drag(500, 100, 560, 100); // away from the level
    assert.ok(r.chart.model.getViewport().right < vp.right);
    assert.deepEqual(r.chart.getDrawings()[0], after);

    // a click on the level without moving changes nothing and announces nothing
    const n = r.events.length;
    r.click(400, 230);
    assert.deepEqual(r.chart.getDrawings()[0], after);
    assert.equal(r.events.length, n);
    // hovering it shows a grab cursor
    r.pointer('pointermove', 400, 231);
    assert.notEqual(r.root.style.cursor, 'crosshair');
    r.pointer('pointermove', 400, 100);
    assert.equal(r.root.style.cursor, 'crosshair');
  });
});

test('double-click removes the drawing under the pointer — not the view, not a measurement under it', () => {
  rig({}, (r) => {
    r.drag(200, 100, 400, 300, { shiftKey: true }); // a measurement first
    r.chart.setDrawTool('zone');
    r.drag(250, 150, 350, 250); // a zone inside the measurement
    r.chart.setDrawTool('trend');
    r.drag(500, 100, 600, 200);
    r.chart.setDrawTool(null);
    assert.equal(r.chart.getMeasurements().length, 1);
    assert.equal(r.chart.getDrawings().length, 2);

    r.drag(700, 350, 650, 350);
    r.env.flushFrames();
    const vp = r.chart.model.getViewport();
    r.dbl(300 - 50, 200); // inside the zone and the measurement (both moved 50px left with the pan)
    assert.deepEqual(r.chart.getDrawings().map((d) => d.type), ['trend'], 'the zone is gone');
    assert.equal(r.chart.getMeasurements().length, 1, 'the measurement under it stays');
    assert.deepEqual(r.chart.model.getViewport(), vp, 'the view is not reset');

    r.dbl(300 - 50, 200); // now only the measurement is there
    assert.equal(r.chart.getMeasurements().length, 0);
    assert.equal(r.chart.getDrawings().length, 1, 'and removing a measurement leaves drawings alone');
    assert.deepEqual(r.chart.model.getViewport(), vp);

    r.dbl(550 - 50, 150); // on the trend segment
    assert.deepEqual(r.chart.getDrawings(), []);
    assert.deepEqual(r.events.at(-1), []);
    r.dbl(100, 350); // empty space: the usual view reset
    assert.equal(r.chart.model.isAtLiveEdge(), true);
  });
});

test('with no tool selected everything else works as before: Shift+drag measures, the axis scales, the compare anchor drags', () => {
  rig({}, (r) => {
    r.chart.setDrawTool('level');
    r.click(300, 150);
    r.chart.setDrawTool(null);
    const vp = r.chart.model.getViewport();

    r.drag(200, 100, 380, 200, { shiftKey: true });
    assert.equal(r.chart.getMeasurements().length, 1);
    r.drag(200, 149, 380, 260, { shiftKey: true }); // Shift+drag that STARTS on the level still measures
    assert.equal(r.chart.getMeasurements().length, 2);
    assert.equal(r.chart.getDrawings().length, 1);
    assert.deepEqual(r.chart.model.getViewport(), vp);

    const L = r.chart.model.layout();
    const levelPrice = r.chart.getDrawings()[0].fromPrice;
    r.drag(L.plotWidth + 20, 100, L.plotWidth + 20, 180); // price axis
    assert.equal(r.chart.model.autoScale, false);
    assert.equal(r.chart.getDrawings()[0].fromPrice, levelPrice, 'the level keeps its price when the scale is stretched');

    r.chart.setCompare([{ id: 'X', bars: bars(300).map((b) => ({ ...b, close: b.close * 3 })) }]);
    r.chart.setCompareAnchor(T0 + 240 * 60);
    r.env.flushFrames();
    const ax = r.chart.model.compareAnchorX()!;
    const anchor = r.chart.getCompare().anchor!;
    r.chart.setDrawTool('trend');
    r.drag(ax + 1, 300, ax + 1 + 10 * vp.spacing, 320); // the anchor wins even with a drawing tool armed
    assert.equal(r.chart.getCompare().anchor, anchor + 600);
    assert.equal(r.chart.getDrawings().length, 1, 'no trend line was drawn by that drag');
  });
});

test('measure mode and a drawing tool together: the drawing tool wins, nothing is created twice', () => {
  rig({}, (r) => {
    r.chart.setMeasureMode(true);
    r.chart.setDrawTool('zone');
    r.drag(200, 100, 380, 200);
    assert.equal(r.chart.getDrawings().length, 1);
    assert.equal(r.chart.getMeasurements().length, 0);
    r.chart.setDrawTool(null);
    r.drag(200, 220, 380, 300);
    assert.equal(r.chart.getMeasurements().length, 1, 'measure mode is still on underneath');
    assert.equal(r.chart.getDrawings().length, 1);
  });
});

test('touch: a second finger cancels the drawing and pinches instead; pageScroll + tool → touch-action none', () => {
  rig({ pageScroll: true }, (r) => {
    const touch = (id: number) => ({ pointerType: 'touch', pointerId: id });
    assert.equal(r.root.style.touchAction, 'pan-y');
    r.chart.setDrawTool('trend');
    assert.equal(r.root.style.touchAction, 'none', 'drawing needs vertical drags');
    r.pointer('pointerdown', 300, 200, touch(1));
    r.pointer('pointermove', 360, 240, touch(1));
    r.pointer('pointerdown', 500, 200, touch(2));
    const spacing = r.chart.model.getViewport().spacing;
    r.pointer('pointermove', 620, 200, touch(2));
    assert.ok(r.chart.model.getViewport().spacing > spacing, 'two fingers pinch');
    r.pointer('pointerup', 620, 200, touch(2));
    r.pointer('pointerup', 360, 240, touch(1));
    assert.deepEqual(r.chart.getDrawings(), []);
    assert.equal(r.events.length, 0);
    // one finger alone draws
    r.pointer('pointerdown', 300, 200, touch(3));
    r.pointer('pointermove', 400, 260, touch(3));
    r.pointer('pointerup', 400, 260, touch(3));
    assert.equal(r.chart.getDrawings().length, 1);
    assert.equal(r.chart.model.crosshairInfo(), null);
    r.chart.setDrawTool(null);
    assert.equal(r.root.style.touchAction, 'pan-y');
    r.chart.setMeasureMode(true);
    r.chart.setDrawTool('zone');
    r.chart.setDrawTool(null);
    assert.equal(r.root.style.touchAction, 'none', 'measure mode alone still needs it');
    r.chart.setDrawTool('bogus' as never);
    r.drag(300, 100, 400, 200);
    assert.equal(r.chart.getDrawings().length, 1, 'an unknown tool is no tool');
  });
});

test('a level dragged by touch is grabbed from further away than by mouse', () => {
  rig({}, (r) => {
    r.chart.setDrawTool('level');
    r.click(300, 150);
    r.chart.setDrawTool(null);
    const vp = r.chart.model.getViewport();
    const price = r.chart.getDrawings()[0].fromPrice;
    r.drag(400, 161, 400, 220); // 11px away: too far for a mouse → pans (vertically nothing in auto scale)
    assert.equal(r.chart.getDrawings()[0].fromPrice, price);
    r.drag(400, 161, 400, 220, { pointerType: 'touch', pointerId: 4 }); // a finger gets 14px
    assert.ok(r.chart.getDrawings()[0].fromPrice < price);
    assert.deepEqual(r.chart.model.getViewport(), vp);
  });
});

test('new series clears drawings, a timeframe switch keeps them; clearDrawings and destroy', () => {
  rig({}, (r) => {
    r.chart.setDrawTool('trend');
    r.drag(200, 120, 420, 260);
    r.chart.setDrawTool('level');
    r.click(300, 150);
    r.chart.setDrawTool(null);
    const drawn = r.chart.getDrawings();
    assert.equal(drawn.length, 2);
    const five: Bar[] = [];
    for (let i = 0; i < 60; i++) five.push({ time: T0 + i * 300, open: 100, high: 105, low: 95, close: 101 });
    r.chart.setData(five, { timeframe: '5m' });
    assert.deepEqual(r.chart.getDrawings(), drawn, 'same instrument, other timeframe: drawings stay');
    r.chart.setData(bars(100).map((b) => ({ ...b, open: 2500, high: 2501, low: 2499, close: 2500 })));
    assert.deepEqual(r.chart.getDrawings(), [], 'another instrument: its levels would be meaningless');

    r.chart.setDrawTool('zone');
    r.drag(200, 120, 420, 260);
    const n = r.events.length;
    r.chart.clearDrawings();
    assert.deepEqual(r.chart.getDrawings(), []);
    assert.equal(r.events.length, n + 1);
    assert.deepEqual(r.events.at(-1), []);

    r.drag(200, 120, 420, 260);
    r.chart.setIndicators([{ type: 'ema', period: 20 }]);
    assert.equal(r.chart.getIndicators().length, 1);
    r.chart.destroy();
    assert.deepEqual(r.chart.getDrawings(), []);
    assert.deepEqual(r.chart.getIndicators(), []);
    assert.deepEqual(r.chart.model.getDrawings(), [], 'the model was disposed too');
    const frames = r.env.framesRequested, events = r.events.length;
    r.chart.setDrawTool('trend');
    r.chart.setIndicators([{ type: 'sma', period: 5 }]);
    r.chart.clearDrawings();
    r.pointer('pointerdown', 200, 120); r.pointer('pointermove', 300, 200); r.pointer('pointerup', 300, 200);
    assert.equal(r.env.framesRequested, frames, 'inert after destroy');
    assert.equal(r.events.length, events);
    assert.deepEqual(r.chart.getIndicators(), []);
  });
});
