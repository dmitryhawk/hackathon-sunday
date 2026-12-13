/**
 * Liquidation events from OKX perpetual swaps (public data, no API key).
 *
 * What this is: a feed of liquidations that ALREADY HAPPENED on one exchange (OKX, e.g. BTC-USDT-SWAP).
 * What this is not: a predictive "liquidation map" of where other traders' stops sit — that needs
 * position data nobody publishes. The chart's price comes from Twelve Data (spot), so levels are close
 * to, but not identical with, the candles. The UI must name the source; `sourceName()` provides it.
 *
 *   REST  GET https://www.okx.com/api/v5/public/liquidation-orders?instType=SWAP&instFamily=BTC-USDT&state=filled
 *   WS    wss://ws.okx.com/ws/v5/public  →  {"op":"subscribe","args":[{"channel":"liquidation-orders","instType":"SWAP"}]}
 *
 * BTC liquidations come in bursts and the stream can be silent for minutes, so the buffer is seeded from
 * REST on start and re-seeded after every reconnect. If OKX is unreachable the service reports
 * 'unavailable' and returns no events; it never throws into the server.
 */
import WebSocket from 'ws';
import type { LiquidationEvent } from '../src/feed/proxy.ts';
import { backoffMs } from './twelvedata.ts';

export type { LiquidationEvent };
export type LiquidationState = 'live' | 'mock' | 'unavailable';

export interface LiquidationService {
  readonly state: LiquidationState;
  /** Human-readable origin for the UI, e.g. "OKX BTC-USDT-SWAP". Null when the symbol has no liquidation data. */
  sourceName(symbol: string): string | null;
  /** Events with time >= from (all buffered ones when omitted), ascending by time. */
  events(symbol: string, from?: number): Promise<LiquidationEvent[]>;
  subscribe(symbol: string, handler: (event: LiquidationEvent) => void): () => void;
  destroy(): void;
}

export const OKX_REST = 'https://www.okx.com/api/v5/public';
export const OKX_WS = 'wss://ws.okx.com/ws/v5/public';

export interface OkxInstrument {
  instId: string;
  instFamily: string;
  /** Contract value in the base currency: `sz` is in contracts, size = sz * ctVal. */
  ctVal: number;
}

/** Our vendor-neutral symbols → OKX perpetual swaps. ctVal defaults are refreshed from OKX on start. */
export const OKX_INSTRUMENTS: Record<string, OkxInstrument> = {
  'BTC/USD': { instId: 'BTC-USDT-SWAP', instFamily: 'BTC-USDT', ctVal: 0.01 },
  'ETH/USD': { instId: 'ETH-USDT-SWAP', instFamily: 'ETH-USDT', ctVal: 0.1 },
};

// ---- pure helpers (tested in tests/feed/liquidations.test.ts) ------------------------------------------

/** Identity of an event for de-duplication between REST pages, WS frames and reconnect refills. */
export function liquidationKey(e: LiquidationEvent): string {
  return `${Math.round(e.time * 1000)}|${e.price}|${e.size}|${e.side}`;
}

/**
 * OKX payload (`data` of a REST response or of a WS push) → events per instId.
 * Converts contracts → base currency, milliseconds → seconds, strings → numbers; drops malformed rows.
 */
export function parseOkxLiquidations(data: unknown, ctValOf: (instId: string) => number | undefined): Map<string, LiquidationEvent[]> {
  const out = new Map<string, LiquidationEvent[]>();
  if (!Array.isArray(data)) return out;
  for (const group of data) {
    if (!group || typeof group !== 'object') continue;
    const g = group as { instId?: unknown; details?: unknown };
    if (typeof g.instId !== 'string' || !Array.isArray(g.details)) continue;
    const ctVal = ctValOf(g.instId);
    if (!ctVal) continue; // an instrument we do not track
    for (const row of g.details) {
      if (!row || typeof row !== 'object') continue;
      const d = row as Record<string, unknown>;
      const ms = Number(d.ts ?? d.time);
      const price = Number(d.bkPx);
      const contracts = Number(d.sz);
      // posSide is the liquidated position. In net mode it is "net": then a forced SELL closed a long.
      const side = d.posSide === 'long' || d.posSide === 'short' ? d.posSide : d.side === 'sell' ? 'long' : d.side === 'buy' ? 'short' : null;
      if (!Number.isFinite(ms) || ms <= 0 || !(price > 0) || !(contracts > 0) || !side) continue;
      const event: LiquidationEvent = { time: ms / 1000, price, size: roundSize(contracts * ctVal), side };
      let list = out.get(g.instId);
      if (!list) out.set(g.instId, (list = []));
      list.push(event);
    }
  }
  return out;
}

