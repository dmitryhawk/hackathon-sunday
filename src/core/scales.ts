/**
 * Coordinate mapping. Pure functions over plain data — no state hidden in closures or classes.
 *
 * Time axis: INDEX-based, not time-based. Bar i sits at a fixed slot; a missing interval does not
 * produce a visual hole (markets close, feeds drop). Gaps are surfaced explicitly by the scene instead.
 *
 *   x(i) = plotWidth - (right - i) * spacing
 *
 * `right` is the (fractional) bar index under the right edge of the plot, `spacing` is CSS px per bar.
 * Two numbers fully describe the horizontal view, which makes pan/zoom/anchoring trivial to reason about.
 */
import type { BarStore } from './bar-store.ts';

export interface Viewport {
  /** CSS pixels per bar. */
  spacing: number;
  /** Fractional bar index located at the right edge of the plot area. */
  right: number;
}

export const MIN_SPACING = 0.25;
export const MAX_SPACING = 96;

export function indexToX(vp: Viewport, plotWidth: number, index: number): number {
  return plotWidth - (vp.right - index) * vp.spacing;
}

export function xToIndex(vp: Viewport, plotWidth: number, x: number): number {
  return vp.right - (plotWidth - x) / vp.spacing;
}

export interface IndexRange {
  from: number;
  to: number;
}

/** Integer indexes of bars that are at least partly inside the plot. Null when nothing is visible. */
export function visibleRange(vp: Viewport, plotWidth: number, size: number): IndexRange | null {
  if (size <= 0 || plotWidth <= 0) return null;
  const from = Math.max(0, Math.floor(xToIndex(vp, plotWidth, 0) - 0.5));
  const to = Math.min(size - 1, Math.ceil(xToIndex(vp, plotWidth, plotWidth) + 0.5));
  return to < from ? null : { from, to };
}

export function panBy(vp: Viewport, dxPixels: number): Viewport {
  if (!Number.isFinite(dxPixels)) return vp;
  return { spacing: vp.spacing, right: vp.right - dxPixels / vp.spacing };
}

/** Zoom by `factor` keeping the bar under pixel `x` exactly where it is (cursor/pinch-centre anchored). */
export function zoomAt(vp: Viewport, plotWidth: number, x: number, factor: number): Viewport {
  if (!(factor > 0) || !Number.isFinite(factor) || !Number.isFinite(x)) return vp;
  const anchor = xToIndex(vp, plotWidth, x);
  const spacing = clamp(vp.spacing * factor, MIN_SPACING, MAX_SPACING);
  return { spacing, right: anchor + (plotWidth - x) / spacing };
}

/**
 * Keep the view attached to the data: at least ~15% of the plot always shows bars,
 * so the user can never pan into empty space and get lost.
 */
export function clampViewport(vp: Viewport, plotWidth: number, size: number): Viewport {
  const spacing = clamp(vp.spacing, MIN_SPACING, MAX_SPACING);
  if (size <= 0 || plotWidth <= 0) return { spacing, right: vp.right };
  const barsOnScreen = plotWidth / spacing;
  const keep = Math.max(1, barsOnScreen * 0.15);
  const minRight = Math.min(size - 1, keep - 1);
  const maxRight = size - 1 + (barsOnScreen - keep);
  return { spacing, right: clamp(vp.right, minRight, Math.max(minRight, maxRight)) };
}

// ------------------------------------------------------------------ price

export interface PriceRange {
  min: number;
  max: number;
}

/** Add breathing room above and below; also guarantees max > min for flat data. */
export function padRange(range: PriceRange, fraction: number): PriceRange {
  let { min, max } = range;
  if (!(max > min)) {
    const d = Math.abs(min) > 0 ? Math.abs(min) * 0.005 : 1;
    min -= d;
    max += d;
  }
  const pad = (max - min) * fraction;
  return { min: min - pad, max: max + pad };
}

export function priceToY(range: PriceRange, plotHeight: number, price: number): number {
  return plotHeight - ((price - range.min) / (range.max - range.min)) * plotHeight;
}

export function yToPrice(range: PriceRange, plotHeight: number, y: number): number {
  return range.min + ((plotHeight - y) / plotHeight) * (range.max - range.min);
}

export interface PriceTicks {
  values: number[];
  step: number;
  decimals: number;
}

