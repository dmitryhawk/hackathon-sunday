/**
 * ProxyFeed — browser-side `Feed` that talks to the demo server (server/index.ts):
 *   GET {base}/api/history → { bars }          WS {base}/ws → { type: "tick" | "status" | "error" }
 * It knows nothing about the data vendor or its API key; both live behind the server.
 *
 * One WebSocket is shared by all subscriptions. It is opened on the first subscribe, closed on the last
 * unsubscribe, and re-opened with exponential backoff when it drops. Every timer, socket and listener
 * created here is released in `destroy()`.
 */
import type { Bar } from '../core/types.ts';
import type { Feed, FeedHandlers, FeedState, FeedStatus, HistoryRequest } from './types.ts';

export interface ProxyFeedOptions {
  /** Server origin, e.g. "http://localhost:8080". Default: the page's own origin. */
  baseUrl?: string;
  /** First reconnect delay; doubles on every failure. Default 500. */
  retryBaseMs?: number;
  /** Reconnect delay cap. Default 15000. */
  retryMaxMs?: number;
  /** Override for tests or non-browser runtimes. Defaults to the global ones. */
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
}

/** One liquidation that already happened on the source exchange. `size` is in the base currency (BTC for BTC/USD). */
export interface LiquidationEvent {
  /** Seconds UTC, fractional. */
  time: number;
  price: number;
  size: number;
  /** Which side was liquidated: 'long' = forced sell, 'short' = forced buy. */
  side: 'long' | 'short';
}

/** Optional capability next to `Feed`: liquidation events. Deliberately not part of the Feed contract. */
export interface LiquidationSource {
  /** Past events with time >= from, ascending. `source` names where they come from (show it in the UI). */
  liquidations(symbol: string, from?: number): Promise<{ source: string; events: LiquidationEvent[] }>;
  /** Live events. Returns an unsubscribe function that is safe to call twice. */
  onLiquidation(symbol: string, handler: (e: LiquidationEvent) => void): () => void;
}

type ServerMessage =
  | { type: 'tick'; symbol: string; time: number; price: number }
  | { type: 'liquidation'; symbol: string; time: number; price: number; size: number; side: 'long' | 'short' }
  | { type: 'status'; state: 'live' | 'reconnecting'; detail?: string }
  | { type: 'error'; message: string };

/** Optional capability of the proxy: minute bars the server aggregated itself for the stretch history does not cover yet. */
export interface LiveTailSource {
  /**
   * The `live` bars that came with the most recent history response for this symbol (always 1-minute bars,
   * ascending, the last one still forming). For a 1m request they start right after the last history bar;
   * for other timeframes it is the server's whole tail (up to 30 minutes). Empty when the server has none.
   * Merge them as provisional ('live') data: history replaces them when it catches up.
   */
  liveTail(symbol: string): Bar[];
}