const roundSize = (v: number) => Math.round(v * 1e8) / 1e8;

/** Bounded, time-ordered, de-duplicated event store. */
export class LiquidationBuffer {
  private items: LiquidationEvent[] = [];
  private keys = new Set<string>();
  private readonly capacity: number;

  constructor(capacity = 2000) {
    this.capacity = capacity;
  }

  get size(): number {
    return this.items.length;
  }

  /** Returns true when the event is new (false for a duplicate, or one older than a full buffer holds). */
  add(event: LiquidationEvent): boolean {
    const key = liquidationKey(event);
    if (this.keys.has(key)) return false;
    if (this.items.length >= this.capacity && event.time <= this.items[0].time) return false;
    // Insert keeping ascending time; new events almost always belong at the end.
    let i = this.items.length;
    while (i > 0 && this.items[i - 1].time > event.time) i--;
    this.items.splice(i, 0, event);
    this.keys.add(key);
    while (this.items.length > this.capacity) this.keys.delete(liquidationKey(this.items.shift()!));
    return true;
  }

  since(from?: number): LiquidationEvent[] {
    if (from === undefined) return this.items.slice();
    let lo = 0;
    let hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.items[mid].time < from) lo = mid + 1;
      else hi = mid;
    }
    return this.items.slice(lo);
  }
}

// ---- OKX service --------------------------------------------------------------------------------------

export interface OkxOptions {
  log?: (line: string) => void;
  capacity?: number;
  /** REST pages (100 events each) fetched per symbol when seeding. Default 3. */
  seedPages?: number;
}

