/**
 * Indicator maths: pure functions over a BarStore's closes. No DOM, no dependencies, no caching
 * (the caller caches by `store.version`).
 *
 * Every function returns one value per bar (`length === store.size`); where the indicator is not defined yet
 * (the first `period − 1` bars) the value is NaN, so a renderer can simply break the line there.
 *
 * All of them are single-pass O(n) whatever the period: a moving window is updated by "add the new close,
 * drop the oldest", never re-summed per bar. Incremental updates accumulate rounding error over a long series,
 * so the window is recomputed exactly every RESYNC bars — O(period) work once in a while, invisible in the
 * total, and it bounds the error instead of hoping it stays small over a million bars.
 */
import type { BarStore } from './bar-store.ts';

const RESYNC = 1024;
/** A window whose deviation is below this fraction of the price is recomputed exactly instead of updated. */
const NEAR_FLAT = 1e-5;
/** Relative size of floating-point noise in a mean of doubles (a few ulps). */
const NOISE = 8 * Number.EPSILON;

export interface Bands {
  middle: Float64Array;
  upper: Float64Array;
  lower: Float64Array;
}

/** Round to an integer and keep it >= 1; anything unusable (NaN, Infinity) becomes 1. */
export function normalizePeriod(period: number): number {
  return Number.isFinite(period) ? Math.max(1, Math.round(period)) : 1;
}

/**
 * An array of exactly `n` values. `out` is reused when it is long enough: the same object when the length
 * matches, otherwise a view over the same memory — no new buffer is allocated either way.
 */
function target(out: Float64Array | undefined, n: number): Float64Array {
  if (!out || out.length < n) return new Float64Array(n);
  return out.length === n ? out : out.subarray(0, n);
}

/** Simple moving average of the close. */
export function sma(store: BarStore, period: number, out?: Float64Array): Float64Array {
  const n = store.size;
  const p = normalizePeriod(period);
  const res = target(out, n);
  if (p > n) return res.fill(NaN);
  res.fill(NaN, 0, p - 1);
  let sum = 0;
  for (let i = 0; i < p; i++) sum += store.close(i);
  res[p - 1] = sum / p;
  for (let i = p; i < n; i++) {
    if (i % RESYNC === 0) {
      sum = 0;
      for (let j = i - p + 1; j <= i; j++) sum += store.close(j);
    } else {
      sum += store.close(i) - store.close(i - p);
    }
    res[i] = sum / p;
  }
  return res;
}

/**
 * Exponential moving average of the close, smoothing 2 / (period + 1).
 * Seeded with the SMA of the first `period` closes (the common charting convention), so the first value
 * appears at index period − 1 and the line starts where the SMA of the same period starts.
 */
export function ema(store: BarStore, period: number, out?: Float64Array): Float64Array {
  const n = store.size;
  const p = normalizePeriod(period);
  const res = target(out, n);
  if (p > n) return res.fill(NaN);
  res.fill(NaN, 0, p - 1);
  let value = 0;
  for (let i = 0; i < p; i++) value += store.close(i);
  value /= p;
  res[p - 1] = value;
  const k = 2 / (p + 1);
  for (let i = p; i < n; i++) {
    value += (store.close(i) - value) * k;
    res[i] = value;
  }
  return res;
}

/**
 * Bollinger bands: SMA ± multiplier × standard deviation of the last `period` closes.
 * The deviation is the POPULATION one (divisor `period`), as TradingView computes it.
 *
 * The variance is kept as a running sum of squared deviations (West's update), not as
 * "sum of squares − sum² / n": the latter subtracts two huge, nearly equal numbers and loses most of its
 * digits when prices are large and the band is narrow (BTC at 48 000 with a 5-dollar deviation).
 */
export function bollinger(store: BarStore, period: number, multiplier = 2, out?: Bands): Bands {
  const n = store.size;
  const p = normalizePeriod(period);
  const k = Number.isFinite(multiplier) ? multiplier : 2;
  const middle = target(out?.middle, n);
  const upper = target(out?.upper, n);
  const lower = target(out?.lower, n);
  const bands: Bands = out && out.middle === middle && out.upper === upper && out.lower === lower ? out : { middle, upper, lower };
  if (p > n) {
    middle.fill(NaN);
    upper.fill(NaN);
    lower.fill(NaN);
    return bands;
  }
  middle.fill(NaN, 0, p - 1);
  upper.fill(NaN, 0, p - 1);
  lower.fill(NaN, 0, p - 1);

  let mean = 0;
  let squares = 0; // Σ (x − mean)² over the window
  const exact = (end: number): void => {
    let sum = 0;
    for (let j = end - p + 1; j <= end; j++) sum += store.close(j);
    mean = sum / p;
    squares = 0;
    for (let j = end - p + 1; j <= end; j++) {
      const d = store.close(j) - mean;
      squares += d * d;
    }
  };
  exact(p - 1);
  for (let i = p - 1; i < n; i++) {
    if (i >= p) {
      if (i % RESYNC === 0) {
        exact(i);
      } else {
        const added = store.close(i);
        const dropped = store.close(i - p);
        if (added !== dropped) { // the same value in and out leaves the window's statistics exactly as they were
          const previous = mean;
          mean += (added - dropped) / p;
          squares += (added - dropped) * (added - mean + dropped - previous);
          // The update's absolute error is about |mean| × 1e-16 × |move|. That is nothing against a normal
          // variance, but when the window is almost flat it IS the variance, and the square root magnifies it.
          // Such windows are recomputed exactly: rare, O(period), and it keeps a near-zero band honest.
          const tiny = mean * NEAR_FLAT;
          if (squares < p * tiny * tiny) exact(i);
        }
      }
    }
    // Below the rounding noise of the mean itself there is no deviation to speak of: a flat window must give a
    // band of exactly zero width, not 1e-11.
    const floor = Math.abs(mean) * NOISE;
    const sigma = Math.sqrt(squares / p);
    const deviation = sigma > floor ? sigma * k : 0;
    middle[i] = mean;
    upper[i] = mean + deviation;
    lower[i] = mean - deviation;
  }
  return bands;
}

