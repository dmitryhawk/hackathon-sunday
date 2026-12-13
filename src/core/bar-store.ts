/**
 * BarStore — the single source of truth for one series on one timeframe.
 *
 * Design:
 * - Columnar typed arrays (time/open/high/low/close/volume/source), always sorted by time, no duplicates.
 *   Flat numeric columns are cache-friendly, cheap to slice for the visible range, and map 1:1 to
 *   Float64List in Dart — porting is a transliteration, not a redesign.
 * - Every write goes through ONE rule set (`upsert` / `applyTick`), so duplicates, in-progress bars,
 *   late and out-of-order data are the same code path, not special cases scattered around the app.
 * - Writes never throw and never trust input: they return an `UpdateResult` telling what happened.
 * - `version` grows on every real change; renderers use it to skip frames when nothing changed.
 */
import type { Bar, BarSource, Tick, UpdateResult, UTCSeconds } from './types.ts';

const SOURCE_CODE: Record<BarSource, number> = { history: 0, live: 1, backfill: 2 };
const SOURCE_NAME: BarSource[] = ['history', 'live', 'backfill'];

export interface BarStoreOptions {
  /** Initial capacity in bars. Grows by doubling. */
  capacity?: number;
  /** Hard cap on stored bars; the oldest are dropped first. Protects long-running sessions. */
  maxBars?: number;
}

export class BarStore {
  private cap: number;
  private readonly maxBars: number;
  private len = 0;

  private t: Float64Array;
  private o: Float64Array;
  private h: Float64Array;
  private l: Float64Array;
  private c: Float64Array;
  private v: Float64Array;
  private s: Uint8Array;

  /** Time of the newest tick applied to the last bar; lets us tell a late tick from a fresh one. */
  private lastTickTime = -Infinity;
  private lastTickPrice = NaN;

  /** Incremented on every mutation that changes stored data. */
  version = 0;

  constructor(options: BarStoreOptions = {}) {
    this.cap = Math.max(16, options.capacity ?? 1024);
    this.maxBars = Math.max(16, options.maxBars ?? 200_000);
    this.t = new Float64Array(this.cap);
    this.o = new Float64Array(this.cap);
    this.h = new Float64Array(this.cap);
    this.l = new Float64Array(this.cap);
    this.c = new Float64Array(this.cap);
    this.v = new Float64Array(this.cap);
    this.s = new Uint8Array(this.cap);
  }

  // ---------------------------------------------------------------- reads

  get size(): number {
    return this.len;
  }

  get firstTime(): UTCSeconds | undefined {
    return this.len ? this.t[0] : undefined;
  }

  get lastTime(): UTCSeconds | undefined {
    return this.len ? this.t[this.len - 1] : undefined;
  }

  time(i: number): number {
    return this.t[i];
  }
  open(i: number): number {
    return this.o[i];
  }
  high(i: number): number {
    return this.h[i];
  }
  low(i: number): number {
    return this.l[i];
  }
  close(i: number): number {
    return this.c[i];
  }
  volume(i: number): number {
    return this.v[i];
  }
  source(i: number): BarSource {
    return SOURCE_NAME[this.s[i]];
  }

  /** Materialise one bar as a plain object (for tooltips / public API). Returns undefined when out of range. */
  bar(i: number): Bar | undefined {
    if (i < 0 || i >= this.len || !Number.isInteger(i)) return undefined;
    const bar: Bar = { time: this.t[i], open: this.o[i], high: this.h[i], low: this.l[i], close: this.c[i] };
    if (this.v[i] > 0) bar.volume = this.v[i];
    return bar;
  }

  /** Index of the first bar with time >= `time` (== size when every bar is older). Binary search. */
  lowerBound(time: UTCSeconds): number {
    let lo = 0;
    let hi = this.len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.t[mid] < time) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Exact index of the bar that opens at `time`, or -1. */
  indexOf(time: UTCSeconds): number {
    const i = this.lowerBound(time);
    return i < this.len && this.t[i] === time ? i : -1;
  }

  /** Lowest low and highest high over [from, to] inclusive (indexes are clamped). Undefined when empty. */
  priceRange(from: number, to: number): { min: number; max: number } | undefined {
    const a = Math.max(0, Math.floor(from));
    const b = Math.min(this.len - 1, Math.ceil(to));
    if (b < a) return undefined;
    let min = Infinity;
    let max = -Infinity;
    for (let i = a; i <= b; i++) {
      if (this.l[i] < min) min = this.l[i];
      if (this.h[i] > max) max = this.h[i];
    }
    return { min, max };
  }

  // --------------------------------------------------------------- writes

  clear(): void {
    if (this.len === 0) return;
    this.len = 0;
    this.lastTickTime = -Infinity;
    this.lastTickPrice = NaN;
    this.version++;
  }

