/**
 * ChaosFeed — wraps any `Feed` and damages its stream on purpose, deterministically.
 *
 * Real feeds misbehave rarely and never on demand. This wrapper makes every edge case the chart must
 * survive reproducible from a seed: duplicates, reordering, drops, late ticks from an already closed bar,
 * holes in history, and manual disconnect / reconnect. It is used by the demo ("break it" buttons) and by tests.
 *
 * No timers: held-back ticks are released by later ticks, so there is nothing to leak and `destroy()` is trivial.
 */
import type { Bar, Tick } from '../core/types.ts';
import type { Feed, FeedHandlers, FeedStatus, HistoryRequest } from './types.ts';
import type { LiquidationEvent, LiquidationSource } from './proxy.ts';
import { createRng } from './random.ts';

export interface ChaosOptions {
  /** Seed of the chaos decisions (independent of the wrapped feed). Default 1. */
  seed: number;
  /** Probability [0..1] that a tick is delivered twice. */
  duplicateRate: number;
  /** Probability that a tick is held back and delivered after `reorderDepth` later ticks. */
  reorderRate: number;
  reorderDepth: number;
  /** Probability that a tick is lost. */
  dropRate: number;
  /** Probability that a tick arrives `lateTickSeconds` late (after ticks that are that much newer). */
  lateRate: number;
  /** 60+ on a 1m chart makes the tick belong to a bar that has already closed. */
  lateTickSeconds: number;
  /** Cut this many consecutive bars out of every history response (the hole ends `gapBars` bars before the last one). */
  gapBars: number;
}

export interface ChaosStats {
  delivered: number;
  duplicated: number;
  reordered: number;
  dropped: number;
  late: number;
  missedWhileDisconnected: number;
  historyBarsRemoved: number;
}

export interface ChaosFeed extends Feed {
  /** Change any option on the fly. Changing `seed` restarts the random sequence. */
  set(options: Partial<ChaosOptions>): void;
  options(): ChaosOptions;
  /** Simulate a dropped connection: status → 'reconnecting', ticks are lost, history() rejects. */
  disconnect(detail?: string): void;
  /** Bring the connection back: status → 'live'. The consumer is expected to backfill via history({ from }). */
  reconnect(): void;
  readonly connected: boolean;
  stats(): ChaosStats;
}

const DEFAULTS: ChaosOptions = {
  seed: 1, duplicateRate: 0, reorderRate: 0, reorderDepth: 3, dropRate: 0, lateRate: 0, lateTickSeconds: 90, gapBars: 0,
};

interface Sub {
  handlers: FeedHandlers;
  stop: () => void;
  /** Ticks waiting for `left` more deliveries (reorder) or for stream time `until` (late). */
  held: { tick: Tick; left: number; until: number }[];
  innerStatus?: FeedStatus;
}

/**
 * Wrap a feed. Optional capabilities of the wrapped feed are kept: when it is also a `LiquidationSource`
 * (the mock and the proxy feeds are), so is the result — events pass through untouched, but obey
 * disconnect()/reconnect() like everything else that comes over the same connection.
 */
