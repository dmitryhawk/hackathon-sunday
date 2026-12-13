import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BarStore } from '../../src/core/bar-store.ts';
import { bollinger, ema, macd, normalizePeriod, rsi, sma } from '../../src/core/indicators.ts';

const T0 = 1_800_000_000;
function storeOf(closes: number[], maxBars = 2_000_000): BarStore {
  const s = new BarStore({ maxBars, capacity: closes.length });
  s.setAll(closes.map((c, i) => ({ time: T0 + i * 60, open: c, high: c, low: c, close: c })));
  return s;
}
const near = (a: number, b: number, eps = 1e-12, label = '') => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${label} ${a} ≉ ${b}`);
const nanPrefix = (a: Float64Array) => { let i = 0; while (i < a.length && Number.isNaN(a[i])) i++; return i; };
const noNaNAfter = (a: Float64Array, from: number) => { for (let i = from; i < a.length; i++) assert.ok(Number.isFinite(a[i]), `index ${i}`); };

const CLOSES = [10, 11, 13, 12, 15, 14, 18, 17];

test('SMA: hand calculation on 8 bars', () => {
  const s = storeOf(CLOSES);
  const r = sma(s, 3);
  assert.equal(r.length, 8);
  assert.equal(nanPrefix(r), 2);
  // (10+11+13)/3, (11+13+12)/3, (13+12+15)/3, (12+15+14)/3, (15+14+18)/3, (14+18+17)/3
  const expected = [34 / 3, 12, 40 / 3, 41 / 3, 47 / 3, 49 / 3];
  expected.forEach((v, i) => near(r[i + 2], v, 1e-14, `sma[${i + 2}]`));
  const whole = sma(s, 8);
  assert.equal(nanPrefix(whole), 7);
  near(whole[7], 110 / 8);
});

test('EMA: hand calculation on 8 bars, seeded with the SMA of the first `period` closes', () => {
  const r = ema(storeOf(CLOSES), 3); // k = 0.5
  assert.equal(nanPrefix(r), 2);
  const seed = 34 / 3;
  const e3 = seed + (12 - seed) * 0.5;
  const e4 = e3 + (15 - e3) * 0.5;
  const e5 = e4 + (14 - e4) * 0.5;
  const e6 = e5 + (18 - e5) * 0.5;
  const e7 = e6 + (17 - e6) * 0.5;
  [seed, e3, e4, e5, e6, e7].forEach((v, i) => near(r[i + 2], v, 1e-14, `ema[${i + 2}]`));
  near(r[7], 16.416666666666668, 1e-12); // 11.333 → 11.667 → 13.333 → 13.667 → 15.833 → 16.417
  // period 4: k = 0.4, seed (10+11+13+12)/4 = 11.5
  const r4 = ema(storeOf(CLOSES), 4);
  assert.equal(nanPrefix(r4), 3);
  near(r4[3], 11.5);
  near(r4[4], 11.5 + (15 - 11.5) * 0.4);
});

test('Bollinger: hand calculation, population standard deviation (divisor = period)', () => {
  const b = bollinger(storeOf(CLOSES), 4, 2);
  for (const a of [b.middle, b.upper, b.lower]) { assert.equal(a.length, 8); assert.equal(nanPrefix(a), 3); }
  // window 10, 11, 13, 12: mean 11.5, deviations² 2.25 + 0.25 + 2.25 + 0.25 = 5 → σ = sqrt(5/4)
  near(b.middle[3], 11.5);
  near(b.upper[3], 11.5 + 2 * Math.sqrt(1.25), 1e-13);
  near(b.lower[3], 11.5 - 2 * Math.sqrt(1.25), 1e-13);
  // window 11, 13, 12, 15: mean 12.75, Σd² = 3.0625 + 0.0625 + 0.5625 + 5.0625 = 8.75
  near(b.middle[4], 12.75);
  near(b.upper[4] - b.middle[4], 2 * Math.sqrt(8.75 / 4), 1e-13);
  // last window 15, 14, 18, 17: mean 16, Σd² = 1 + 4 + 4 + 1 = 10
  near(b.middle[7], 16);
  near(b.upper[7], 16 + 2 * Math.sqrt(2.5), 1e-13);
  near(b.lower[7], 16 - 2 * Math.sqrt(2.5), 1e-13);
  // the middle band IS the SMA; the multiplier scales the width; the default multiplier is 2
  const m = sma(storeOf(CLOSES), 4);
  for (let i = 3; i < 8; i++) near(b.middle[i], m[i], 1e-14);
  const wide = bollinger(storeOf(CLOSES), 4, 3);
  near(wide.upper[7] - wide.middle[7], 1.5 * (b.upper[7] - b.middle[7]), 1e-13);
  assert.deepEqual([...bollinger(storeOf(CLOSES), 4).upper.slice(3)], [...b.upper.slice(3)]);
  // sample deviation (divisor n − 1) would give sqrt(10/3) here — make sure that is NOT what we compute
  assert.ok(Math.abs((b.upper[7] - 16) / 2 - Math.sqrt(10 / 3)) > 0.1);
});

test('period 1: SMA = EMA = close, bands collapse onto the price', () => {
  const s = storeOf(CLOSES);
  const b = bollinger(s, 1);
  for (let i = 0; i < 8; i++) {
    assert.equal(sma(s, 1)[i], CLOSES[i]);
    assert.equal(ema(s, 1)[i], CLOSES[i]);
    assert.equal(b.middle[i], CLOSES[i]);
    assert.equal(b.upper[i], CLOSES[i]);
    assert.equal(b.lower[i], CLOSES[i]);
  }
});

test('period handling: fractional → rounded, < 1 or unusable → 1, longer than the series → all NaN', () => {
  const s = storeOf(CLOSES);
  assert.deepEqual([2.4, 2.5, 3.49, 0, -5, 0.4, NaN, Infinity, 1e9].map(normalizePeriod), [2, 3, 3, 1, 1, 1, 1, 1, 1e9]);
  assert.deepEqual([...sma(s, 2.6)], [...sma(s, 3)]);
  assert.deepEqual([...ema(s, 3.4)], [...ema(s, 3)]);
  assert.deepEqual([...sma(s, 0)], CLOSES);
  assert.deepEqual([...sma(s, -7)], CLOSES);
  assert.deepEqual([...ema(s, NaN)], CLOSES);
  for (const r of [sma(s, 9), ema(s, 9), bollinger(s, 9).middle, bollinger(s, 9).upper, bollinger(s, 9).lower, sma(s, 1e9)]) {
    assert.equal(r.length, 8);
    assert.equal(nanPrefix(r), 8, 'every value is NaN');
  }
  assert.equal(nanPrefix(sma(s, 8)), 7, 'period == size gives exactly one value');
  const weird = bollinger(s, 4, NaN);
  near(weird.upper[7], bollinger(s, 4, 2).upper[7]);
});

test('NaN prefix is exactly period − 1 and nothing after it is NaN', () => {
  const s = storeOf(Array.from({ length: 500 }, (_, i) => 100 + Math.sin(i / 9) * 20));
  for (const p of [1, 2, 9, 20, 50, 200, 500]) {
    for (const r of [sma(s, p), ema(s, p), bollinger(s, p).middle, bollinger(s, p).upper, bollinger(s, p).lower]) {
      assert.equal(r.length, 500);
      assert.equal(nanPrefix(r), p - 1, `period ${p}`);
      noNaNAfter(r, p - 1);
    }
  }
});

test('flat price: SMA = EMA = the price, band width is exactly 0', () => {
  const s = storeOf(new Array(10_000).fill(48_123.45));
  const b = bollinger(s, 20);
  const m = sma(s, 20), e = ema(s, 20);
  for (let i = 19; i < 10_000; i++) {
    assert.equal(b.upper[i] - b.lower[i], 0, `width at ${i}`);
    near(b.middle[i], 48_123.45, 1e-15);
    near(m[i], 48_123.45, 1e-15);
    near(e[i], 48_123.45, 1e-15);
  }
});

test('empty store → empty arrays; one bar works', () => {
  const empty = new BarStore();
  assert.equal(sma(empty, 5).length, 0);
  assert.equal(ema(empty, 5).length, 0);
  const b = bollinger(empty, 5);
  assert.deepEqual([b.middle.length, b.upper.length, b.lower.length], [0, 0, 0]);
  const one = storeOf([42]);
  assert.deepEqual([...sma(one, 1)], [42]);
  assert.ok(Number.isNaN(sma(one, 2)[0]));
  assert.deepEqual([...bollinger(one, 1).upper], [42]);
});

/** Deterministic random walk around a BTC-like level: large values + small moves is the hard case for rolling sums. */
function randomWalk(n: number, start = 48_000): number[] {
  const out = new Array<number>(n);
  let seed = 12345, price = start;
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    price *= 1 + (seed / 4294967296 - 0.5) * 0.002;
    out[i] = Math.round(price * 100) / 100;
  }
  return out;
}

test('rolling algorithms match the naive O(n·p) definition on 10k random bars (relative error < 1e-9)', () => {
  const closes = randomWalk(10_000);
  const s = storeOf(closes);
  for (const p of [2, 7, 20, 200, 1000]) {
    const fast = sma(s, p);
    const bands = bollinger(s, p, 2);
    // Two measures. `worstBand`: every band value against the naive one, relative to the value — the contract
    // (< 1e-9). `worstDev`: the deviation against itself — much stricter, because the deviation is tiny next to
    // the price; there the incremental update keeps ~6 significant digits, and near-flat windows are exact.
    let worstBand = 0, worstDev = 0;
    for (let i = p - 1; i < closes.length; i++) {
      let sum = 0;
      for (let j = i - p + 1; j <= i; j++) sum += closes[j];
      const mean = sum / p;
      let sq = 0;
      for (let j = i - p + 1; j <= i; j++) sq += (closes[j] - mean) ** 2;
      const dev = Math.sqrt(sq / p);
      const rel = (got: number, want: number) => Math.abs(got - want) / want;
      worstBand = Math.max(worstBand, rel(fast[i], mean), rel(bands.middle[i], mean), rel(bands.upper[i], mean + 2 * dev), rel(bands.lower[i], mean - 2 * dev));
      const up = (bands.upper[i] - bands.middle[i]) / 2;
      if (dev === 0) assert.equal(up, 0, `period ${p} at ${i}: identical closes in the window → a flat band`);
      else worstDev = Math.max(worstDev, Math.abs(up - dev) / dev);
    }
    assert.ok(worstBand < 1e-9, `period ${p}: a band value is off by ${worstBand} (relative)`);
    assert.ok(worstDev < 1e-5, `period ${p}: the deviation itself is off by ${worstDev} (relative)`);
  }
  // EMA against its own recurrence written the naive way
  const p = 20, k = 2 / 21, e = ema(s, p);
  let value = closes.slice(0, p).reduce((a, b) => a + b, 0) / p;
  for (let i = p; i < closes.length; i++) { value = closes[i] * k + value * (1 - k); assert.ok(Math.abs(e[i] - value) / value < 1e-12, `ema at ${i}`); }
});

test('1M bars: no accumulated drift at the far end, and each function runs in tens of milliseconds', () => {
  const n = 1_000_000;
  const closes = randomWalk(n);
  const s = storeOf(closes);
  const timings: Record<string, number> = {};
  const time = <T>(name: string, fn: () => T): T => { fn(); const t = performance.now(); const r = fn(); timings[name] = performance.now() - t; return r; };
  const outS = new Float64Array(n), outE = new Float64Array(n);
  const outB = { middle: new Float64Array(n), upper: new Float64Array(n), lower: new Float64Array(n) };
  const m = time('sma', () => sma(s, 50, outS));
  time('ema', () => ema(s, 50, outE));
  const b = time('bollinger', () => bollinger(s, 20, 2, outB));
  console.log('1M bars:', Object.entries(timings).map(([k, v]) => `${k} ${v.toFixed(1)} ms`).join(', '));
  // Wall-clock time depends on the machine and on what else it is doing (measured: 315 ms for sma under heavy load, ~3 ms idle).
  // The numbers are printed for the record; the limit only catches an algorithmic regression (O(n·period) would take far longer).
  for (const [name, ms] of Object.entries(timings)) assert.ok(ms < 5000, `${name} took ${ms.toFixed(0)} ms (target 50 ms on an idle machine)`);

  // exact check of the LAST windows: this is where drift would have piled up
  for (const end of [n - 1, n - 2, n - 4097, 500_000]) {
    let sum = 0;
    for (let j = end - 49; j <= end; j++) sum += closes[j];
    assert.ok(Math.abs(m[end] - sum / 50) / (sum / 50) < 1e-12, `sma drift at ${end}`);
    assert.ok(Math.abs(b.upper[end] - (() => { let s20 = 0; for (let j = end - 19; j <= end; j++) s20 += closes[j]; const mu = s20 / 20; let q = 0; for (let j = end - 19; j <= end; j++) q += (closes[j] - mu) ** 2; return mu + 2 * Math.sqrt(q / 20); })()) / b.upper[end] < 1e-9, `upper band drift at ${end}`);
    let sum20 = 0;
    for (let j = end - 19; j <= end; j++) sum20 += closes[j];
    const mean = sum20 / 20;
    let sq = 0;
    for (let j = end - 19; j <= end; j++) sq += (closes[j] - mean) ** 2;
    const dev = Math.sqrt(sq / 20);
    assert.ok(Math.abs(b.middle[end] - mean) / mean < 1e-12, `bollinger mean drift at ${end}`);
    assert.ok(Math.abs((b.upper[end] - b.middle[end]) / 2 - dev) / dev < 1e-6, `bollinger deviation drift at ${end}: ${(b.upper[end] - b.middle[end]) / 2} vs ${dev}`);
  }
});

test('`out` is reused without allocating when it is long enough; a short one is replaced', () => {
  const s = storeOf(CLOSES);
  const exact = new Float64Array(8);
  assert.equal(sma(s, 3, exact), exact, 'same object when the length matches');
  assert.equal(ema(s, 3, exact), exact);
  const longer = new Float64Array(100).fill(7);
  const view = sma(s, 3, longer);
  assert.equal(view.length, 8, 'still one value per bar');
  assert.equal(view.buffer, longer.buffer, 'a view over the same memory, no new buffer');
  assert.equal(longer[8], 7, 'nothing is written past the series');
  near(longer[2], 34 / 3);
  const short = new Float64Array(3);
  const fresh = sma(s, 3, short);
  assert.notEqual(fresh.buffer, short.buffer);
  assert.equal(fresh.length, 8);

  const bands = { middle: new Float64Array(8), upper: new Float64Array(8), lower: new Float64Array(8) };
  const again = bollinger(s, 4, 2, bands);
  assert.equal(again, bands, 'the same Bands object comes back');
  assert.equal(again.middle, bands.middle);
  const big = { middle: new Float64Array(50), upper: new Float64Array(50), lower: new Float64Array(50) };
  const views = bollinger(s, 4, 2, big);
  assert.deepEqual([views.middle.length, views.upper.length, views.lower.length], [8, 8, 8]);
  assert.equal(views.upper.buffer, big.upper.buffer);

  // stale values from a previous, longer run do not leak into the NaN prefix
  exact.fill(123);
  sma(s, 5, exact);
  assert.equal(nanPrefix(exact), 4);
  // and results are identical with and without `out`
  assert.deepEqual([...ema(s, 3, new Float64Array(8))], [...ema(s, 3)]);
});

test('works on a store that changes: appended bars extend the result, replaced bars change it', () => {
  const s = storeOf(CLOSES);
  const before = sma(s, 3)[7];
  s.applyTick({ time: T0 + 8 * 60 + 1, price: 20 }, 60);
  const after = sma(s, 3);
  assert.equal(after.length, 9);
  near(after[8], (18 + 17 + 20) / 3);
  assert.equal(after[7], before);
  s.applyTick({ time: T0 + 8 * 60 + 2, price: 26 }, 60); // the bar in progress moves → the last value follows
  near(sma(s, 3)[8], (18 + 17 + 26) / 3);
  near(ema(s, 3)[8], ema(s, 3)[7] + (26 - ema(s, 3)[7]) * 0.5);
});

test('near-flat windows are exact, and a long flat stretch stays O(1) per bar', () => {
  // two identical closes in a row at a BTC-like level: the true deviation of a 2-bar window is exactly 0
  const closes = [48_000.11, 48_050.37, 48_050.37, 48_049.99, 48_049.99, 48_049.99, 48_120.5];
  const b = bollinger(storeOf(closes), 2);
  assert.equal(b.upper[2] - b.lower[2], 0);
  assert.equal(b.upper[4] - b.lower[4], 0);
  assert.equal(b.upper[5] - b.lower[5], 0);
  near((b.upper[3] - b.middle[3]) / 2, 0.19, 1e-9); // |48050.37 − 48049.99| / 2
  // 1M identical closes with a huge period must not degrade into O(n · period)
  const flat = storeOf(new Array(1_000_000).fill(100.25));
  // Compared with a small period on the same data and the same machine, so the check does not depend on how fast or busy it is:
  // an O(n · period) implementation would be ~250× slower with period 5000 than with period 20.
  const best = (period: number): number => {
    let ms = Infinity;
    for (let i = 0; i < 3; i++) { const t = performance.now(); bollinger(flat, period); ms = Math.min(ms, performance.now() - t); }
    return ms;
  };
  const narrowMs = best(20);
  const wideMs = best(5000);
  const wide = bollinger(flat, 5000);
  assert.equal(wide.upper[999_999], 100.25);
  assert.equal(wide.lower[500_000], 100.25);
  console.log(`flat 1M: period 20 ${narrowMs.toFixed(1)} ms, period 5000 ${wideMs.toFixed(1)} ms`);
  assert.ok(wideMs < narrowMs * 100 + 200, `period 5000 took ${wideMs.toFixed(0)} ms against ${narrowMs.toFixed(0)} ms for period 20`);
});

// ----------------------------------------------------------------------------------------------- RSI

test('RSI: hand calculation with Wilder smoothing', () => {
  // closes: 10, 11, 13, 12, 15, 14, 18, 17 → changes +1, +2, −1, +3, −1, +4, −1
  const r = rsi(storeOf(CLOSES), 3);
  assert.equal(r.length, 8);
  assert.equal(nanPrefix(r), 3, 'needs `period` changes: first value at index `period`');
  // seed over the first 3 changes: avgGain = 3/3 = 1, avgLoss = 1/3
  let g = 1, l = 1 / 3;
  near(r[3], 100 - 100 / (1 + g / l), 1e-12); // 75
  near(r[3], 75, 1e-12);
  // +3
  g = (g * 2 + 3) / 3; l = (l * 2 + 0) / 3;
  near(r[4], 100 - 100 / (1 + g / l), 1e-12);
  // −1
  g = (g * 2 + 0) / 3; l = (l * 2 + 1) / 3;
  near(r[5], 100 - 100 / (1 + g / l), 1e-12);
  // +4
  g = (g * 2 + 4) / 3; l = (l * 2 + 0) / 3;
  near(r[6], 100 - 100 / (1 + g / l), 1e-12);
  // −1
  g = (g * 2 + 0) / 3; l = (l * 2 + 1) / 3;
  near(r[7], 100 - 100 / (1 + g / l), 1e-12);
  near(r[7], 71.64179104477611, 1e-10); // avgGain 1.3827, avgLoss 0.5473 → RS 2.5263
  assert.deepEqual([...rsi(storeOf(CLOSES))].every(Number.isNaN), true, 'default period 14 > 7 changes available');
});

test('RSI: steady rise → 100, steady fall → 0, flat → 50; always within 0…100', () => {
  const up = rsi(storeOf(Array.from({ length: 100 }, (_, i) => 100 + i)), 14);
  const down = rsi(storeOf(Array.from({ length: 100 }, (_, i) => 500 - i)), 14);
  const flat = rsi(storeOf(new Array(100).fill(48_000.5)), 14);
  for (let i = 14; i < 100; i++) {
    assert.equal(up[i], 100);
    assert.equal(down[i], 0);
    assert.equal(flat[i], 50);
  }
  for (const a of [up, down, flat]) assert.equal(nanPrefix(a), 14);
  const walk = rsi(storeOf(randomWalk(5000)), 14);
  for (let i = 14; i < 5000; i++) assert.ok(walk[i] >= 0 && walk[i] <= 100, `rsi[${i}] = ${walk[i]}`);
  // a flat stretch after movement decays towards neither extreme and never produces NaN
  const mixed = rsi(storeOf([...Array.from({ length: 30 }, (_, i) => 100 + i), ...new Array(300).fill(129)]), 14);
  noNaNAfter(mixed, 14);
  assert.equal(mixed[329], 100, 'no losses ever happened: still 100');
});

test('RSI matches the naive definition on 10k bars; period handling; out reuse', () => {
  const closes = randomWalk(10_000);
  const s = storeOf(closes);
  for (const p of [2, 14, 50]) {
    const fast = rsi(s, p);
    let g = 0, l = 0;
    for (let i = 1; i <= p; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d; }
    g /= p; l /= p;
    for (let i = p; i < closes.length; i++) {
      if (i > p) { const d = closes[i] - closes[i - 1]; g = (g * (p - 1) + Math.max(d, 0)) / p; l = (l * (p - 1) + Math.max(-d, 0)) / p; }
      const want = l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l);
      assert.ok(Math.abs(fast[i] - want) < 1e-9, `period ${p} at ${i}: ${fast[i]} vs ${want}`);
    }
    assert.equal(nanPrefix(fast), p);
  }
  assert.deepEqual([...rsi(s, 14.4)], [...rsi(s, 14)]);
  assert.deepEqual([...rsi(s)], [...rsi(s, 14)], 'default period is 14');
  assert.equal(nanPrefix(rsi(storeOf(CLOSES), 7)), 7, 'exactly one value when size = period + 1');
  assert.ok(Number.isFinite(rsi(storeOf(CLOSES), 7)[7]));
  assert.equal(nanPrefix(rsi(storeOf(CLOSES), 8)), 8, 'period >= size → all NaN');
  assert.equal(rsi(new BarStore(), 14).length, 0);
  assert.ok(Number.isNaN(rsi(storeOf([5]), 1)[0]));
  near(rsi(storeOf([5, 6]), 1)[1], 100);
  const buf = new Float64Array(10_000).fill(7);
  assert.equal(rsi(s, 14, buf), buf);
  assert.ok(Number.isNaN(buf[13]) && Number.isFinite(buf[14]));
  const longer = new Float64Array(20_000);
  assert.equal(rsi(s, 14, longer).buffer, longer.buffer);
  assert.equal(rsi(s, 14, longer).length, 10_000);
});

// ---------------------------------------------------------------------------------------------- MACD

test('MACD: hand calculation — macd = EMA(fast) − EMA(slow), signal = EMA of macd seeded with its SMA', () => {
  const s = storeOf(CLOSES);
  const r = macd(s, 2, 4, 3);
  for (const a of [r.macd, r.signal, r.histogram]) assert.equal(a.length, 8);
  assert.equal(nanPrefix(r.macd), 3, 'macd starts with the slow average: index slow − 1');
  assert.equal(nanPrefix(r.signal), 5, 'signal needs `signalPeriod` macd values: index slow − 1 + signal − 1');
  assert.equal(nanPrefix(r.histogram), 5);
  const fast = ema(s, 2), slow = ema(s, 4);
  for (let i = 3; i < 8; i++) near(r.macd[i], fast[i] - slow[i], 1e-12, `macd[${i}]`);
  // by hand: EMA2 (k = 2/3) seeded with (10+11)/2 = 10.5; EMA4 (k = 0.4) seeded with 11.5 at index 3
  let f = 10.5; for (const c of [13, 12]) f += (c - f) * (2 / 3); // index 3
  near(r.macd[3], f - 11.5, 1e-12);
  // signal: SMA of macd[3..5] at index 5, then k = 0.5
  const seed = (r.macd[3] + r.macd[4] + r.macd[5]) / 3;
  near(r.signal[5], seed, 1e-12);
  near(r.signal[6], seed + (r.macd[6] - seed) * 0.5, 1e-12);
  near(r.signal[7], r.signal[6] + (r.macd[7] - r.signal[6]) * 0.5, 1e-12);
  for (let i = 5; i < 8; i++) near(r.histogram[i], r.macd[i] - r.signal[i], 1e-12, `histogram[${i}]`);
});

test('MACD: matches a naive composition of ema() on 10k bars; defaults are 12 / 26 / 9', () => {
  const closes = randomWalk(10_000);
  const s = storeOf(closes);
  const r = macd(s);
  const same = macd(s, 12, 26, 9);
  assert.deepEqual([...r.macd.slice(25, 60)], [...same.macd.slice(25, 60)]);
  assert.equal(nanPrefix(r.macd), 25);
  assert.equal(nanPrefix(r.signal), 33);
  assert.equal(nanPrefix(r.histogram), 33);
  const fast = ema(s, 12), slow = ema(s, 26);
  let signal = 0;
  for (let i = 25; i < closes.length; i++) {
    const m = fast[i] - slow[i];
    assert.ok(Math.abs(r.macd[i] - m) < 1e-9, `macd at ${i}`);
    if (i < 33) signal += m;
    else {
      signal = i === 33 ? (signal + m) / 9 : signal + (m - signal) * 0.2;
      assert.ok(Math.abs(r.signal[i] - signal) < 1e-9, `signal at ${i}`);
      assert.ok(Math.abs(r.histogram[i] - (m - signal)) < 1e-9, `histogram at ${i}`);
    }
  }
  noNaNAfter(r.macd, 25); noNaNAfter(r.signal, 33); noNaNAfter(r.histogram, 33);
});

test('MACD: flat series → all zeros; trends give the expected sign; swapped and equal periods; short series', () => {
  const flat = macd(storeOf(new Array(200).fill(123.45)));
  for (let i = 33; i < 200; i++) { near(flat.macd[i], 0, 1e-12); near(flat.signal[i], 0, 1e-12); near(flat.histogram[i], 0, 1e-12); }
  const up = macd(storeOf(Array.from({ length: 200 }, (_, i) => 100 + i)));
  const down = macd(storeOf(Array.from({ length: 200 }, (_, i) => 500 - i)));
  assert.ok(up.macd[199] > 0 && down.macd[199] < 0, 'fast average is above the slow one in an uptrend');
  near(up.macd[199], 7, 1e-6); // a steady +1/bar slope: the averages lag by (p − 1)/2 → (25 − 11)/2 = 7
  near(up.histogram[199], 0, 1e-6);

  const s = storeOf(randomWalk(500));
  assert.deepEqual([...macd(s, 26, 12, 9).macd.slice(25)], [...macd(s, 12, 26, 9).macd.slice(25)], 'fast > slow → swapped, sign convention kept');
  const equal = macd(s, 10, 10, 3);
  for (let i = 9; i < 500; i++) assert.equal(equal.macd[i], 0);
  assert.equal(nanPrefix(equal.macd), 9);
  assert.deepEqual([...macd(s, 12.4, 25.6, 9.2).macd.slice(25, 40)], [...macd(s, 12, 26, 9).macd.slice(25, 40)], 'periods are rounded');

  const short = macd(storeOf(CLOSES)); // 8 bars, slow 26
  for (const a of [short.macd, short.signal, short.histogram]) { assert.equal(a.length, 8); assert.equal(nanPrefix(a), 8); }
  const partial = macd(storeOf(randomWalk(30))); // macd exists from 25, signal would start at 33
  assert.equal(nanPrefix(partial.macd), 25);
  assert.equal(nanPrefix(partial.signal), 30);
  assert.equal(nanPrefix(partial.histogram), 30);
  const empty = macd(new BarStore());
  assert.deepEqual([empty.macd.length, empty.signal.length, empty.histogram.length], [0, 0, 0]);
});

test('MACD: `out` is reused; stale values never leak into the NaN prefixes', () => {
  const s = storeOf(randomWalk(300));
  const out = { macd: new Float64Array(300).fill(9), signal: new Float64Array(300).fill(9), histogram: new Float64Array(300).fill(9) };
  const r = macd(s, 12, 26, 9, out);
  assert.equal(r, out);
  assert.equal(nanPrefix(out.macd), 25);
  assert.equal(nanPrefix(out.signal), 33);
  assert.equal(nanPrefix(out.histogram), 33);
  assert.deepEqual([...out.macd.slice(25)], [...macd(s).macd.slice(25)]);
  // a shorter series into the same (now longer) buffers: views over the same memory, correct prefixes
  const small = storeOf(randomWalk(40));
  const again = macd(small, 12, 26, 9, out);
  assert.equal(again.macd.length, 40);
  assert.equal(again.macd.buffer, out.macd.buffer);
  assert.equal(nanPrefix(again.signal), 33);
  assert.equal(nanPrefix(macd(storeOf(randomWalk(20)), 12, 26, 9, out).macd), 20, 'too short: everything NaN, including what the buffer held before');
});

test('RSI and MACD on 1M bars: time and sanity', () => {
  const n = 1_000_000;
  const s = storeOf(randomWalk(n));
  const outR = new Float64Array(n);
  const outM = { macd: new Float64Array(n), signal: new Float64Array(n), histogram: new Float64Array(n) };
  rsi(s, 14, outR); macd(s, 12, 26, 9, outM);
  let t = performance.now(); rsi(s, 14, outR); const tr = performance.now() - t;
  t = performance.now(); macd(s, 12, 26, 9, outM); const tm = performance.now() - t;
  console.log(`1M bars: rsi ${tr.toFixed(1)} ms, macd ${tm.toFixed(1)} ms`);
  assert.ok(tr < 5000 && tm < 5000, `rsi ${tr.toFixed(0)} ms, macd ${tm.toFixed(0)} ms (target 50 ms on an idle machine; the limit only catches an algorithmic regression)`);
  assert.ok(outR[n - 1] > 0 && outR[n - 1] < 100);
  assert.ok(Number.isFinite(outM.histogram[n - 1]));
  near(outM.histogram[n - 1], outM.macd[n - 1] - outM.signal[n - 1], 1e-12);
});
