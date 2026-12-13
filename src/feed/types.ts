/**
 * Feed contract. A feed knows about a data vendor (Twelve Data, a mock, a replay file);
 * the chart never does. The demo glue wires `Feed` → `chart.setData()` / `chart.pushTick()`.
 *
 * Owner of this file: lead. Implementations (twelvedata.ts, chaos.ts): worker.
 */
import type { Bar, Tick, Timeframe, UTCSeconds } from '../core/types.ts';

export interface HistoryRequest {
  symbol: string; // vendor-neutral, e.g. "BTC/USD"
  timeframe: Timeframe;
  /** Return bars with open time < `before` (for paging back). Omit for the most recent bars. */
  before?: UTCSeconds;
  /** Return bars with open time >= `from` (for closing a hole after a reconnect). */
  from?: UTCSeconds;
  /** Max bars to return. Default 500. */
  limit?: number;
}

export type FeedState = 'connecting' | 'live' | 'reconnecting' | 'closed';

export interface FeedStatus {
  state: FeedState;
  /** Wall-clock time (seconds UTC) when the feed entered this state. */
  since: UTCSeconds;
  /** Human-readable reason, e.g. "socket closed (1006)", "retry in 2s". */
  detail?: string;
}

export interface FeedHandlers {
  /** Raw ticks, exactly as received: may be duplicated or out of order. The chart core sorts that out. */
  onTick(tick: Tick): void;
  /**
   * Called on every state change. After 'reconnecting' → 'live' the consumer is expected to call
   * `history({ from: lastKnownBarTime })` to close the hole — the feed does not do it implicitly.
   */
  onStatus?(status: FeedStatus): void;
}

export interface Feed {
  /**
   * Closed (and possibly one in-progress) bars, ascending by time, de-duplicated, times in UTC seconds.
   * Rejects with an Error on vendor/network failure; resolves with [] when there is simply no data.
   */
  history(req: HistoryRequest): Promise<Bar[]>;

  /** Start streaming ticks for a symbol. Returns an unsubscribe function that is safe to call twice. */
  subscribe(symbol: string, handlers: FeedHandlers): () => void;

  /** Close sockets, clear every timer. After this the feed must not call any handler again. */
  destroy(): void;
}