export function createOkxLiquidations(options: OkxOptions = {}): LiquidationService {
  const log = options.log ?? (() => {});
  const seedPages = options.seedPages ?? 3;
  const instruments = new Map<string, OkxInstrument & { symbol: string }>();
  const buffers = new Map<string, LiquidationBuffer>();
  const handlers = new Map<string, Set<(e: LiquidationEvent) => void>>();
  for (const [symbol, inst] of Object.entries(OKX_INSTRUMENTS)) {
    instruments.set(inst.instId, { ...inst, symbol });
    buffers.set(symbol, new LiquidationBuffer(options.capacity ?? 2000));
  }

  let ws: WebSocket | null = null;
  let wsOpen = false;
  let restOk = false;
  let attempt = 0;
  let destroyed = false;
  let seeding = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let lastMessageAt = 0;
  const abort = new AbortController();

  function ingest(data: unknown, live: boolean): number {
    let added = 0;
    for (const [instId, events] of parseOkxLiquidations(data, (id) => instruments.get(id)?.ctVal)) {
      const symbol = instruments.get(instId)!.symbol;
      const buffer = buffers.get(symbol)!;
      for (const event of events) {
        if (!buffer.add(event)) continue;
        added++;
        if (live) for (const h of [...(handlers.get(symbol) ?? [])]) h(event);
      }
    }
    return added;
  }

  async function getJson(url: string): Promise<{ code?: string; data?: unknown }> {
    const res = await fetch(url, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]) });
    return (await res.json()) as { code?: string; data?: unknown };
  }
  const pause = (ms: number) => new Promise<void>((done) => { const t = setTimeout(done, ms); abort.signal.addEventListener('abort', () => { clearTimeout(t); done(); }, { once: true }); });

  /** Fill the buffers from REST: on start and after every reconnect (the stream does not replay). */
  async function seed(): Promise<void> {
    if (seeding || destroyed) return;
    seeding = true;
    try {
      for (const inst of instruments.values()) {
        try { // contract size can change; trust OKX over the built-in default
          const info = await getJson(`${OKX_REST}/instruments?instType=SWAP&instId=${inst.instId}`);
          const ctVal = Number((info.data as { ctVal?: string }[] | undefined)?.[0]?.ctVal);
          if (ctVal > 0) inst.ctVal = ctVal;
        } catch { /* keep the default */ }
        let after: number | undefined;
        for (let page = 0; page < seedPages && !destroyed; page++) {
          const url = `${OKX_REST}/liquidation-orders?instType=SWAP&instFamily=${inst.instFamily}&state=filled&limit=100${after ? `&after=${after}` : ''}`;
          const body = await getJson(url);
          if (body.code !== '0') throw new Error(`OKX REST code ${body.code}`);
          restOk = true;
          const parsed = parseOkxLiquidations(body.data, (id) => instruments.get(id)?.ctVal).get(inst.instId) ?? [];
          const added = ingest(body.data, false);
          if (parsed.length === 0 || added === 0) break; // nothing older, or the page repeated what we have
          after = Math.floor(Math.min(...parsed.map((e) => e.time)) * 1000);
          await pause(1100); // public limit: 2 requests per 2 seconds
        }
        await pause(1100);
      }
      log(`liquidations seeded: ${[...buffers].map(([s, b]) => `${s} ${b.size}`).join(', ')}`);
    } catch (err) {
      if (!destroyed) log(`liquidations REST failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      seeding = false;
    }
  }

  function connect(): void {
    if (destroyed || ws) return;
    const socket = new WebSocket(OKX_WS, { handshakeTimeout: 10000 });
    ws = socket;
    lastMessageAt = Date.now();
    socket.on('open', () => {
      if (ws !== socket) return;
      wsOpen = true;
      attempt = 0;
      socket.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'liquidation-orders', instType: 'SWAP' }] }));
      pingTimer = setInterval(() => {
        if (Date.now() - lastMessageAt > 60000) { socket.terminate(); return; } // not even a pong: dead
        if (socket.readyState === WebSocket.OPEN) socket.send('ping'); // OKX drops idle sockets after 30s
      }, 20000);
      log('liquidations stream live (OKX)');
      void seed();
    });
    socket.on('message', (raw) => {
      if (ws !== socket) return;
      lastMessageAt = Date.now();
      const text = String(raw);
      if (text === 'pong') return;
      try {
        const msg = JSON.parse(text) as { arg?: { channel?: string }; data?: unknown };
        if (msg.arg?.channel === 'liquidation-orders' && msg.data) ingest(msg.data, true);
      } catch { /* not JSON: ignore */ }
    });
    const down = (why: string) => {
      if (ws !== socket) return;
      ws = null;
      wsOpen = false;
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      socket.removeAllListeners();
      socket.on('error', () => {});
      try { socket.terminate(); } catch { /* gone */ }
      if (destroyed) return;
      attempt++;
      const delay = backoffMs(attempt);
      if (attempt === 1 || attempt % 5 === 0) log(`liquidations stream down: ${why}, retry in ${Math.round(delay / 1000)}s`);
      if (attempt >= 3) restOk = false; // do not keep claiming "live" on stale REST data
      retryTimer = setTimeout(() => { retryTimer = null; connect(); }, delay);
    };
    socket.on('error', (err) => down(err.message));
    socket.on('close', (code) => down(`socket closed (${code})`));
  }

  connect();
  void seed();

  return {
    get state(): LiquidationState {
      return wsOpen || restOk ? 'live' : 'unavailable';
    },
    sourceName: (symbol) => (OKX_INSTRUMENTS[symbol] ? `OKX ${OKX_INSTRUMENTS[symbol].instId}` : null),
    events: async (symbol, from) => buffers.get(symbol)?.since(from) ?? [],
    subscribe(symbol, handler) {
      let set = handlers.get(symbol);
      if (!set) handlers.set(symbol, (set = new Set()));
      set.add(handler);
      return () => { handlers.get(symbol)?.delete(handler); };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      abort.abort();
      handlers.clear();
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      const socket = ws;
      ws = null;
      wsOpen = false;
      if (socket) {
        socket.removeAllListeners();
        socket.on('error', () => {});
        try { socket.terminate(); } catch { /* gone */ }
      }
    },
  };
}

/** Adapter for mock mode: any client-side LiquidationSource (the mock feed) as a server-side service. */
export function liquidationsFromSource(source: {
  liquidations(symbol: string, from?: number): Promise<{ source: string; events: LiquidationEvent[] }>;
  onLiquidation(symbol: string, handler: (e: LiquidationEvent) => void): () => void;
}): LiquidationService {
  return {
    state: 'mock',
    sourceName: () => 'mock',
    events: async (symbol, from) => (await source.liquidations(symbol, from)).events,
    subscribe: (symbol, handler) => source.onLiquidation(symbol, handler),
    destroy() {},
  };
}

/** Used when liquidations are switched off or the feed has none. */
export const noLiquidations: LiquidationService = {
  state: 'unavailable',
  sourceName: () => null,
  events: async () => [],
  subscribe: () => () => {},
  destroy() {},
};