  /** Replace everything with `bars` (any order, duplicates allowed — the last one for a time wins). */
  setAll(bars: readonly Bar[], source: BarSource = 'history'): number {
    this.len = 0;
    this.lastTickTime = -Infinity;
    this.lastTickPrice = NaN;
    this.version++;
    return this.merge(bars, source);
  }

  /** Upsert many bars. Returns how many were accepted. Fast path for already-sorted input appended at the end. */
  merge(bars: readonly Bar[], source: BarSource = 'history'): number {
    let accepted = 0;
    if (!Array.isArray(bars)) return 0;
    for (let i = 0; i < bars.length; i++) {
      if (this.upsert(bars[i], source) !== 'ignored') accepted++;
    }
    return accepted;
  }

  /**
   * Insert or replace one complete bar.
   * - newer than everything → appended
   * - same open time as an existing bar → that bar is replaced (duplicate / corrected bar)
   * - older, not present → inserted at its sorted position (out-of-order / backfill)
   * - not a valid bar → ignored
   */
  upsert(bar: Bar, source: BarSource = 'history'): UpdateResult {
    if (!isValidBar(bar)) return 'ignored';
    const last = this.len - 1;

    if (this.len === 0 || bar.time > this.t[last]) {
      this.ensureCapacity(this.len + 1);
      this.write(this.len, bar, source);
      this.len++;
      this.trim();
      this.version++;
      return 'appended';
    }

    const i = this.lowerBound(bar.time);
    if (this.t[i] === bar.time) {
      if (this.sameAt(i, bar)) {
        // Exact duplicate: nothing to redraw. Provenance may only be upgraded — an identical bar
        // rebuilt from ticks must not demote a bar already confirmed by history.
        if (source !== 'live') this.s[i] = SOURCE_CODE[source];
        return 'ignored';
      }
      this.write(i, bar, source);
      if (i === last) this.lastTickTime = -Infinity; // an authoritative bar resets tick ordering for it
      this.version++;
      return 'updated';
    }

    this.insertAt(i, bar, source);
    this.version++;
    return 'inserted';
  }

  /**
   * Fold one live tick into the store, building candles of `stepSeconds`.
   *
   * Rules (explicit, so they can be ported and tested):
   *  1. tick belongs to a bar newer than the last one → append a new bar (o=h=l=c=price)
   *  2. tick belongs to the last bar:
   *       - newer than the last applied tick → extend high/low, move close
   *       - older (out-of-order) → extend high/low only; close stays with the newest tick
   *       - identical time and price as the last applied tick → duplicate, ignored
   *  3. tick belongs to an older bar (late arrival):
   *       - bar exists → extend high/low only; open/close of a finished bar are never rewritten by a tick
   *       - bar missing → insert a single-price bar so the hole is not silently lost
   */
  applyTick(tick: Tick, stepSeconds: number): UpdateResult {
    if (!tick || !Number.isFinite(tick.time) || !Number.isFinite(tick.price) || !(stepSeconds > 0)) return 'ignored';
    const price = tick.price;
    const barTime = Math.floor(tick.time / stepSeconds) * stepSeconds;
    const last = this.len - 1;
    const vol = tick.volume !== undefined && Number.isFinite(tick.volume) && tick.volume > 0 ? tick.volume : 0;

    // 1. new bar at the right edge
    if (this.len === 0 || barTime > this.t[last]) {
      this.ensureCapacity(this.len + 1);
      this.write(this.len, { time: barTime, open: price, high: price, low: price, close: price, volume: vol }, 'live');
      this.len++;
      this.lastTickTime = tick.time;
      this.lastTickPrice = price;
      this.trim();
      this.version++;
      return 'appended';
    }

    // 2. the bar in progress
    if (barTime === this.t[last]) {
      if (tick.time === this.lastTickTime && price === this.lastTickPrice) return 'ignored';
      const fresh = tick.time >= this.lastTickTime;
      let changed = false;
      if (price > this.h[last]) {
        this.h[last] = price;
        changed = true;
      }
      if (price < this.l[last]) {
        this.l[last] = price;
        changed = true;
      }
      if (fresh) {
        if (this.c[last] !== price) {
          this.c[last] = price;
          changed = true;
        }
        this.lastTickTime = tick.time;
        this.lastTickPrice = price;
      }
      if (vol > 0) {
        this.v[last] += vol;
        changed = true;
      }
      if (!changed) return 'ignored';
      this.version++;
      return 'updated';
    }

    // 3. late tick for an older bar
    const i = this.lowerBound(barTime);
    if (this.t[i] === barTime) {
      let changed = false;
      if (price > this.h[i]) {
        this.h[i] = price;
        changed = true;
      }
      if (price < this.l[i]) {
        this.l[i] = price;
        changed = true;
      }
      if (!changed) return 'ignored';
      this.version++;
      return 'updated';
    }
    this.insertAt(i, { time: barTime, open: price, high: price, low: price, close: price, volume: vol }, 'live');
    this.version++;
    return 'inserted';
  }

