/**
 * MockFeed — a network-free, deterministic `Feed`.
 *
 * Design: the price is a pure function of (seed, symbol, time), not an accumulated random walk.
 *   1. Minute anchors come from multi-octave value noise, so any minute is random-access in O(octaves).
 *   2. A minute bar (open/high/low/close) is derived from the anchors in O(1).
 *   3. Ticks inside a minute follow a path through four waypoints (open → low/high → close), clamped to
 *      [low, high]. So aggregating the ticks of a minute gives exactly that minute bar, and every higher
 *      timeframe is an aggregate of minute bars. History and live ticks can never disagree.
 * Nothing is stored except a small cache: 500 daily bars cost ~720k anchor evaluations, not 43M ticks.
 *
 * No DOM, no network. Time is injected (`now`), and ticks can be pumped manually for tests.
 */
import type { Bar, Tick, Timeframe, UTCSeconds } from '../core/types.ts';
import { TIMEFRAMES } from '../core/types.ts';
import type { Feed, FeedHandlers, FeedState, HistoryRequest } from './types.ts';
import { hash32, hashString, hashUnit } from './random.ts';

export interface MockFeedOptions {
  /** Same seed → same prices for the same symbol and time. Default 1. */
  seed?: number;
  /** Price around which the series lives. Default depends on the symbol (BTC/USD ≈ 48000), else 100. */
  startPrice?: number;
  /** Relative volatility per sqrt(second). Default 0.0002 (≈0.15% per minute). */
  volatility?: number;
  /** Tick spacing. Must divide 60000 and give at least 4 ticks per minute. Default 1000. */
  tickIntervalMs?: number;
  /** Clock in milliseconds. Default Date.now. Inject a fake one in tests. */
  now?: () => number;
  /** When false no timer is created; call `pump()` yourself. Default true. */
  autoStart?: boolean;
}

export interface MockFeed extends Feed {
  /** Emit every tick that became due since the last call. Returns how many were delivered. */
  pump(): number;
  /** The tick on the grid at or before `time` (pure, no side effects). */
  tickAt(symbol: string, time: UTCSeconds): Tick;
  /** The bar that opens at `time` on `timeframe`; with `upTo`, only ticks with time <= upTo are aggregated. */
  barAt(symbol: string, timeframe: Timeframe, time: UTCSeconds, upTo?: UTCSeconds): Bar | null;
}

const DEFAULT_PRICES: Record<string, number> = {
  'BTC/USD': 48000, 'ETH/USD': 2600, 'SOL/USD': 140, 'EUR/USD': 1.08, 'GBP/USD': 1.27, 'USD/JPY': 150, 'AAPL': 340,
};
const OCTAVES = 11; // lattice periods of 4^i minutes: 1 min … ~2 years
const MAX_CATCH_UP = 120; // ticks delivered at once after the timer was throttled (background tab)
const MAX_LIMIT = 5000;

interface Sub {
  symbol: string;
  handlers: FeedHandlers;
  lastIndex: number; // last emitted tick grid index
}

