/**
 * Closing holes after a reconnect — the glue every integrator needs and nobody wants to write twice.
 *
 * A live stream does not replay what was missed. After a reconnect (or a laptop waking up) the series has a hole,
 * and ticks have ALREADY put a fresh bar to the right of it — so "re-fetch the last few bars" never reaches the
 * hole once it is wider than those few bars. The rule here: start from the oldest unexplained hole near the live
 * edge and fetch exactly that range.
 *
 * Framework-free: it needs a `Feed`, a bar store to inspect and a function to merge bars with. The chart is not
 * imported, so the same helper serves the demo, the harness, tests and a non-browser consumer.
 */
import { findGaps } from '../core/bar-store.ts';
import type { BarStore } from '../core/bar-store.ts';
import { TIMEFRAMES } from '../core/types.ts';
import type { Bar, BarSource, Timeframe, UTCSeconds } from '../core/types.ts';
import type { Feed } from './types.ts';

export interface BackfillPlan {
  /** Open time of the first bar to request (inclusive). */
  from: UTCSeconds;
  /** Exclusive upper bound: one step past the newest bar we hold. */
  before: UTCSeconds;
  /** How many bars that range can contain, plus a little slack. */
  limit: number;
  /** Start of the hole this plan is meant to close, or null for a routine tail sync. */
  hole: UTCSeconds | null;
}

export interface BackfillOptions {
  /** Bars re-fetched at the live edge when there is no hole: replaces tick-built bars with authoritative ones. Default 5. */
  tailBars?: number;
  /** Only holes within this many bars of the live edge are closed here (older ones are a paging concern). Default 3000. */
  lookbackBars?: number;
  /** Largest range one request may cover. Beyond it `planBackfill` returns 'reload'. Default 5000. */
  maxBars?: number;
  /** A hole the vendor did not fill after this many attempts is left alone, and stays flagged on the chart. Default 2. */
  maxTries?: number;
  /** Gaps longer than this are market closures, not holes (same meaning as the chart option). Default 0 = every gap counts. */
  sessionGapSeconds?: number;
}

export interface BackfillRunOptions {
  /**
   * "The stream was down until this moment" (seconds UTC, normally the current time). Pass it right after a
   * reconnect: at that instant no tick has arrived yet, so the store shows no hole — the hole only appears
   * when the first tick opens a fresh bar. With `until` the request runs from the tail up to now regardless.
   */
  until?: UTCSeconds;
}

/**
 * Decide what to fetch. Pure apart from `tries`, which counts attempts per hole (keyed by the hole's start time)
 * so that a hole the vendor really does not have is not requested forever.
 * Returns null when the store is empty, 'reload' when the range is too large to patch.
 */
export function planBackfill(
  store: BarStore,
  stepSeconds: number,
  tries: Map<UTCSeconds, number>,
  options: BackfillOptions & BackfillRunOptions = {},
): BackfillPlan | 'reload' | null {
  const last = store.lastTime;
  if (last === undefined || !(stepSeconds > 0)) return null;
  const tailBars = options.tailBars ?? 5;
  const maxTries = options.maxTries ?? 2;
  let from = last - stepSeconds * tailBars;
  let hole: UTCSeconds | null = null;
  const first = Math.max(0, store.size - (options.lookbackBars ?? 3000));
  for (const gap of findGaps(store, stepSeconds, first, store.size - 1, options.sessionGapSeconds ?? 0)) {
    const used = tries.get(gap.from) ?? 0;
    if (used >= maxTries) continue; // asked enough times: it is a real hole in the vendor's data
    tries.set(gap.from, used + 1);
    hole = gap.from;
    from = Math.min(from, gap.from - stepSeconds); // one bar before the hole, so the edges are re-confirmed too
    break; // the oldest one; everything newer falls inside the same request
  }
  // Normally up to the newest bar we hold; after a reconnect up to "now", where bars exist that we never saw.
  let before = last + stepSeconds;
  if (options.until !== undefined && Number.isFinite(options.until)) {
    before = Math.max(before, (Math.floor(options.until / stepSeconds) + 1) * stepSeconds);
  }
  const limit = Math.ceil((before - from) / stepSeconds) + 2;
  if (limit > (options.maxBars ?? 5000)) return 'reload';
  return { from, before, limit: Math.max(50, limit), hole };
}

export interface BackfillTarget {
  /** The store to inspect for holes (for a chart: `chart.model.store`). */
  store: BarStore;
  /** Merge fetched bars (for a chart: `(bars, source) => chart.mergeData(bars, source)`). Returns how many changed. */
  merge(bars: readonly Bar[], source: BarSource): number;
}

export type BackfillResult =
  | { kind: 'merged'; requested: BackfillPlan; received: number; changed: number; holesLeft: number }
  | { kind: 'reload' } // away too long: the caller should load history from scratch
  | { kind: 'empty' }; // nothing in the store yet

/**
 * A reusable hole closer for one series. Call `run(…, { until: now })` after every `reconnecting → live`
 * transition and plain `run()` on a slow timer (history lags the stream by a couple of bars); call `reset()` when the series is replaced.
 * `run()` rejects only when `feed.history()` rejects; the store is untouched in that case.
 */
export function createBackfill(feed: Feed, target: BackfillTarget, options: BackfillOptions = {}) {
  const tries = new Map<UTCSeconds, number>();
  let generation = 0;
  return {
    async run(symbol: string, timeframe: Timeframe, runOptions: BackfillRunOptions = {}): Promise<BackfillResult> {
      const step = TIMEFRAMES[timeframe];
      const mine = generation;
      const plan = planBackfill(target.store, step, tries, { ...options, ...runOptions });
      if (plan === null) return { kind: 'empty' };
      if (plan === 'reload') return { kind: 'reload' };
      const bars = await feed.history({ symbol, timeframe, from: plan.from, before: plan.before, limit: plan.limit });
      // The series was replaced while we were waiting: these bars belong to the previous one.
      const changed = mine === generation && bars.length ? target.merge(bars, 'backfill') : 0;
      const holesLeft = findGaps(target.store, step, Math.max(0, target.store.size - (options.lookbackBars ?? 3000)), target.store.size - 1, options.sessionGapSeconds ?? 0).length;
      return { kind: 'merged', requested: plan, received: bars.length, changed, holesLeft };
    },
    /** Forget attempt counters and invalidate requests in flight (symbol or timeframe changed). */
    reset(): void {
      tries.clear();
      generation++;
    },
  };
}
