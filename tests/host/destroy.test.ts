// destroy() must give back everything createChart() took: DOM listeners, observers, animation frames, DOM nodes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChart } from '../../src/index.ts';
import type { Bar } from '../../src/index.ts';
import { installFakeDom } from './fake-dom.ts';
import type { FakeEnv } from './fake-dom.ts';

const T0 = 1_800_000_000;
const bars = (n: number): Bar[] =>
  Array.from({ length: n }, (_, i) => ({ time: T0 + i * 60, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i }));
const mount = (env: FakeEnv) => createChart(env.container as unknown as HTMLElement, { timeframe: '1m' });

function withDom(options: { resizeObserver?: boolean }, body: (env: FakeEnv) => void): void {
  const env = installFakeDom(options);
  try { body(env); } finally { env.uninstall(); }
}

function assertNothingLeft(env: FakeEnv, label = ''): void {
  assert.equal(env.activeListeners(), 0, `${label} listeners still registered`);
  assert.equal(env.activeObservers(), 0, `${label} observers still observing`);
  assert.equal(env.frames.size, 0, `${label} animation frames still pending`);
  assert.equal(env.container.children.length, 0, `${label} DOM nodes left in the container`);
}

test('createChart acquires listeners, an observer and canvases — destroy() returns all of them', () => {
  withDom({}, (env) => {
    const chart = mount(env);
    assert.ok(env.activeListeners() >= 8, `listeners: ${env.activeListeners()}`);
    assert.equal(env.activeObservers(), 1);
    assert.equal(env.container.children.length, 1);
    const canvases = env.created.filter((el) => el.tag === 'canvas');
    assert.equal(canvases.length, 2);
    assert.ok(canvases.every((c) => c.width > 0 && c.height > 0));

    chart.setData(bars(200));
    chart.pushTick({ time: T0 + 200 * 60 + 5, price: 310 });
    assert.equal(env.frames.size, 1, 'one frame is scheduled no matter how many updates arrived');
    env.flushFrames();
    assert.equal(env.frames.size, 0, 'the loop is on-demand: nothing is scheduled while idle');

    chart.destroy();
    assertNothingLeft(env);
    assert.ok(canvases.every((c) => c.width === 0 && c.height === 0), 'canvas backing stores are released');
    assert.equal(chart.model.store.size, 0, 'the series is dropped');
  });
});

test('destroy() cancels a frame that is still pending', () => {
  withDom({}, (env) => {
    const chart = mount(env);
    chart.setData(bars(50));
    assert.equal(env.frames.size, 1);
    chart.destroy();
    assert.equal(env.frames.size, 0);
    assert.equal(env.framesCancelled, 1);
    assert.equal(env.flushFrames(), 0);
  });
});

test('destroy() is idempotent and every method is inert afterwards', () => {
  withDom({}, (env) => {
    const chart = mount(env);
    chart.setData(bars(50));
    env.flushFrames();
    let events = 0;
    chart.on('visibleRange', () => events++);
    chart.on('crosshair', () => events++);
    chart.destroy();
    chart.destroy();
    chart.destroy();
    const requested = env.framesRequested;

    chart.setData(bars(10));
    assert.equal(chart.mergeData(bars(10)), 0);
    assert.equal(chart.update(bars(1)[0]), 'ignored');
    assert.equal(chart.pushTick({ time: T0, price: 1 }), 'ignored');
    chart.resize();
    chart.resize(640, 480);
    chart.scrollToLive();
    chart.resetView();
    chart.fitContent();
    chart.setTheme({});
    chart.setTitle('x');

    assert.equal(env.framesRequested, requested, 'no frame requested after destroy');
    assert.equal(chart.model.store.size, 0, 'no data accepted after destroy');
    assert.equal(events, 0, 'no event delivered after destroy');
    assertNothingLeft(env);
  });
});

test('input and resize callbacks that fire after destroy() do nothing', () => {
  withDom({}, (env) => {
    const chart = mount(env);
    chart.setData(bars(100));
    env.flushFrames();
    const root = env.container.children[0];
    const observer = [...env.observers][0];
    // Keep references the way a browser might still hold a queued callback.
    const late = [...root.listeners];
    chart.destroy();
    const requested = env.framesRequested;
    for (const l of late) {
      assert.doesNotThrow(() => l.fn({ type: l.type, pointerId: 1, pointerType: 'mouse', button: 0, clientX: 10, clientY: 10, deltaX: 0, deltaY: 5, deltaMode: 0, key: 'ArrowLeft', timeStamp: 1, preventDefault() {} }));
    }
    assert.doesNotThrow(() => observer.callback());
    env.flushFrames();
    assert.equal(env.frames.size, 0);
    assert.ok(env.framesRequested - requested <= late.length, 'late input may request a frame, but…');
    assert.equal(env.created.filter((el) => el.tag === 'canvas').every((c) => c.width === 0), true, '…it must not draw: canvases stay released');
  });
});

test('interaction works before destroy (the fake is wired correctly)', () => {
  withDom({}, (env) => {
    const chart = mount(env);
    chart.setData(bars(300));
    env.flushFrames();
    const root = env.container.children[0];
    let ranges = 0;
    const off = chart.on('visibleRange', () => ranges++);
    root.dispatch('wheel', { clientX: 400, clientY: 200, deltaX: 0, deltaY: -240, deltaMode: 0, ctrlKey: false });
    assert.equal(env.frames.size, 1);
    env.flushFrames();
    assert.ok(ranges >= 1, 'zoom changed the visible range');
    off();
    root.dispatch('keydown', { key: 'ArrowLeft' });
    env.flushFrames();
    assert.equal(ranges, 1, 'unsubscribed handler is not called');
    chart.destroy();
    assertNothingLeft(env);
  });
});

test('fallback without ResizeObserver: the window resize listener is removed too', () => {
  withDom({ resizeObserver: false }, (env) => {
    const chart = mount(env);
    assert.equal(env.observersCreated, 0);
    assert.equal(env.window.listeners.filter((l) => l.type === 'resize').length, 1);
    chart.destroy();
    assert.equal(env.window.listeners.length, 0);
    assertNothingLeft(env);
  });
});

test('create → use → destroy ×50 leaves nothing behind', () => {
  withDom({}, (env) => {
    for (let i = 0; i < 50; i++) {
      const chart = mount(env);
      chart.on('crosshair', () => {});
      chart.setData(bars(500));
      chart.pushTick({ time: T0 + 500 * 60 + i, price: 600 + i });
      if (i % 2) env.flushFrames(); // half of the charts are destroyed with a frame still pending
      env.container.children[0].dispatch('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 100 + i, clientY: 100 });
      chart.destroy();
      assertNothingLeft(env, `round ${i}:`);
    }
    assert.equal(env.created.filter((el) => el.tag === 'canvas').length, 100);
    assert.ok(env.created.every((el) => el.listeners.length === 0 && el.parent === null || el.tag === 'canvas'));
    assert.equal(env.observersCreated, 50);
    assert.equal(env.flushFrames(), 0);
  });
});

test('createChart rejects a missing container instead of failing later', () => {
  withDom({}, () => {
    assert.throws(() => createChart(null as unknown as HTMLElement), /needs a DOM element/);
  });
});
