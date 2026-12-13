// Behaviour settled after checking on a real phone: the price axis stretches with a finger, a mouse or a pen
// (a touch-only exception was tried and reverted), "pending" vs "missing" hole markers, and the wording of the legend for a candle built from ticks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChart } from '../../src/index.ts';
import { ChartModel } from '../../src/core/chart-model.ts';
import type { Scene } from '../../src/core/scene.ts';
import type { Bar } from '../../src/index.ts';
import { installFakeDom } from './fake-dom.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const bars = (n: number, skip: (i: number) => boolean = () => false): Bar[] =>
  Array.from({ length: n }, (_, i) => ({ time: T0 + i * 60, open: 100, high: 101, low: 99, close: 100.5 })).filter((_, i) => !skip(i));

// ------------------------------------------------------------------------------- price axis and touch

test('price axis: a vertical drag on the axis switches to a manual scale with a finger, a mouse or a pen', () => {
  for (const [pointerType, expectManual] of [['touch', true], ['mouse', true], ['pen', true]] as const) {
    const env = installFakeDom();
    try {
      const chart = createChart(env.container as unknown as HTMLElement, { timeframe: '1m' });
      chart.setData(bars(300));
      env.flushFrames();
      const root = env.container.children[0];
      const L = chart.model.layout();
      const x = L.plotWidth + L.axisWidth / 2;
      const vp = chart.model.getViewport();
      let t = 100;
      const send = (type: string, y: number) => root.dispatch(type, { pointerId: 5, pointerType, button: 0, clientX: x, clientY: y, timeStamp: (t += 20) });
      send('pointerdown', 100);
      send('pointermove', 150);
      send('pointermove', 220);
      send('pointerup', 220);
      env.flushFrames();
      assert.equal(chart.model.autoScale, !expectManual, `${pointerType}: autoScale`);
      assert.deepEqual(chart.model.getViewport(), vp, `${pointerType}: a vertical drag on the axis never pans time`);
      assert.equal(chart.getMeasurements().length, 0);
      if (pointerType === 'touch') assert.equal(chart.model.crosshairInfo(), null, 'and it is not a tap either');
      chart.destroy();
      assert.equal(env.activeListeners(), 0);
    } finally {
      env.uninstall();
    }
  }
});

test('price axis: a manual scale set through the model resets by a double-click / double-tap on the axis', () => {
  const env = installFakeDom();
  try {
    const chart = createChart(env.container as unknown as HTMLElement, { timeframe: '1m' });
    chart.setData(bars(300));
    env.flushFrames();
    const root = env.container.children[0];
    const L = chart.model.layout();
    const x = L.plotWidth + L.axisWidth / 2;
    chart.model.scalePriceBy(2); // what a host control or an integrator can still do
    assert.equal(chart.model.autoScale, false);
    root.dispatch('dblclick', { clientX: x, clientY: 100 });
    assert.equal(chart.model.autoScale, true);
    chart.destroy();
  } finally {
    env.uninstall();
  }
});

// --------------------------------------------------------------------------------- pending vs missing

function mount(history: Bar[]): ChartModel {
  const m = new ChartModel({ timeframe: '1m', title: 'T' });
  m.setSize(1200, 400, 1);
  m.setData(history);
  return m;
}
function frame(m: ChartModel): Scene {
  let s = m.buildMainScene();
  for (let i = 0; i < 4 && m.mainDirty; i++) s = m.buildMainScene();
  return s;
}
const texts = (s: Scene) => s.commands.filter((c) => c.type === 'text').map((c) => c as { text: string; color: string });
const gapLabels = (m: ChartModel) => texts(frame(m)).filter((t) => / (pending|missing)$/.test(t.text));

test('gap markers: a short hole right behind the candle built from ticks is "pending" (muted), an old hole is "missing" (warning)', () => {
  const m = mount(bars(100, (i) => i >= 40 && i < 43)); // 3 bars missing in the middle of history
  assert.equal(m.applyTick({ time: T0 + 102 * 60 + 5, price: 100.7 }), 'appended'); // history ends at 99; live candle at 102
  const labels = gapLabels(m);
  assert.deepEqual(labels.map((l) => l.text).sort(), ['2 pending', '3 missing']);
  const pending = labels.find((l) => l.text === '2 pending')!;
  const missing = labels.find((l) => l.text === '3 missing')!;
  assert.equal(pending.color, m.theme.textMuted);
  assert.equal(missing.color, m.theme.warning);
  assert.notEqual(m.theme.textMuted, m.theme.warning);

  // the next history sync fills the pending bars: the marker disappears, the old hole stays flagged
  m.mergeBars([100, 101].map((i) => ({ time: T0 + i * 60, open: 100, high: 101, low: 99, close: 100.5 })), 'backfill');
  assert.deepEqual(gapLabels(m).map((l) => l.text), ['3 missing']);
});