  // ------------------------------------------------------------ internals

  private write(i: number, bar: Bar, source: BarSource): void {
    this.t[i] = bar.time;
    this.o[i] = bar.open;
    // Normalise: a vendor bar whose high/low do not contain open/close would draw a broken candle.
    this.h[i] = Math.max(bar.high, bar.open, bar.close);
    this.l[i] = Math.min(bar.low, bar.open, bar.close);
    this.c[i] = bar.close;
    this.v[i] = bar.volume !== undefined && Number.isFinite(bar.volume) ? bar.volume : 0;
    this.s[i] = SOURCE_CODE[source];
  }

  private sameAt(i: number, bar: Bar): boolean {
    return (
      this.o[i] === bar.open &&
      this.h[i] === Math.max(bar.high, bar.open, bar.close) &&
      this.l[i] === Math.min(bar.low, bar.open, bar.close) &&
      this.c[i] === bar.close &&
      this.v[i] === (bar.volume !== undefined && Number.isFinite(bar.volume) ? bar.volume : 0)
    );
  }

  private insertAt(i: number, bar: Bar, source: BarSource): void {
    this.ensureCapacity(this.len + 1);
    const end = this.len;
    this.t.copyWithin(i + 1, i, end);
    this.o.copyWithin(i + 1, i, end);
    this.h.copyWithin(i + 1, i, end);
    this.l.copyWithin(i + 1, i, end);
    this.c.copyWithin(i + 1, i, end);
    this.v.copyWithin(i + 1, i, end);
    this.s.copyWithin(i + 1, i, end);
    this.write(i, bar, source);
    this.len++;
    this.trim();
  }

  private ensureCapacity(needed: number): void {
    if (needed <= this.cap) return;
    let cap = this.cap;
    while (cap < needed) cap *= 2;
    this.t = grow(this.t, cap);
    this.o = grow(this.o, cap);
    this.h = grow(this.h, cap);
    this.l = grow(this.l, cap);
    this.c = grow(this.c, cap);
    this.v = grow(this.v, cap);
    const s = new Uint8Array(cap);
    s.set(this.s);
    this.s = s;
    this.cap = cap;
  }

  /** Drop the oldest bars when over the cap. */
  private trim(): void {
    const extra = this.len - this.maxBars;
    if (extra <= 0) return;
    this.t.copyWithin(0, extra, this.len);
    this.o.copyWithin(0, extra, this.len);
    this.h.copyWithin(0, extra, this.len);
    this.l.copyWithin(0, extra, this.len);
    this.c.copyWithin(0, extra, this.len);
    this.v.copyWithin(0, extra, this.len);
    this.s.copyWithin(0, extra, this.len);
    this.len -= extra;
  }
}

function grow(src: Float64Array, cap: number): Float64Array {
  const next = new Float64Array(cap);
  next.set(src);
  return next;
}

export function isValidBar(bar: Bar | null | undefined): bar is Bar {
  return (
    !!bar &&
    Number.isFinite(bar.time) &&
    Number.isFinite(bar.open) &&
    Number.isFinite(bar.high) &&
    Number.isFinite(bar.low) &&
    Number.isFinite(bar.close)
  );
}

/** A hole in the series: `missing` bars are absent between bar `afterIndex` and the next one. */
export interface Gap {
  afterIndex: number;
  from: UTCSeconds; // open time of the first missing bar
  to: UTCSeconds; // open time of the last missing bar
  missing: number;
}

/**
 * Find missing intervals between consecutive bars in [fromIndex, toIndex].
 * For a 24/7 market every hole is real; for session markets pass `tolerateSeconds` (e.g. a weekend).
 */
export function findGaps(
  store: BarStore,
  stepSeconds: number,
  fromIndex = 0,
  toIndex = store.size - 1,
  tolerateSeconds = 0,
): Gap[] {
  const gaps: Gap[] = [];
  const a = Math.max(0, fromIndex);
  const b = Math.min(store.size - 1, toIndex);
  for (let i = a; i < b; i++) {
    const delta = store.time(i + 1) - store.time(i);
    if (delta > stepSeconds && (tolerateSeconds <= 0 || delta < tolerateSeconds)) {
      const missing = Math.round(delta / stepSeconds) - 1;
      if (missing > 0) {
        gaps.push({
          afterIndex: i,
          from: store.time(i) + stepSeconds,
          to: store.time(i + 1) - stepSeconds,
          missing,
        });
      }
    }
  }
  return gaps;
}
