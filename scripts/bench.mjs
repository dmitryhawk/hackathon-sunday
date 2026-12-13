// Micro-benchmarks of the core, in plain Node (no browser). Run: npm run bench
// Numbers are wall-clock medians on the machine that runs them — good for orders of magnitude, not for marketing.
import { BarStore } from '../src/core/bar-store.ts';
import { ChartModel } from '../src/core/chart-model.ts';

const T0 = 1_500_000_000;
function makeBars(count, step = 60) {
  const bars = new Array(count);
  let price = 100, seed = 42;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < count; i++) {
    const open = price, close = open * (1 + (rnd() - 0.5) * 0.004);
    bars[i] = { time: T0 + i * step, open, close, high: Math.max(open, close) * 1.001, low: Math.min(open, close) * 0.999 };
    price = close;
  }
  return bars;
}
function median(samples) { const s = [...samples].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }
function time(fn, runs = 7) {
  const samples = [];
  for (let i = 0; i < runs; i++) { const t = performance.now(); fn(); samples.push(performance.now() - t); }
  return median(samples);
}
const rows = [];
const add = (name, ms, per, unit) => rows.push({ benchmark: name, total: ms === null ? '' : `${ms.toFixed(ms < 1 ? 3 : 1)} ms`, 'per item': per === undefined ? '' : `${per.toFixed(per < 10 ? 2 : 0)} ${unit}` });

for (const count of [100_000, 1_000_000]) {
  const bars = makeBars(count);
  const label = count >= 1e6 ? '1M' : '100k';
  const maxBars = count + 200_000;
  let store;
  add(`BarStore.setAll ${label} bars`, time(() => { store = new BarStore({ maxBars }); store.setAll(bars); }, 5), undefined);
  add(`  memory of ${label} bars (6 Float64 columns + 1 byte)`, null, (count * (6 * 8 + 1)) / 1048576, 'MB');

  // 100k live ticks at the right edge: 10 ticks per bar, so 10k bars are appended (includes one capacity doubling).
  const last = bars[count - 1];
  const tickOnly = (() => { const s = new BarStore({ maxBars }); s.setAll(bars); const t = performance.now(); for (let i = 0; i < 100_000; i++) s.applyTick({ time: last.time + i * 6, price: last.close + Math.sin(i) }, 60); return performance.now() - t; })();
  add(`applyTick ×100k on ${label} bars (live edge)`, tickOnly, (tickOnly / 100_000) * 1e6, 'ns/tick');

  // Late ticks into old bars (binary search, no shifting).
  const lateOnly = (() => { const s = new BarStore({ maxBars }); s.setAll(bars); const t = performance.now(); for (let i = 0; i < 100_000; i++) s.applyTick({ time: T0 + ((i * 7919) % count) * 60 + 5, price: 100 + (i % 50) }, 60); return performance.now() - t; })();
  add(`applyTick ×100k late ticks into old bars`, lateOnly, (lateOnly / 100_000) * 1e6, 'ns/tick');

  // Out-of-order INSERT in the middle: the worst case, it shifts half of every column.
  const inserts = 200;
  const s2 = new BarStore({ maxBars }); s2.setAll(bars);
  const tIns = performance.now();
  for (let i = 0; i < inserts; i++) s2.upsert({ time: T0 + (count / 2 + i) * 60 + 30, open: 1, high: 2, low: 0.5, close: 1.5 });
  const insMs = performance.now() - tIns;
  add(`upsert ×${inserts} inserts into the middle of ${label}`, insMs, (insMs / inserts) * 1000, 'µs/insert');

  // Replace in the middle (duplicate/correction): no shifting.
  const s3 = new BarStore({ maxBars }); s3.setAll(bars);
  const tRep = performance.now();
  for (let i = 0; i < 100_000; i++) s3.upsert({ ...bars[(i * 7919) % count], close: 100 + (i % 9) });
  const repMs = performance.now() - tRep;
  add(`upsert ×100k replacements in ${label}`, repMs, (repMs / 100_000) * 1e6, 'ns/upsert');
}

// Scene building: what one frame costs in the core, for a 1600×800 chart over a 1M-bar store.
const big = makeBars(1_000_000);
for (const visible of [500, 2000, 5000]) {
  const model = new ChartModel({ timeframe: '1m', maxBars: 1_200_000 });
  model.setSize(1600, 800, 2);
  model.setData(big);
  const { plotWidth } = model.layout();
  model.setViewport({ spacing: plotWidth / visible, right: 600_000 });
  model.buildMainScene(); model.invalidate(); model.buildMainScene(); // warm up, settle the axis width
  const ms = time(() => { model.invalidate(); model.buildMainScene(); }, 201);
  const info = model.visibleRangeInfo();
  add(`buildMainScene, ${info.toIndex - info.fromIndex + 1} visible of 1M bars`, ms, undefined);
  model.setProfile(true);
  const withProfile = time(() => { model.invalidate(); model.buildMainScene(); }, 101);
  add(`  + time-at-price profile`, withProfile, undefined);
  model.setCrosshair({ x: 400, y: 300 });
  add(`  overlay scene (crosshair move)`, time(() => { model.setCrosshair({ x: 400 + Math.random(), y: 300 }); model.buildOverlayScene(); }, 201), undefined);
}

console.log(`node ${process.version}, ${process.arch}`);
console.table(rows);
