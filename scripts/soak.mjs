// Soak test: 8 hours of a live 1m session compressed into a few seconds, in plain Node.
// The real host (createChart) runs on the counting fake DOM from tests/host, fed by a deterministic mock
// feed wrapped in chaos (duplicates, reordering, late and dropped ticks) on a manual clock.
// Run: npm run soak        (node --expose-gc, so the heap can be measured after a forced collection)
import { createChart } from '../src/index.ts';
import { createMockFeed } from '../src/feed/mock.ts';
import { withChaos } from '../src/feed/chaos.ts';
import { installFakeDom } from '../tests/host/fake-dom.ts';

if (typeof globalThis.gc !== 'function') {
  console.error('Run with --expose-gc (npm run soak) so heap numbers are taken after a forced GC.');
  process.exit(1);
}

const HOURS = Number(process.env.SOAK_HOURS) || 8;
const SYMBOL = 'BTC/USD';
const T_START = Date.UTC(2026, 11, 13, 0, 0, 0);

const heapMB = () => { globalThis.gc(); globalThis.gc(); return process.memoryUsage().heapUsed / 1048576; };
const activeTimers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;

async function soak(label, chartOptions, historyBars, switchTimeframes = true) {
  const timersBefore = activeTimers();
  const heapBefore = heapMB();
  const env = installFakeDom();
  const clock = { ms: T_START };
  const mock = createMockFeed({ seed: 21, now: () => clock.ms, autoStart: false });
  const feed = withChaos(mock, { seed: 3, duplicateRate: 0.1, reorderRate: 0.1, reorderDepth: 3, lateRate: 0.02, lateTickSeconds: 90, dropRate: 0.02 });
  const chart = createChart(env.container, { timeframe: '1m', ...chartOptions });
  const root = env.container.children[0];
  const results = { appended: 0, updated: 0, inserted: 0, ignored: 0 };
  let events = 0;
  chart.on('visibleRange', () => events++);
  chart.on('crosshair', () => events++);

  let timeframe = '1m';
  const load = async (tf, limit) => { timeframe = tf; chart.setData(await feed.history({ symbol: SYMBOL, timeframe: tf, limit }), { timeframe: tf }); };
  await load('1m', historyBars);
  feed.subscribe(SYMBOL, { onTick: (tick) => { results[chart.pushTick(tick)]++; } });
  env.flushFrames();

  const pointer = (type, x, y, extra = {}) => root.dispatch(type, { pointerId: 1, pointerType: 'mouse', button: 0, clientX: x, clientY: y, timeStamp: clock.ms, ...extra });
  const frameMs = () => {
    const model = chart.model;
    for (let i = 0; i < 50; i++) { model.invalidate(); model.buildMainScene(); }
    const t = performance.now();
    for (let i = 0; i < 300; i++) { model.invalidate(); model.buildMainScene(); model.buildOverlayScene(); }
    return (performance.now() - t) / 300;
  };
  const samples = [];
  const sample = (at) => samples.push({
    at,
    'heap MB': heapMB().toFixed(1),
    'frame ms': frameMs().toFixed(3),
    bars: chart.model.store.size,
    listeners: env.activeListeners(),
    timers: activeTimers() - timersBefore,
    'pending frames': env.frames.size,
    measurements: chart.getMeasurements().length,
    heat: chart.model.heatCount,
  });

  const seconds = HOURS * 3600;
  let backfills = 0, cycles = 0, replaySteps = 0;
  const started = performance.now();
  for (let s = 1; s <= seconds; s++) {
    clock.ms += 1000;
    mock.pump(); // → chaos → chart.pushTick
    env.flushFrames(); // the browser would paint here

    if (s % 60 === 0) { // every minute: re-sync the tail from history, like the demo does
      const last = chart.model.store.lastTime;
      const step = timeframe === '1m' ? 60 : 300;
      chart.mergeData(await feed.history({ symbol: SYMBOL, timeframe, from: last - step * 5, limit: 500 }), 'backfill');
      backfills++;
    }

    if (s % 600 === 0) { // every ten minutes: a user session's worth of interaction
      cycles++;
      // pan, zoom, crosshair
      pointer('pointerdown', 500, 200); pointer('pointermove', 620, 200); pointer('pointerup', 620, 200);
      root.dispatch('wheel', { clientX: 300, clientY: 150, deltaX: 0, deltaY: -240, deltaMode: 0 });
      root.dispatch('wheel', { clientX: 300, clientY: 150, deltaX: 0, deltaY: 240, deltaMode: 0 });
      pointer('pointermove', 333, 111);
      env.flushFrames();
      // timeframe there and back
      if (switchTimeframes) { // reloading history resets the store, so one run skips this to let it grow all session
        await load('5m', historyBars);
        env.flushFrames();
        await load('1m', historyBars);
      }
      // replay: start, 200 steps, stop (live ticks keep arriving in the real session; here the clock is paused)
      chart.replay.start(chart.model.store.time(Math.max(0, chart.model.store.size - 300)));
      for (let i = 0; i < 200; i++) { if (chart.replay.step()) replaySteps++; if (i % 20 === 0) env.flushFrames(); }
      chart.replay.play(30); // owns an interval for a moment…
      chart.replay.stop(); // …which stop must release
      // a pinned measurement (kept), compare lines on and off, heat layer replaced and appended
      chart.setMeasureMode(true);
      pointer('pointerdown', 200, 120); pointer('pointermove', 320, 220); pointer('pointerup', 320, 220);
      chart.setMeasureMode(false);
      if (cycles % 2 === 0) chart.clearMeasurements();
      const other = await feed.history({ symbol: 'ETH/USD', timeframe: '1m', limit: 500 });
      chart.setCompare([{ id: 'ETH/USD', bars: other }]);
      chart.pushCompareTick('ETH/USD', { time: clock.ms / 1000, price: other[other.length - 1].close });
      env.flushFrames();
      chart.setCompare([]);
      const { events: liq } = await mock.liquidations(SYMBOL, clock.ms / 1000 - 6 * 3600);
      chart.setHeat(liq.map((e) => ({ time: e.time, price: e.price, value: e.size, side: e.side === 'long' ? 'down' : 'up' })), { label: 'Liquidations · mock', unit: 'BTC' });
      for (let i = 0; i < 50; i++) chart.addHeat([{ time: clock.ms / 1000, price: other[0].close, value: 1 }]);
      chart.setProfile(cycles % 2 === 1);
      chart.exportData({ range: 'all' });
      chart.describe();
      pointer('pointerleave', 900, 111);
      chart.scrollToLive();
      env.flushFrames();
    }

    if (s === 600) sample('10 min');
    if (s === Math.floor(seconds / 4)) sample(`${HOURS / 4} h`);
    if (s === Math.floor(seconds / 2)) sample(`${HOURS / 2} h`);
    if (s === Math.floor((seconds * 3) / 4)) sample(`${(HOURS * 3) / 4} h`);
    if (s === seconds) sample(`${HOURS} h`);
  }
  const wallMs = performance.now() - started;
  const chaos = feed.stats();

  feed.destroy();
  chart.destroy();
  const leftovers = { listeners: env.activeListeners(), observers: env.activeObservers(), frames: env.frames.size, nodes: env.container.children.length, timers: activeTimers() - timersBefore };
  env.uninstall();
  const heapAfter = heapMB();

  console.log(`\n=== ${label}: ${HOURS} h of 1m live in ${(wallMs / 1000).toFixed(1)} s wall time`);
  console.table(samples);
  console.log(`ticks delivered ${chaos.delivered} (duplicated ${chaos.duplicated}, reordered ${chaos.reordered}, late ${chaos.late}, dropped ${chaos.dropped});`
    + ` chart: appended ${results.appended}, updated ${results.updated}, inserted ${results.inserted}, ignored ${results.ignored}`);
  console.log(`backfills ${backfills}, interaction cycles ${cycles}, replay steps ${replaySteps}, events emitted ${events}, canvases created ${env.created.filter((e) => e.tag === 'canvas').length}`);
  console.log(`after destroy: ${JSON.stringify(leftovers)}; heap before create ${heapBefore.toFixed(1)} MB → after destroy ${heapAfter.toFixed(1)} MB (Δ ${(heapAfter - heapBefore).toFixed(1)} MB)`);

  const heaps = samples.map((r) => Number(r['heap MB']));
  const frames = samples.map((r) => Number(r['frame ms']));
  const verdict = [];
  // "Not growing" = the last sample is not meaningfully above the first settled one.
  if (heaps.at(-1) - heaps[0] > 5) verdict.push(`heap grew ${(heaps.at(-1) - heaps[0]).toFixed(1)} MB between 10 min and ${HOURS} h`);
  if (frames.at(-1) > frames[0] * 2 + 0.05) verdict.push(`frame time grew from ${frames[0]} to ${frames.at(-1)} ms`);
  if (Object.values(leftovers).some((v) => v !== 0)) verdict.push('resources left after destroy');
  if (heapAfter - heapBefore > 3) verdict.push(`heap not released after destroy (Δ ${(heapAfter - heapBefore).toFixed(1)} MB)`);
  if (samples.some((r) => r.timers !== 0 || r['pending frames'] !== 0)) verdict.push('timers or frames were pending at a sample point');
  console.log(verdict.length ? 'VERDICT: FAIL — ' + verdict.join('; ') : 'VERDICT: ok — memory and frame time are flat, everything is released on destroy');
  return verdict.length === 0;
}

const ok1 = await soak('default (maxBars 200 000, 1000 bars of history)', {}, 1000);
const ok2 = await soak('small store (maxBars 2000, 2000 bars of history → trimming on every new bar)', { maxBars: 2000 }, 2000);
const ok3 = await soak('no timeframe switches (the store only grows: every new minute is kept)', {}, 1000, false);
process.exit(ok1 && ok2 && ok3 ? 0 : 1);
