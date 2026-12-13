// Safari sends trackpad pinches as gesturestart / gesturechange / gestureend (not as wheel + ctrlKey like Chromium
// and Firefox). `scale` is CUMULATIVE since gesturestart, so the host must apply ratios, not multiply every event.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChart } from '../../src/index.ts';
import type { Bar } from '../../src/index.ts';
import { xToIndex } from '../../src/core/scales.ts';
import { installFakeDom } from './fake-dom.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const near = (a: number, b: number, eps: number, label = '') => assert.ok(Math.abs(a - b) <= eps, `${label} ${a} ≉ ${b}`);
const bars = (n: number): Bar[] => Array.from({ length: n }, (_, i) => ({ time: T0 + i * 60, open: 100, high: 101, low: 99, close: 100 + (i % 3) }));

function setup(options: { pageScroll?: boolean } = {}) {
  const env = installFakeDom();
  const chart = createChart(env.container as unknown as HTMLElement, { timeframe: '1m', ...options });
  chart.setData(bars(500));
  env.flushFrames();
  const root = env.container.children[0];
  // scroll into history so zooming in and out both have room
  root.dispatch('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 200, clientY: 200, timeStamp: 1 });
  root.dispatch('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 700, clientY: 200, timeStamp: 2 });
  root.dispatch('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 700, clientY: 200, timeStamp: 3 });
  env.flushFrames();
  let prevented = 0;
  const gesture = (type: string, scale: number, x = 300, y = 150) =>
    root.dispatch(type, { scale, rotation: 0, clientX: x, clientY: y, preventDefault: () => { prevented++; } });
  const indexAt = (x: number) => xToIndex(chart.model.getViewport(), chart.model.layout().plotWidth, x);
  return { env, chart, root, gesture, indexAt, prevented: () => prevented };
}

test('Safari pinch: gesturechange 1 → 1.5 multiplies spacing by 1.5 and keeps the bar under the cursor', () => {
  const t = setup();
  try {
    const spacing = t.chart.model.getViewport().spacing;
    const under = t.indexAt(300);
    t.gesture('gesturestart', 1);
    t.gesture('gesturechange', 1.1);
    t.gesture('gesturechange', 1.3);
    t.gesture('gesturechange', 1.5);
    near(t.chart.model.getViewport().spacing, spacing * 1.5, 1e-6, 'spacing (scale is cumulative, not per event)');
    near(t.indexAt(300), under, 1e-6, 'bar under the cursor');
    t.gesture('gestureend', 1.5);
    near(t.chart.model.getViewport().spacing, spacing * 1.5, 1e-6, 'gestureend applies nothing extra');
    assert.ok(t.prevented() >= 4, `preventDefault calls: ${t.prevented()} — otherwise Safari zooms the whole page`);
    assert.equal(t.env.frames.size <= 1, true);

    // a second, independent pinch starts from scale 1 again: pinch in to half
    t.gesture('gesturestart', 1);
    t.gesture('gesturechange', 0.5);
    t.gesture('gestureend', 0.5);
    near(t.chart.model.getViewport().spacing, spacing * 0.75, 1e-6, 'second gesture is relative to its own start');
    near(t.indexAt(300), under, 1e-6, 'bar under the cursor after pinching in');
  } finally {
    t.chart.destroy();
    t.env.uninstall();
  }
});

test('Safari pinch: garbage scale values and a gesturechange without a start are harmless', () => {
  const t = setup();
  try {
    const vp = t.chart.model.getViewport();
    for (const scale of [NaN, 0, -1, Infinity]) {
      t.gesture('gesturestart', 1);
      t.gesture('gesturechange', scale);
      t.gesture('gestureend', scale);
    }
    const after = t.chart.model.getViewport();
    assert.ok(Number.isFinite(after.spacing) && Number.isFinite(after.right), JSON.stringify(after));
    assert.equal(after.spacing, vp.spacing, 'nonsense scales do not zoom');
    t.gesture('gesturechange', 2); // no gesturestart before it
    assert.ok(Number.isFinite(t.chart.model.getViewport().spacing));
  } finally {
    t.chart.destroy();
    t.env.uninstall();
  }
});

test('Safari pinch works in embedded mode too (a pinch is never a page scroll)', () => {
  const t = setup({ pageScroll: true });
  try {
    const spacing = t.chart.model.getViewport().spacing;
    t.gesture('gesturestart', 1);
    t.gesture('gesturechange', 2);
    t.gesture('gestureend', 2);
    near(t.chart.model.getViewport().spacing, spacing * 2, 1e-6);
    assert.ok(t.prevented() >= 2);
  } finally {
    t.chart.destroy();
    t.env.uninstall();
  }
});

test('gesture listeners are registered and all of them are removed by destroy()', () => {
  const env = installFakeDom();
  try {
    const chart = createChart(env.container as unknown as HTMLElement, { timeframe: '1m' });
    const root = env.container.children[0];
    const types = new Set(root.listeners.map((l) => l.type));
    for (const type of ['gesturestart', 'gesturechange', 'gestureend']) assert.ok(types.has(type), `${type} listener`);
    chart.destroy();
    assert.equal(env.activeListeners(), 0);
    assert.doesNotThrow(() => root.dispatch('gesturechange', { scale: 2, clientX: 1, clientY: 1 }));
  } finally {
    env.uninstall();
  }
});