export function createMockFeed(options: MockFeedOptions = {}): MockFeed {
  const seed = (options.seed ?? 1) | 0;
  const volatility = options.volatility ?? 0.0002;
  const tickMs = options.tickIntervalMs ?? 1000;
  const now = options.now ?? Date.now;
  const autoStart = options.autoStart ?? true;
  if (!(tickMs > 0) || 60000 % tickMs !== 0 || 60000 / tickMs < 4) {
    throw new Error(`MockFeed: tickIntervalMs must divide 60000 and be <= 15000, got ${tickMs}`);
  }
  const perMinute = 60000 / tickMs;
  const tickSec = tickMs / 1000;

  const subs = new Set<Sub>();
  const barCache = new Map<string, Bar>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let destroyed = false;

  // ---- pure price model -------------------------------------------------------------------------

  const streams = new Map<string, { id: number; base: number; decimals: number }>();
  function stream(symbol: string) {
    let s = streams.get(symbol);
    if (!s) {
      const base = options.startPrice ?? DEFAULT_PRICES[symbol] ?? 100;
      s = { id: hash32(seed, hashString(symbol)), base, decimals: base >= 100 ? 2 : base >= 1 ? 5 : 8 };
      streams.set(symbol, s);
    }
    return s;
  }
  const round = (v: number, decimals: number) => {
    const k = 10 ** decimals;
    return Math.round(v * k) / k;
  };

  /** Price at the minute boundary `m` (minutes since epoch). */
  function anchor(symbol: string, m: number): number {
    const s = stream(symbol);
    let log = 0;
    let period = 1;
    for (let i = 0; i < OCTAVES; i++) {
      const x = m / period;
      const n = Math.floor(x);
      const f = x - n;
      const a = hashUnit(s.id, i, n);
      const b = hashUnit(s.id, i, n + 1);
      log += 0.5 * volatility * Math.sqrt(60 * period) * (a + (b - a) * f);
      period *= 4;
    }
    return round(s.base * Math.exp(log), s.decimals);
  }

  /** Closed minute bar, O(1). */
  function minuteBar(symbol: string, m: number): Bar {
    const s = stream(symbol);
    const open = anchor(symbol, m);
    const next = anchor(symbol, m + 1);
    const close = round(next * (1 + volatility * Math.sqrt(tickSec) * hashUnit(s.id, 101, m)), s.decimals);
    const sigma = 0.6 * volatility * Math.sqrt(60) * open;
    const high = round(Math.max(open, close) + Math.abs(hashUnit(s.id, 102, m)) * sigma, s.decimals);
    const low = round(Math.max(Math.min(open, close) - Math.abs(hashUnit(s.id, 103, m)) * sigma, open * 0.5), s.decimals);
    return { time: m * 60, open, high, low, close };
  }

  /** Price of tick `j` (0 … perMinute-1) inside minute `m`. Touches the bar's high and low exactly once each. */
  function tickPrice(symbol: string, m: number, j: number): number {
    const s = stream(symbol);
    const bar = minuteBar(symbol, m);
    const last = perMinute - 1;
    if (j <= 0) return bar.open;
    if (j >= last) return bar.close;
    const interior = perMinute - 2; // indices 1 … last-1
    const jl = 1 + (hash32(s.id, 104, m) % interior);
    let jh = 1 + (hash32(s.id, 105, m) % interior);
    if (jh === jl) jh = jl < last - 1 ? jl + 1 : jl - 1;
    if (j === jl) return bar.low;
    if (j === jh) return bar.high;
    // Piecewise-linear between the waypoints around j, plus a little noise, clamped into the bar's range.
    const first = jl < jh ? { j: jl, p: bar.low } : { j: jh, p: bar.high };
    const second = jl < jh ? { j: jh, p: bar.high } : { j: jl, p: bar.low };
    let a = { j: 0, p: bar.open };
    let b = first;
    if (j > second.j) { a = second; b = { j: last, p: bar.close }; }
    else if (j > first.j) { a = first; b = second; }
    const base = a.p + ((b.p - a.p) * (j - a.j)) / (b.j - a.j);
    const noise = hashUnit(s.id, 106, m, j) * 0.15 * (bar.high - bar.low);
    return round(Math.min(bar.high, Math.max(bar.low, base + noise)), s.decimals);
  }

  const gridIndex = (timeSec: number) => Math.floor((timeSec * 1000 + 1e-6) / tickMs);
  function tickOfIndex(symbol: string, index: number): Tick {
    const m = Math.floor(index / perMinute);
    const j = index - m * perMinute;
    return { time: m * 60 + j * tickSec, price: tickPrice(symbol, m, j) };
  }

  function barAt(symbol: string, timeframe: Timeframe, time: UTCSeconds, upTo?: UTCSeconds): Bar | null {
    const step = TIMEFRAMES[timeframe];
    if (!Number.isFinite(time) || time < 0 || time % step !== 0) return null;
    const end = time + step;
    const partial = upTo !== undefined && upTo < end - tickSec + 1e-9;
    if (partial && upTo! < time) return null;
    const key = `${symbol}|${timeframe}|${time}`;
    if (!partial) {
      const hit = barCache.get(key);
      if (hit) return { ...hit };
    }
    const m0 = time / 60;
    const m1 = end / 60;
    const lastIndex = partial ? gridIndex(upTo!) : Infinity;
    let bar: Bar | null = null;
    for (let m = m0; m < m1; m++) {
      const firstIndex = m * perMinute;
      if (firstIndex > lastIndex) break;
      let part: Bar;
      if (lastIndex >= firstIndex + perMinute - 1) {
        part = minuteBar(symbol, m);
      } else {
        // In-progress minute: aggregate the ticks that already happened.
        const open = tickPrice(symbol, m, 0);
        part = { time: m * 60, open, high: open, low: open, close: open };
        for (let j = 1; firstIndex + j <= lastIndex; j++) {
          const p = tickPrice(symbol, m, j);
          if (p > part.high) part.high = p;
          if (p < part.low) part.low = p;
          part.close = p;
        }
      }
      if (!bar) bar = { time, open: part.open, high: part.high, low: part.low, close: part.close };
      else {
        if (part.high > bar.high) bar.high = part.high;
        if (part.low < bar.low) bar.low = part.low;
        bar.close = part.close;
      }
    }
    if (bar && !partial) {
      if (barCache.size > 20000) barCache.clear();
      barCache.set(key, { ...bar });
    }
    return bar;
  }

  // ---- Feed -------------------------------------------------------------------------------------

  function history(req: HistoryRequest): Promise<Bar[]> {
    const step = TIMEFRAMES[req.timeframe];
    if (!step) return Promise.reject(new Error(`MockFeed: unknown timeframe ${String(req.timeframe)}`));
    const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(req.limit ?? 500)));
    const nowSec = now() / 1000;
    const current = Math.floor(nowSec / step) * step; // the in-progress bar
    let lastTime = current;
    if (req.before !== undefined) lastTime = Math.min(lastTime, (Math.ceil(req.before / step) - 1) * step);
    let firstTime = lastTime - (limit - 1) * step;
    if (req.from !== undefined) firstTime = Math.max(firstTime, Math.ceil(req.from / step) * step);
    firstTime = Math.max(firstTime, 0);
    const bars: Bar[] = [];
    for (let t = firstTime; t <= lastTime; t += step) {
      const bar = barAt(req.symbol, req.timeframe, t, nowSec);
      if (bar) bars.push(bar);
    }
    return Promise.resolve(bars);
  }

  function emitStatus(sub: Sub, state: FeedState, detail?: string): void {
    sub.handlers.onStatus?.({ state, since: now() / 1000, detail });
  }

  function pump(): number {
    if (destroyed) return 0;
    const index = gridIndex(now() / 1000);
    let delivered = 0;
    for (const sub of [...subs]) {
      if (index - sub.lastIndex > MAX_CATCH_UP) sub.lastIndex = index - MAX_CATCH_UP;
      while (sub.lastIndex < index && subs.has(sub) && !destroyed) {
        sub.lastIndex++;
        sub.handlers.onTick(tickOfIndex(sub.symbol, sub.lastIndex));
        delivered++;
      }
    }
    return delivered;
  }

  function syncTimer(): void {
    const wanted = autoStart && subs.size > 0 && !destroyed;
    if (wanted && timer === null) timer = setInterval(pump, tickMs);
    else if (!wanted && timer !== null) { clearInterval(timer); timer = null; }
  }

  function subscribe(symbol: string, handlers: FeedHandlers): () => void {
    if (destroyed) return () => {};
    const sub: Sub = { symbol, handlers, lastIndex: gridIndex(now() / 1000) };
    subs.add(sub);
    syncTimer();
    emitStatus(sub, 'live', 'mock feed');
    return () => {
      if (!subs.delete(sub)) return;
      syncTimer();
    };
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    subs.clear();
    barCache.clear();
    syncTimer();
  }

  return {
    history,
    subscribe,
    destroy,
    pump,
    tickAt: (symbol, time) => tickOfIndex(symbol, gridIndex(time)),
    barAt,
  };
}
