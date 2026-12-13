/**
 * Live tail: the most recent minute bars, built by the server itself from the tick stream.
 *
 * Why: the vendor's REST history lags by about two minutes, and a browser that has just opened the page (or
 * switched timeframe) has seen none of the ticks of the current minute — its last candles would start in the
 * middle of a minute and be redrawn when history confirms them. The server is always on, so it keeps the
 * stream open and aggregates; `/api/history` hands these bars out next to the REST bars.
 *
 * Only bars that were watched from their first second are offered ("whole"): the bar in which the stream
 * started, and the first bar after a gap, are kept internally but never served — a partial bar is exactly
 * the artefact this exists to remove.
 */
import type { Bar, Tick } from '../src/core/types.ts';

type TailBar = Bar & { whole: boolean };

export class LiveTail {
  private readonly series = new Map<string, TailBar[]>();
  private readonly maxBars: number;

  constructor(maxBars = 30) {
    this.maxBars = Math.max(2, maxBars);
  }

  push(symbol: string, tick: Tick): void {
    if (!Number.isFinite(tick.time) || !Number.isFinite(tick.price)) return;
    const minute = Math.floor(tick.time / 60) * 60;
    let bars = this.series.get(symbol);
    if (!bars) this.series.set(symbol, (bars = []));
    const last = bars[bars.length - 1];
    if (!last || minute > last.time) {
      // Whole only when the previous minute was being watched too: then this tick really is the bar's first.
      bars.push({ time: minute, open: tick.price, high: tick.price, low: tick.price, close: tick.price, whole: !!last && minute - last.time === 60 });
      if (bars.length > this.maxBars) bars.splice(0, bars.length - this.maxBars);
    } else if (minute === last.time) {
      if (tick.price > last.high) last.high = tick.price;
      if (tick.price < last.low) last.low = tick.price;
      last.close = tick.price;
    } // older than the bar in progress: a late tick, ignored — history will have it
  }

  /** Whole minute bars with time > after, ascending. The last one is the minute still in progress. */
  bars(symbol: string, after = -Infinity): Bar[] {
    const out: Bar[] = [];
    for (const b of this.series.get(symbol) ?? []) {
      if (b.whole && b.time > after) out.push({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close });
    }
    return out;
  }
}
