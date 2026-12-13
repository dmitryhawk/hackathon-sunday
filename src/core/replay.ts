/**
 * Replay — re-plays history bar by bar with no look-ahead.
 *
 * The replay owns a second BarStore (`out`) that contains only what "has happened so far".
 * Bars are revealed through the same `upsert` rules the live stream uses, so replay exercises
 * the real update pipeline instead of a special rendering mode.
 *
 * Honest candle formation: when finer bars are supplied (e.g. 1-minute bars while watching 1h),
 * the candle in progress grows minute by minute — open fixed, high/low widening, close moving —
 * exactly as it did live. When a candle completes it is replaced by the authoritative bar from
 * the source. Without finer data a step reveals one whole bar; we never invent an intrabar path.
 *
 * Pure logic: no timers here. A host decides when to call `step()`.
 */
import { BarStore } from './bar-store.ts';
import type { Bar, UTCSeconds } from './types.ts';

export interface ReplayOptions {
  /** Finer-grained bars (ascending) used to grow the candle in progress. Bars before the cutoff are skipped. */
  fineBars?: readonly Bar[];
  /** Length of one fine bar in seconds. Default 60. */
  fineSeconds?: number;
}

export class Replay {
  /** What the chart is allowed to see. */
  readonly out: BarStore;

  private readonly source: BarStore;
  private readonly step: number;
  private fine: readonly Bar[];
  private fineSeconds: number;
  private fineIndex = 0;
  /** Everything strictly before this time has been revealed. */
  private cursor: UTCSeconds;

  /**
   * @param source   full series on the chart's timeframe (keeps receiving live data while replaying)
   * @param cutoff   replay starts here: bars that open before it are visible, the rest is hidden
   * @param stepSeconds  bar length of the chart's timeframe
   */
  constructor(source: BarStore, cutoff: UTCSeconds, stepSeconds: number, options: ReplayOptions = {}) {
    this.source = source;
    this.step = stepSeconds;
    this.fineSeconds = options.fineSeconds ?? 60;
    this.cursor = Math.floor(cutoff / stepSeconds) * stepSeconds;
    this.out = new BarStore({ capacity: Math.max(64, source.size) });

    const end = source.lowerBound(this.cursor);
    for (let i = 0; i < end; i++) this.out.upsert(source.bar(i)!, 'history');

    const fine = options.fineBars ?? [];
    // Finer data only helps when it is actually finer than the chart's timeframe.
    this.fine = this.fineSeconds < stepSeconds ? fine : [];
    while (this.fineIndex < this.fine.length && this.fine[this.fineIndex].time < this.cursor) this.fineIndex++;
  }

  /**
   * Supply (or replace) the finer bars after the replay has started. This lets a host start the replay
   * at once and fetch the detail in the background: until it arrives the replay steps by whole bars,
   * afterwards candles form from the finer bars. Bars already behind the cursor are simply skipped,
   * so nothing that was revealed changes and nothing ahead of the cursor is shown early.
   */
  setFineBars(bars: readonly Bar[], fineSeconds = 60): void {
    const usable = Array.isArray(bars) && fineSeconds > 0 && fineSeconds < this.step;
    this.fine = usable ? bars : [];
    this.fineSeconds = usable ? fineSeconds : this.fineSeconds;
    this.fineIndex = 0;
  }

  /** Current replay time: the moment up to which the market has been revealed. */
  get time(): UTCSeconds {
    return this.cursor;
  }

  /**
   * True while the candle in progress is being formed from finer bars. False means the next step
   * reveals a whole bar (no finer data for this stretch) — the UI should say so rather than hide it.
   */
  get usingFine(): boolean {
    return this.fineUsable();
  }

  /** True when there is nothing left to reveal (replay caught up with the source). */
  get done(): boolean {
    return !this.fineUsable() && this.source.lowerBound(this.alignedCursor()) >= this.source.size;
  }

  /**
   * Is the next fine bar part of the candle being revealed right now?
   * Fine data may start later than the replay (a vendor returns only its most recent N minutes) or have
   * holes. A fine bar that belongs to a LATER candle must not be used yet: applying it would show the
   * future and skip every candle in between. Until the cursor reaches it we step by whole bars.
   */
  private fineUsable(): boolean {
    // Drop fine bars the cursor has already passed (e.g. after whole-bar steps).
    while (this.fineIndex < this.fine.length && this.fine[this.fineIndex].time + this.fineSeconds <= this.cursor) {
      this.fineIndex++;
    }
    if (this.fineIndex >= this.fine.length) return false;
    const target = Math.floor(this.fine[this.fineIndex].time / this.step) * this.step;
    return target <= this.alignedCursor();
  }

  /** Reveal the next unit (one fine bar, or one whole bar). Returns false when nothing is left. */
  advance(): boolean {
    if (this.fineUsable()) {
      const f = this.fine[this.fineIndex++];
      const target = Math.floor(f.time / this.step) * this.step;
      const i = this.out.indexOf(target);
      if (i < 0) {
        this.out.upsert({ time: target, open: f.open, high: f.high, low: f.low, close: f.close }, 'live');
      } else {
        this.out.upsert(
          {
            time: target,
            open: this.out.open(i),
            high: Math.max(this.out.high(i), f.high),
            low: Math.min(this.out.low(i), f.low),
            close: f.close,
          },
          'live',
        );
      }
      this.cursor = Math.max(this.cursor, f.time + this.fineSeconds);
      // The candle just completed: swap our reconstruction for the authoritative bar.
      if (this.cursor % this.step === 0) this.settle(target);
      return true;
    }

    // Whole bars. If fine data ran out mid-candle, the first step completes that candle.
    const i = this.source.lowerBound(this.alignedCursor());
    if (i >= this.source.size) return false;
    const bar = this.source.bar(i)!;
    this.out.upsert(bar, 'history');
    this.cursor = bar.time + this.step;
    return true;
  }

  private alignedCursor(): UTCSeconds {
    return Math.floor(this.cursor / this.step) * this.step;
  }

  private settle(barTime: UTCSeconds): void {
    const i = this.source.indexOf(barTime);
    if (i >= 0) this.out.upsert(this.source.bar(i)!, 'history');
  }
}