export function createProxyFeed(options: ProxyFeedOptions = {}): Feed & LiquidationSource & LiveTailSource {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const SocketImpl = options.WebSocket ?? globalThis.WebSocket;
  const retryBaseMs = options.retryBaseMs ?? 500;
  const retryMaxMs = options.retryMaxMs ?? 15000;
  const pageOrigin = typeof location !== 'undefined' && location.origin !== 'null' ? location.origin : 'http://localhost:8080';
  const base = (options.baseUrl ?? pageOrigin).replace(/\/+$/, '');
  const wsUrl = base.replace(/^http/i, 'ws') + '/ws';

  const subs = new Map<string, Set<FeedHandlers>>();
  const liqSubs = new Map<string, Set<(e: LiquidationEvent) => void>>();
  /** Symbols the socket must be subscribed to: anything with a tick or a liquidation listener. */
  const wanted = () => new Set([...subs.keys(), ...liqSubs.keys()]);
  const isWanted = (symbol: string) => subs.has(symbol) || liqSubs.has(symbol);
  const pending = new Set<AbortController>();
  let socket: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let destroyed = false;
  let status: FeedStatus = { state: 'closed', since: Date.now() / 1000 };

  function setStatus(state: FeedState, detail?: string): void {
    if (state === status.state && detail === status.detail) return;
    status = { state, since: state === status.state ? status.since : Date.now() / 1000, detail };
    for (const set of [...subs.values()]) for (const h of [...set]) h.onStatus?.(status);
  }

  const tails = new Map<string, Bar[]>();
  const liveTail = (symbol: string): Bar[] => tails.get(symbol.toUpperCase()) ?? [];

  // ---- history ------------------------------------------------------------------------------------
  async function history(req: HistoryRequest): Promise<Bar[]> {
    if (destroyed) throw new Error('feed is destroyed');
    const q = new URLSearchParams({ symbol: req.symbol, timeframe: req.timeframe });
    if (req.limit !== undefined) q.set('limit', String(req.limit));
    if (req.before !== undefined) q.set('before', String(req.before));
    if (req.from !== undefined) q.set('from', String(req.from));
    const abort = new AbortController();
    pending.add(abort);
    try {
      const res = await fetchImpl(`${base}/api/history?${q}`, { signal: abort.signal });
      const body = (await res.json().catch(() => null)) as { bars?: Bar[]; live?: Bar[]; error?: string } | null;
      if (!res.ok || !body || !Array.isArray(body.bars)) throw new Error(body?.error ?? `history request failed (HTTP ${res.status})`);
      if (req.before === undefined) tails.set(req.symbol.toUpperCase(), Array.isArray(body.live) ? body.live : []);
      return body.bars;
    } finally {
      pending.delete(abort);
    }
  }

  // ---- live stream --------------------------------------------------------------------------------
  function send(payload: unknown): void {
    if (socket && socket.readyState === 1) socket.send(JSON.stringify(payload));
  }

  function onMessage(event: MessageEvent): void {
    let msg: ServerMessage;
    try { msg = JSON.parse(String(event.data)); } catch { return; }
    if (msg.type === 'tick') {
      const set = subs.get(msg.symbol);
      if (set) for (const h of [...set]) h.onTick({ time: msg.time, price: msg.price });
    } else if (msg.type === 'liquidation') {
      const set = liqSubs.get(msg.symbol);
      if (set) for (const h of [...set]) h({ time: msg.time, price: msg.price, size: msg.size, side: msg.side });
    } else if (msg.type === 'status') {
      if (msg.state === 'live') attempt = 0;
      setStatus(msg.state === 'live' ? 'live' : 'reconnecting', msg.detail);
    } else if (msg.type === 'error') {
      setStatus(status.state, msg.message);
    }
  }

  function onOpen(): void {
    // (Re)subscribe everything; the server answers with its current upstream status.
    for (const symbol of wanted()) send({ type: 'subscribe', symbol });
  }

  function onClose(event: CloseEvent): void {
    releaseSocket();
    if (destroyed || wanted().size === 0) return;
    attempt++;
    const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** (attempt - 1));
    setStatus('reconnecting', `socket closed (${event.code || 1006}), retry in ${formatDelay(delay)}`);
    retryTimer = setTimeout(() => { retryTimer = null; connect(); }, delay);
  }

  function connect(): void {
    if (destroyed || socket || wanted().size === 0) return;
    if (status.state === 'closed') setStatus('connecting');
    try {
      socket = new SocketImpl(wsUrl);
    } catch (err) {
      socket = null;
      onClose({ code: 1006 } as CloseEvent);
      return;
    }
    socket.addEventListener('open', onOpen);
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
  }

  function releaseSocket(): void {
    const s = socket;
    socket = null;
    if (!s) return;
    s.removeEventListener('open', onOpen);
    s.removeEventListener('message', onMessage);
    s.removeEventListener('close', onClose);
    try { s.close(); } catch { /* already closed */ }
  }

  function stopStream(): void {
    if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
    releaseSocket();
    attempt = 0;
  }

  /** The browser came back online: do not wait for the backoff timer. */
  function onOnline(): void {
    if (retryTimer === null) return;
    clearTimeout(retryTimer);
    retryTimer = null;
    connect();
  }
  const canListen = typeof globalThis.addEventListener === 'function';
  if (canListen) globalThis.addEventListener('online', onOnline);

  /** A symbol got its first listener (ticks or liquidations): make sure the socket streams it. */
  function acquire(symbol: string, wasWanted: boolean): void {
    if (!socket && retryTimer === null) connect();
    else if (!wasWanted) send({ type: 'subscribe', symbol });
  }

  /** A listener went away: drop the symbol from the socket, and the socket itself when nothing is left. */
  function release(symbol: string): void {
    if (isWanted(symbol)) return;
    send({ type: 'unsubscribe', symbol });
    if (wanted().size === 0) {
      stopStream();
      status = { state: 'closed', since: Date.now() / 1000 };
    }
  }

  function subscribe(symbol: string, handlers: FeedHandlers): () => void {
    if (destroyed) return () => {};
    const wasWanted = isWanted(symbol);
    let set = subs.get(symbol);
    if (!set) subs.set(symbol, (set = new Set()));
    set.add(handlers);
    acquire(symbol, wasWanted);
    handlers.onStatus?.(status);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = subs.get(symbol);
      if (!current || !current.delete(handlers) || current.size > 0) return;
      subs.delete(symbol);
      release(symbol);
    };
  }

  // ---- liquidation events (optional capability) ---------------------------------------------------
  async function liquidations(symbol: string, from?: number): Promise<{ source: string; events: LiquidationEvent[] }> {
    if (destroyed) throw new Error('feed is destroyed');
    const q = new URLSearchParams({ symbol });
    if (from !== undefined) q.set('from', String(from));
    const abort = new AbortController();
    pending.add(abort);
    try {
      const res = await fetchImpl(`${base}/api/liquidations?${q}`, { signal: abort.signal });
      const body = (await res.json().catch(() => null)) as { source?: string; events?: LiquidationEvent[]; error?: string } | null;
      if (!res.ok || !body || !Array.isArray(body.events)) throw new Error(body?.error ?? `liquidations request failed (HTTP ${res.status})`);
      return { source: body.source ?? 'unknown', events: body.events };
    } finally {
      pending.delete(abort);
    }
  }

  function onLiquidation(symbol: string, handler: (e: LiquidationEvent) => void): () => void {
    if (destroyed) return () => {};
    const wasWanted = isWanted(symbol);
    let set = liqSubs.get(symbol);
    if (!set) liqSubs.set(symbol, (set = new Set()));
    set.add(handler);
    acquire(symbol, wasWanted);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = liqSubs.get(symbol);
      if (!current || !current.delete(handler) || current.size > 0) return;
      liqSubs.delete(symbol);
      release(symbol);
    };
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    stopStream();
    for (const abort of pending) abort.abort();
    pending.clear();
    if (canListen) globalThis.removeEventListener('online', onOnline);
    // Last call the handlers will ever get; after this the feed is silent.
    setStatus('closed', 'destroyed');
    subs.clear();
    liqSubs.clear();
  }

  return { history, subscribe, destroy, liquidations, onLiquidation, liveTail };
}

function formatDelay(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 100) / 10}s`;
}
