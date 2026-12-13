/**
 * Shared data contract of the charting core.
 *
 * Everything in src/core is plain data + pure functions: no DOM, no timers, no network.
 * These types are the only thing a feed adapter, a renderer or a host needs to agree on.
 */

/** UNIX time in seconds, UTC. For a bar this is always the bar OPEN time, aligned to its timeframe. */
export type UTCSeconds = number;

/** One OHLC candle. `volume` is optional: Twelve Data has none for crypto and forex. */
export interface Bar {
  time: UTCSeconds;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

/** One live price event. `time` is the event time (not aligned), seconds UTC, may be fractional. */
export interface Tick {
  time: UTCSeconds;
  price: number;
  volume?: number;
}

/** Supported timeframes. The key is what the public API accepts; the value is the bar length in seconds. */
export const TIMEFRAMES = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
} as const;

export type Timeframe = keyof typeof TIMEFRAMES;

export function timeframeSeconds(tf: Timeframe): number {
  return TIMEFRAMES[tf];
}

/** Open time of the bar that contains `time` on the given timeframe. Bars are aligned to the UTC epoch. */
export function alignToTimeframe(time: UTCSeconds, tf: Timeframe): UTCSeconds {
  const step = TIMEFRAMES[tf];
  return Math.floor(time / step) * step;
}

/**
 * Where a bar came from. The chart keeps this per bar so it can be honest about data quality:
 * - 'history'  — closed bar from the history API (authoritative)
 * - 'live'     — built locally from ticks (high/low are only as precise as the tick stream)
 * - 'backfill' — fetched after a reconnect or a late arrival to close a hole
 */
export type BarSource = 'history' | 'live' | 'backfill';

/** What happened when an update was applied to the store. Returned to callers, never thrown. */
export type UpdateResult =
  | 'appended' // new bar at the right edge
  | 'updated' // replaced/merged an existing bar (duplicate or in-progress bar)
  | 'inserted' // out-of-order bar placed in the middle
  | 'ignored'; // invalid input or stale tick older than what we already have