test('gap markers: a hole behind the live candle that is too old, or behind a history bar, is "missing"', () => {
  const far = mount(bars(100));
  far.applyTick({ time: T0 + 110 * 60, price: 100.7 }); // 10 bars are absent: not a publishing lag any more
  assert.deepEqual(gapLabels(far).map((l) => l.text), ['10 missing']);
  assert.equal(gapLabels(far)[0].color, far.theme.warning);

  const edge = mount(bars(100));
  edge.applyTick({ time: T0 + 104 * 60, price: 100.7 }); // exactly 4 bars: still within the tolerance
  assert.deepEqual(gapLabels(edge).map((l) => l.text), ['4 pending']);
  const over = mount(bars(100));
  over.applyTick({ time: T0 + 105 * 60, price: 100.7 }); // 5 bars: over it
  assert.deepEqual(gapLabels(over).map((l) => l.text), ['5 missing']);

  const hist = mount([...bars(100), { time: T0 + 102 * 60, open: 100, high: 101, low: 99, close: 100.5 }]); // the bar after the hole is history
  assert.deepEqual(gapLabels(hist).map((l) => l.text), ['2 missing']);
});

test('gap markers: both kinds draw a dashed line; no marker without a hole', () => {
  const clean = mount(bars(100));
  clean.applyTick({ time: T0 + 100 * 60 + 1, price: 100.7 });
  assert.deepEqual(gapLabels(clean), []);
  const m = mount(bars(100, (i) => i >= 40 && i < 43));
  m.applyTick({ time: T0 + 102 * 60 + 5, price: 100.7 });
  const dashed = frame(m).commands.filter((c) => c.type === 'lines' && c.dash > 0 && c.count > 0) as { color: string; count: number }[];
  assert.ok(dashed.some((c) => c.color === m.theme.warning && c.count === 1));
  assert.ok(dashed.some((c) => c.color === m.theme.textMuted && c.count === 1));
});

// -------------------------------------------------------------------------------------------- legend

test('legend: a candle built from ticks is labelled "● live candle"; a history bar is not; in replay it reads "● forming"', () => {
  const m = mount(bars(100));
  const overlay = () => { frame(m); return texts(m.buildOverlayScene()).map((t) => t.text); };
  assert.ok(!overlay().some((t) => t.includes('live candle')), 'history only: no label');
  m.applyTick({ time: T0 + 100 * 60 + 1, price: 100.7 });
  assert.ok(overlay().includes('● live candle'));
  assert.ok(!overlay().some((t) => /unconfirmed/i.test(t)), 'the old wording is gone');
  // hovering a history bar hides the label, hovering the live one shows it again
  m.setCrosshair({ x: 200, y: 100 });
  assert.ok(!overlay().includes('● live candle'));
  m.setCrosshair(null);
  // once history confirms the bar the label goes away
  m.mergeBars([{ time: T0 + 100 * 60, open: 100, high: 101, low: 99, close: 100.7 }], 'history');
  assert.ok(!overlay().includes('● live candle'));

  // replay with minute data on a 5m chart: the candle in progress is "forming"
  const five = new ChartModel({ timeframe: '5m', title: 'T' });
  five.setSize(1200, 400, 1);
  five.setData(Array.from({ length: 50 }, (_, i) => ({ time: T0 + i * 300, open: 100, high: 101, low: 99, close: 100.5 })));
  five.startReplay(T0 + 40 * 300, { fineBars: Array.from({ length: 10 }, (_, i) => ({ time: T0 + 40 * 300 + i * 60, open: 100, high: 101, low: 99, close: 100.5 })) });
  five.stepReplay(2);
  let s = five.buildMainScene();
  if (five.mainDirty) s = five.buildMainScene();
  void s;
  const replayTexts = texts(five.buildOverlayScene()).map((t) => t.text);
  assert.ok(replayTexts.includes('● forming'), replayTexts.join(' | '));
  assert.ok(!replayTexts.includes('● live candle'));
});

test('legend: on a narrow chart (phone) the label is dropped rather than overlapping the price', () => {
  const m = new ChartModel({ timeframe: '1m', title: 'T' });
  m.setSize(375, 600, 2);
  m.setData(bars(100));
  m.applyTick({ time: T0 + 100 * 60 + 1, price: 100.7 });
  frame(m);
  const overlay = texts(m.buildOverlayScene()).map((t) => t.text);
  assert.ok(!overlay.includes('● live candle'));
  assert.ok(overlay.some((t) => t.startsWith('C ')), 'the compact legend still shows the close');
});
