/**
 * Price-level analytics computed from what is on screen. Pure functions over a BarStore.
 *
 * timeAtPrice — a TPO-style profile: how much TIME price spent at each level.
 * We deliberately do not call it a volume profile: the feed has no volume for crypto/forex.
 * Each bar contributes one unit of time, spread evenly over the levels between its low and high.
 */
import type { BarStore } from './bar-store.ts';

export interface PriceProfile {
  /** Weight per price bin, bin 0 = lowest price. Reused between calls when `out` is passed. */
  bins: Float64Array;
  count: number;
  min: number;
  max: number;
  /** Largest bin weight. */
  peak: number;
  /** Index of the bin with the most time — the "point of control". */
  poc: number;
  /** Inclusive bin range around the POC that holds `valueShare` of all time (the "value area"). */
  valueLow: number;
  valueHigh: number;
}

export function timeAtPrice(
  store: BarStore,
  from: number,
  to: number,
  min: number,
  max: number,
  count: number,
  out?: Float64Array,
  valueShare = 0.7,
): PriceProfile | null {
  const a = Math.max(0, from);
  const b = Math.min(store.size - 1, to);
  if (b < a || !(max > min) || count < 1) return null;
  const bins = out && out.length >= count ? out : new Float64Array(count);
  bins.fill(0, 0, count);
  const scale = count / (max - min);
  const lastBin = count - 1;

  for (let i = a; i <= b; i++) {
    let lo = Math.floor((store.low(i) - min) * scale);
    let hi = Math.floor((store.high(i) - min) * scale);
    if (hi < 0 || lo > lastBin) continue;
    if (lo < 0) lo = 0;
    if (hi > lastBin) hi = lastBin;
    const w = 1 / (hi - lo + 1);
    for (let k = lo; k <= hi; k++) bins[k] += w;
  }

  let peak = 0;
  let poc = 0;
  let total = 0;
  for (let k = 0; k < count; k++) {
    total += bins[k];
    if (bins[k] > peak) {
      peak = bins[k];
      poc = k;
    }
  }
  if (!(peak > 0)) return null;

  // Value area: grow outwards from the POC, always taking the heavier neighbour.
  let valueLow = poc;
  let valueHigh = poc;
  let inside = bins[poc];
  const target = total * valueShare;
  while (inside < target && (valueLow > 0 || valueHigh < lastBin)) {
    const below = valueLow > 0 ? bins[valueLow - 1] : -1;
    const above = valueHigh < lastBin ? bins[valueHigh + 1] : -1;
    if (above >= below) inside += bins[++valueHigh];
    else inside += bins[--valueLow];
  }
  return { bins, count, min, max, peak, poc, valueLow, valueHigh };
}

/** A value attached to a moment and a price: a liquidation, a fill, a signal — any "own data". */
export interface HeatPoint {
  time: number; // UTC seconds
  price: number;
  /** Magnitude (e.g. liquidated size). Drives the intensity of the cell. */
  value: number;
  /** Optional direction: coloured like down/up candles. */
  side?: 'up' | 'down';
}