export function withChaos<F extends Feed & LiquidationSource>(feed: F, initial?: Partial<ChaosOptions>): ChaosFeed & LiquidationSource;
export function withChaos(feed: Feed, initial?: Partial<ChaosOptions>): ChaosFeed;
export function withChaos(feed: Feed, initial: Partial<ChaosOptions> = {}): ChaosFeed {
  let opts: ChaosOptions = { ...DEFAULTS, ...initial };
  let rng = createRng(opts.seed);
  let connected = true;
  let destroyed = false;
  const subs = new Set<Sub>();
  const liqStops = new Set<() => void>();
  const zero = (): ChaosStats => ({ delivered: 0, duplicated: 0, reordered: 0, dropped: 0, late: 0, missedWhileDisconnected: 0, historyBarsRemoved: 0 });
  let counters = zero();

  const roll = (rate: number) => rate > 0 && rng() < rate;
  const nowSec = () => Date.now() / 1000;

  function deliver(sub: Sub, tick: Tick): void {
    if (destroyed || !subs.has(sub)) return;
    counters.delivered++;
    sub.handlers.onTick(tick);
  }

  /** Deliver held ticks whose condition is met; `streamTime` is the time of the tick that was just delivered. */
  function release(sub: Sub, streamTime: number): void {
    if (sub.held.length === 0) return;
    const due: Tick[] = [];
    sub.held = sub.held.filter((h) => {
      if (h.left > 0) h.left--;
      if (h.left === 0 && streamTime >= h.until) { due.push(h.tick); return false; }
      return true;
    });
    for (const tick of due) deliver(sub, tick);
  }

  function onTick(sub: Sub, tick: Tick): void {
    if (destroyed) return;
    if (!connected) { counters.missedWhileDisconnected++; return; }
    if (roll(opts.dropRate)) { counters.dropped++; return; }
    if (roll(opts.lateRate)) {
      counters.late++;
      sub.held.push({ tick, left: 0, until: tick.time + opts.lateTickSeconds });
      return;
    }
    if (roll(opts.reorderRate)) {
      counters.reordered++;
      sub.held.push({ tick, left: Math.max(1, Math.floor(opts.reorderDepth)), until: -Infinity });
      return;
    }
    deliver(sub, tick);
    if (roll(opts.duplicateRate)) { counters.duplicated++; deliver(sub, { ...tick }); }
    release(sub, tick.time);
  }

  function emit(sub: Sub, status: FeedStatus): void {
    if (!destroyed && subs.has(sub)) sub.handlers.onStatus?.(status);
  }

  function subscribe(symbol: string, handlers: FeedHandlers): () => void {
    if (destroyed) return () => {};
    const sub: Sub = { handlers, stop: () => {}, held: [] };
    subs.add(sub);
    sub.stop = feed.subscribe(symbol, {
      onTick: (tick) => onTick(sub, tick),
      onStatus: (status) => {
        sub.innerStatus = status;
        if (connected) emit(sub, status); // while "disconnected" the consumer must keep seeing 'reconnecting'
      },
    });
    if (!connected) emit(sub, { state: 'reconnecting', since: nowSec(), detail: 'chaos: disconnected' });
    return () => {
      if (!subs.delete(sub)) return;
      sub.held = [];
      sub.stop();
    };
  }

  async function history(req: HistoryRequest): Promise<Bar[]> {
    if (!connected) throw new Error('chaos: disconnected');
    const bars = await feed.history(req);
    const gap = Math.floor(opts.gapBars);
    if (gap <= 0 || bars.length < gap + 2) return bars;
    // Keep the first and the last bars; remove `gap` bars ending `gap` bars before the end (clamped).
    const end = Math.max(1 + gap, bars.length - gap);
    const start = end - gap;
    counters.historyBarsRemoved += gap;
    return [...bars.slice(0, start), ...bars.slice(end)];
  }

  const inner = feed as Feed & Partial<LiquidationSource>;
  const liquidationSource: Partial<LiquidationSource> =
    typeof inner.liquidations === 'function' && typeof inner.onLiquidation === 'function'
      ? {
          async liquidations(symbol: string, from?: number) {
            if (!connected) throw new Error('chaos: disconnected');
            return inner.liquidations!(symbol, from);
          },
          onLiquidation(symbol: string, handler: (e: LiquidationEvent) => void) {
            if (destroyed) return () => {};
            const stopInner = inner.onLiquidation!(symbol, (e) => {
              if (!destroyed && connected && liqStops.has(stop)) handler(e); // events during a disconnect are lost, like ticks
            });
            const stop = (): void => {
              if (!liqStops.delete(stop)) return;
              stopInner();
            };
            liqStops.add(stop);
            return stop;
          },
        }
      : {};

  return {
    ...liquidationSource,
    history,
    subscribe,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (const sub of subs) sub.stop();
      subs.clear();
      for (const stop of [...liqStops]) stop();
      feed.destroy();
    },
    set(next) {
      const reseed = next.seed !== undefined && next.seed !== opts.seed;
      opts = { ...opts, ...next };
      if (reseed) rng = createRng(opts.seed);
    },
    options: () => ({ ...opts }),
    disconnect(detail = 'chaos: manual disconnect') {
      if (!connected || destroyed) return;
      connected = false;
      const status: FeedStatus = { state: 'reconnecting', since: nowSec(), detail };
      for (const sub of [...subs]) { sub.held = []; emit(sub, status); }
    },
    reconnect() {
      if (connected || destroyed) return;
      connected = true;
      const since = nowSec();
      for (const sub of [...subs]) {
        // If the real feed is itself down, surface its real state instead of a fake 'live'.
        const inner = sub.innerStatus;
        emit(sub, inner && inner.state !== 'live' ? inner : { state: 'live', since, detail: 'chaos: reconnected' });
      }
    },
    get connected() { return connected; },
    stats: () => ({ ...counters }),
  };
}