/**
 * Relative Strength Index of the close with Wilder's smoothing.
 * It needs `period` price CHANGES, so the first value is at index `period`; before that NaN.
 * Range 0…100. No losses in the window → 100, no gains → 0, a flat series (neither) → 50.
 */
export function rsi(store: BarStore, period = 14, out?: Float64Array): Float64Array {
  const n = store.size;
  const p = normalizePeriod(period);
  const res = target(out, n);
  if (p >= n) return res.fill(NaN);
  res.fill(NaN, 0, p);
  let gain = 0;
  let loss = 0;
  let previous = store.close(0);
  // seed: plain averages of the first `period` gains and losses
  for (let i = 1; i <= p; i++) {
    const close = store.close(i);
    const change = close - previous;
    if (change > 0) gain += change;
    else loss -= change;
    previous = close;
  }
  gain /= p;
  loss /= p;
  res[p] = rsiValue(gain, loss);
  // Wilder: each new change replaces 1/period of the running average
  for (let i = p + 1; i < n; i++) {
    const close = store.close(i);
    const change = close - previous;
    gain = (gain * (p - 1) + (change > 0 ? change : 0)) / p;
    loss = (loss * (p - 1) + (change < 0 ? -change : 0)) / p;
    res[i] = rsiValue(gain, loss);
    previous = close;
  }
  return res;
}

function rsiValue(gain: number, loss: number): number {
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

export interface Macd {
  macd: Float64Array;
  signal: Float64Array;
  histogram: Float64Array;
}

/**
 * MACD of the close: `macd` = EMA(fast) − EMA(slow), `signal` = EMA(signalPeriod) of the macd line,
 * `histogram` = macd − signal. Every EMA is seeded with the SMA of its first `period` inputs, exactly like `ema()`.
 *
 * Where each line starts: macd at index slow − 1 (the first bar with both averages), signal and histogram at
 * slow − 1 + signalPeriod − 1. Before that NaN.
 * If `fast` is larger than `slow` the two are swapped (the conventional sign is kept); if they are equal the
 * macd line is 0 wherever it is defined.
 */
export function macd(store: BarStore, fast = 12, slow = 26, signalPeriod = 9, out?: Macd): Macd {
  const n = store.size;
  let pf = normalizePeriod(fast);
  let ps = normalizePeriod(slow);
  if (pf > ps) [pf, ps] = [ps, pf];
  const pg = normalizePeriod(signalPeriod);
  const line = target(out?.macd, n);
  const signal = target(out?.signal, n);
  const histogram = target(out?.histogram, n);
  const result: Macd = out && out.macd === line && out.signal === signal && out.histogram === histogram ? out : { macd: line, signal, histogram };
  line.fill(NaN, 0, Math.min(n, ps - 1));
  signal.fill(NaN, 0, Math.min(n, ps + pg - 2));
  histogram.fill(NaN, 0, Math.min(n, ps + pg - 2));
  if (ps > n) return result;

  const kf = 2 / (pf + 1);
  const ks = 2 / (ps + 1);
  const kg = 2 / (pg + 1);
  let f = 0; // running sum until index pf − 1, then the fast EMA
  let s = 0; // running sum until index ps − 1, then the slow EMA
  let g = 0; // running sum of the first pg macd values, then the signal EMA
  const firstSignal = ps + pg - 2;
  for (let i = 0; i < n; i++) {
    const close = store.close(i);
    if (i < pf - 1) f += close;
    else if (i === pf - 1) f = (f + close) / pf;
    else f += (close - f) * kf;
    if (i < ps - 1) {
      s += close;
      continue;
    }
    if (i === ps - 1) s = (s + close) / ps;
    else s += (close - s) * ks;

    const m = f - s;
    line[i] = m;
    if (i < firstSignal) g += m;
    else {
      if (i === firstSignal) g = (g + m) / pg;
      else g += (m - g) * kg;
      signal[i] = g;
      histogram[i] = m - g;
    }
  }
  return result;
}