/** Round "nice" price levels (1/2/2.5/5 × 10^n) spaced at least `minGapPx` apart. */
export function priceTicks(range: PriceRange, plotHeight: number, minGapPx = 48): PriceTicks {
  const span = range.max - range.min;
  if (!(span > 0) || plotHeight <= 0) return { values: [], step: 0, decimals: 2 };
  const maxTicks = Math.max(2, Math.floor(plotHeight / minGapPx));
  const raw = span / maxTicks;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / pow;
  const mult = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  const step = mult * pow;
  const decimals = Math.max(0, Math.min(10, Math.ceil(-Math.log10(step) + (mult === 2.5 ? 1 : 0))));
  const values: number[] = [];
  const first = Math.ceil(range.min / step) * step;
  for (let v = first, n = 0; v <= range.max && n < 200; v = first + ++n * step) {
    values.push(Number(v.toFixed(12)));
  }
  return { values, step, decimals };
}

// ------------------------------------------------------------------- time

export interface TimeTick {
  index: number;
  time: number;
  /** A boundary of a larger unit (new day for intraday, new month for daily, new year above). */
  major: boolean;
  /** Which label format to use. */
  unit: 'clock' | 'day' | 'month' | 'year';
}

const TIME_STEPS = [
  60, 300, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400, 2 * 86400, 7 * 86400, 30 * 86400, 90 * 86400,
  365 * 86400,
];

/**
 * Time-axis labels. We never assume `start + i * step`: we walk the real timestamps and put a label
 * on the first bar that crosses a "nice" boundary, so labels stay correct across gaps and sessions.
 */
export function timeTicks(
  store: BarStore,
  vp: Viewport,
  plotWidth: number,
  range: IndexRange,
  barSeconds: number,
  offsetMinutes = 0,
  minGapPx = 84,
): TimeTick[] {
  const need = (minGapPx / vp.spacing) * barSeconds;
  let step = TIME_STEPS[TIME_STEPS.length - 1];
  for (const s of TIME_STEPS) {
    if (s >= need && s >= barSeconds) {
      step = s;
      break;
    }
  }
  const off = offsetMinutes * 60;
  const ticks: TimeTick[] = [];
  let lastX = -Infinity;
  const start = Math.max(1, range.from);
  for (let i = start; i <= range.to; i++) {
    const t = store.time(i) + off;
    const p = store.time(i - 1) + off;
    if (bucket(t, step) === bucket(p, step)) continue;
    const newDay = Math.floor(t / 86400) !== Math.floor(p / 86400);
    const major = step < 86400 ? newDay : step < 30 * 86400 ? isNewMonth(t, p) : bucket(t, 365 * 86400) !== bucket(p, 365 * 86400);
    const x = indexToX(vp, plotWidth, i);
    if (x - lastX < minGapPx * 0.7) {
      // Too close to the previous label (happens around gaps): a major boundary wins the slot.
      if (major && ticks.length && !ticks[ticks.length - 1].major) ticks.pop();
      else continue;
    }
    const unit = step >= 365 * 86400 ? 'year' : step >= 30 * 86400 ? 'month' : step >= 86400 || major ? 'day' : 'clock';
    ticks.push({ index: i, time: store.time(i), major, unit: major && step >= 86400 ? 'month' : unit });
    lastX = x;
  }
  return ticks;
}

/**
 * Which label slot a time falls into. Below a month the grid is uniform; months, quarters and years
 * follow the CALENDAR (a fixed 30-day grid would drift off the 1st of the month).
 * monthIndex() counts from March, +2 re-bases it to January so quarters and years split correctly.
 */
function bucket(s: number, step: number): number {
  if (step >= 365 * 86400) return Math.floor((monthIndex(s) + 2) / 12);
  if (step >= 90 * 86400) return Math.floor((monthIndex(s) + 2) / 3);
  if (step >= 30 * 86400) return monthIndex(s);
  return Math.floor(s / step);
}

function isNewMonth(t: number, p: number): boolean {
  // Cheap month comparison without building full civil dates: compare year*12+month via day arithmetic.
  return monthIndex(t) !== monthIndex(p);
}

function monthIndex(s: number): number {
  const z = Math.floor(s / 86400) + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  return (yoe + era * 400) * 12 + mp;
}

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}
