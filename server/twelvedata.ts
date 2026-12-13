/**
 * Twelve Data adapter (server side). Implements `Feed` on top of:
 *   - REST  GET https://api.twelvedata.com/time_series   (history)
 *   - WS    wss://ws.twelvedata.com/v1/quotes/price       (ticks: {timestamp, price}; no OHLC, no volume)
 *
 * The pure part (timeframe mapping, datetime parsing, response normalisation, URL building) is exported
 * separately and covered by tests/feed/twelvedata.test.ts. The API key never leaves this process:
 * it travels in headers, so it does not show up in URLs, logs or error messages.
 */
import WebSocket from 'ws';
import type { Bar, Timeframe, UTCSeconds } from '../src/core/types.ts';
import { TIMEFRAMES } from '../src/core/types.ts';
import type { Feed, FeedHandlers, FeedState, HistoryRequest } from '../src/feed/types.ts';

export const REST_URL = 'https://api.twelvedata.com/time_series';
export const WS_URL = 'wss://ws.twelvedata.com/v1/quotes/price';
export const MAX_OUTPUTSIZE = 5000;

const INTERVALS: Record<Timeframe, string> = {
  '1m': '1min', '5m': '5min', '15m': '15min', '30m': '30min', '1h': '1h', '4h': '4h', '1d': '1day',
};

// ---- pure helpers -------------------------------------------------------------------------------

export function isTimeframe(value: unknown): value is Timeframe {
  return typeof value === 'string' && Object.hasOwn(TIMEFRAMES, value);
}

/** Our timeframe key → Twelve Data `interval`. Throws on anything else. */
export function toInterval(timeframe: Timeframe): string {
  const interval = INTERVALS[timeframe];
  if (!interval) throw new Error(`Unsupported timeframe: ${String(timeframe)}`);
  return interval;
}

/**
 * "2026-12-13 08:46:00" or "2026-12-13" → UTC seconds. We always request `timezone=UTC`, and the strings
 * carry no zone, so they must NOT go through `new Date(string)` (that would apply the machine's local zone).
 * Returns NaN for anything malformed.
 */
export function parseDatetimeUTC(datetime: unknown): number {
  if (typeof datetime !== 'string') return NaN;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(datetime.trim());
  if (!m) return NaN;
  const [y, mo, d, h, mi, s] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] ?? 0));
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return NaN;
  return Date.UTC(y, mo - 1, d, h, mi, s) / 1000;
}

/** UTC seconds → "2026-12-13T08:46:00", the format `start_date` / `end_date` accept. */
export function formatDatetimeUTC(time: UTCSeconds): string {
  return new Date(time * 1000).toISOString().slice(0, 19);
}

/**
 * Turn `values` of a time_series response into clean bars:
 * strings → numbers, default order desc → asc, duplicates collapsed (the later row wins), broken rows dropped,
 * times snapped to the timeframe grid, optional `before` / `from` / `limit` applied.
 */
export function normalizeBars(
  values: unknown,
  timeframe: Timeframe,
  filter: { before?: UTCSeconds; from?: UTCSeconds; limit?: number } = {},
): Bar[] {
  if (!Array.isArray(values)) return [];
  const step = TIMEFRAMES[timeframe];
  const byTime = new Map<number, Bar>();
  for (const row of values) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const raw = parseDatetimeUTC(r.datetime);
    if (!Number.isFinite(raw)) continue;
    const time = Math.floor(raw / step) * step;
    const open = toNumber(r.open), high = toNumber(r.high), low = toNumber(r.low), close = toNumber(r.close);
    if (![open, high, low, close].every(Number.isFinite)) continue;
    if (filter.before !== undefined && time >= filter.before) continue;
    if (filter.from !== undefined && time < filter.from) continue;
    const bar: Bar = {
      time, open, close,
      high: Math.max(high, open, close), // defend against a vendor row where high < open
      low: Math.min(low, open, close),
    };
    const volume = toNumber(r.volume);
    if (Number.isFinite(volume)) bar.volume = volume;
    byTime.set(time, bar);
  }
  const bars = [...byTime.values()].sort((a, b) => a.time - b.time);
  const limit = filter.limit;
  return limit !== undefined && bars.length > limit ? bars.slice(bars.length - limit) : bars;
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return NaN;
}

/** Query string for a history request (no API key in it). Twelve Data returns the LAST `outputsize` bars of the range. */
export function buildHistoryQuery(req: HistoryRequest): URLSearchParams {
  const step = TIMEFRAMES[req.timeframe];
  const limit = clampLimit(req.limit);
  const q = new URLSearchParams({
    symbol: req.symbol,
    interval: toInterval(req.timeframe),
    outputsize: String(limit),
    order: 'asc',
    timezone: 'UTC',
  });
  // end_date is inclusive, `before` is exclusive → step back one bar.
  if (req.before !== undefined) q.set('end_date', formatDatetimeUTC(Math.ceil(req.before / step) * step - step));
  if (req.from !== undefined) q.set('start_date', formatDatetimeUTC(Math.floor(req.from / step) * step));
  return q;
}

export function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 500;
  return Math.max(1, Math.min(MAX_OUTPUTSIZE, Math.floor(limit)));
}

export type VendorResult = { ok: true; bars: Bar[] } | { ok: false; code: number; message: string };

/** Interpret a parsed time_series body. "No data on these dates" is a 400 from the vendor but simply [] for us. */
export function interpretHistoryResponse(body: unknown, req: HistoryRequest): VendorResult {
  if (!body || typeof body !== 'object') return { ok: false, code: 502, message: 'Malformed vendor response' };
  const b = body as Record<string, unknown>;
  if (b.status === 'error' || (typeof b.code === 'number' && b.code >= 400)) {
    const code = typeof b.code === 'number' ? b.code : 502;
    const message = typeof b.message === 'string' ? b.message : 'Vendor error';
    if (code === 400 && /no data is available/i.test(message)) return { ok: true, bars: [] };
    return { ok: false, code, message: message.replace(/\*\*/g, '') };
  }
  if (!Array.isArray(b.values)) return { ok: false, code: 502, message: 'Vendor response has no values' };
  return { ok: true, bars: normalizeBars(b.values, req.timeframe, { before: req.before, from: req.from, limit: clampLimit(req.limit) }) };
}

/** A price event from the WebSocket → tick, or null when it is not a usable price event. */
export function parsePriceEvent(msg: unknown): { symbol: string; time: UTCSeconds; price: number } | null {
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as Record<string, unknown>;
  if (m.event !== 'price' || typeof m.symbol !== 'string') return null;
  const price = toNumber(m.price);
  let time = toNumber(m.timestamp);
  if (!Number.isFinite(price) || !Number.isFinite(time) || price <= 0) return null;
  if (time > 1e11) time /= 1000; // defensive: milliseconds instead of the documented seconds
  return { symbol: m.symbol, time, price };
}

/**
 * The vendor's official bar opens at the previous bar's close, not at the first trade of the new minute
 * (measured against REST `1min`: bucketing ticks by their stamp reproduces close/high/low to the cent, but the
 * open was off by $3.5 on average on BTC/USD; carrying the previous close over brings it to $0.00–0.01).
 * So when a symbol's minute stamp moves to the NEXT minute, the relay first emits the last price of the old
 * minute stamped with the new one. Only for adjacent minutes of an uninterrupted stream: after a gap there is
 * no meaningful "previous close", and the candle simply starts at its first real tick.
 */
export function carriedOpen(
  last: { time: UTCSeconds; price: number } | undefined,
  tick: { time: UTCSeconds; price: number },
): { time: UTCSeconds; price: number } | null {
  if (!last) return null;
  const from = Math.floor(last.time / 60) * 60;
  const to = Math.floor(tick.time / 60) * 60;
  return to - from === 60 ? { time: to, price: last.price } : null;
}

/** Exponential backoff with a cap: 1s, 2s, 4s … 30s. `attempt` starts at 1. */
export function backoffMs(attempt: number, baseMs = 1000, maxMs = 30000): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
}

// ---- Feed implementation --------------------------------------------------------------------------

export interface TwelveDataOptions {
  apiKey: string;
  /** History responses are cached this long to save API credits. Default 3000. */
  cacheMs?: number;
  log?: (line: string) => void;
}

export function createTwelveDataFeed(options: TwelveDataOptions): Feed {
  const { apiKey } = options;
  const cacheMs = options.cacheMs ?? 3000;
  const log = options.log ?? (() => {});
  const redact = (text: string) => text.split(apiKey).join('***');

  // -- history with a short cache and in-flight de-duplication --
  const cache = new Map<string, { at: number; promise: Promise<Bar[]> }>();

  function history(req: HistoryRequest): Promise<Bar[]> {
    const query = buildHistoryQuery(req).toString();
    const key = `${query}|${req.before ?? ''}|${req.from ?? ''}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < cacheMs) return hit.promise;
    const promise = fetchHistory(query, req);
    cache.set(key, { at: Date.now(), promise });
    promise.catch(() => cache.delete(key)); // never cache a failure
    if (cache.size > 200) {
      const cutoff = Date.now() - cacheMs;
      for (const [k, v] of cache) if (v.at < cutoff) cache.delete(k);
    }
    return promise;
  }

  async function fetchHistory(query: string, req: HistoryRequest): Promise<Bar[]> {
    let body: unknown;
    try {
      const res = await fetch(`${REST_URL}?${query}`, {
        headers: { Authorization: `apikey ${apiKey}` },
        signal: AbortSignal.timeout(15000),
      });
      body = await res.json();
    } catch (err) {
      throw new Error(`Twelve Data request failed: ${redact(err instanceof Error ? err.message : String(err))}`);
    }
    const result = interpretHistoryResponse(body, req);
    if (!result.ok) throw new Error(`Twelve Data ${result.code}: ${redact(result.message)}`);
    return result.bars;
  }

  // -- one upstream WebSocket shared by every subscription --
  const subs = new Map<string, Set<FeedHandlers>>();
  let ws: WebSocket | null = null;
  /** Last tick per symbol in the current connection — see carriedOpen. Cleared on every disconnect. */
  const lastTick = new Map<string, { time: UTCSeconds; price: number }>();
  let state: FeedState = 'closed';
  let since = Date.now() / 1000;
  let detail: string | undefined;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let lastMessageAt = 0;
  let destroyed = false;

  function setState(next: FeedState, why?: string): void {
    if (next === state && why === detail) return;
    const changed = next !== state;
    state = next;
    detail = why;
    if (changed) since = Date.now() / 1000;
    log(`upstream ${next}${why ? `: ${why}` : ''}`);
    for (const set of subs.values()) for (const h of [...set]) h.onStatus?.({ state, since, detail });
  }

  function send(payload: unknown): void {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  }

  function connect(): void {
    if (destroyed || ws || subs.size === 0) return;
    if (state === 'closed') setState('connecting');
    const socket = new WebSocket(WS_URL, { headers: { 'X-TD-APIKEY': apiKey }, handshakeTimeout: 10000 });
    ws = socket;
    lastMessageAt = Date.now();

    socket.on('open', () => {
      if (ws !== socket) return;
      send({ action: 'subscribe', params: { symbols: [...subs.keys()].join(',') } });
      heartbeatTimer = setInterval(() => {
        // Twelve Data asks for a heartbeat every ~10s. If the socket has been silent for 35s, treat it as dead.
        if (Date.now() - lastMessageAt > 35000) { socket.terminate(); return; }
        send({ action: 'heartbeat' });
      }, 10000);
    });

    socket.on('message', (data) => {
      if (ws !== socket) return;
      lastMessageAt = Date.now();
      let msg: unknown;
      try { msg = JSON.parse(String(data)); } catch { return; }
      const tick = parsePriceEvent(msg);
      if (tick) {
        if (state !== 'live') { attempt = 0; setState('live'); }
        const set = subs.get(tick.symbol);
        const open = carriedOpen(lastTick.get(tick.symbol), tick);
        lastTick.set(tick.symbol, { time: tick.time, price: tick.price });
        if (set) {
          for (const h of [...set]) {
            if (open) h.onTick(open);
            h.onTick({ time: tick.time, price: tick.price });
          }
        }
        return;
      }
      const m = msg as Record<string, unknown>;
      if (m && m.event === 'subscribe-status') {
        const fails = Array.isArray(m.fails) ? m.fails.map((f) => (f as { symbol?: string })?.symbol).filter(Boolean) : [];
        attempt = 0;
        setState('live', fails.length ? `not available on this plan: ${fails.join(', ')}` : undefined);
      }
    });

    socket.on('unexpected-response', (_req, res) => {
      // A bad key is answered with HTTP 200 + JSON instead of a protocol upgrade.
      onDown(socket, `handshake rejected (HTTP ${res.statusCode}) — check TWELVEDATA_API_KEY and the plan's WebSocket access`);
      res.resume();
    });
    socket.on('error', (err) => onDown(socket, redact(err.message)));
    socket.on('close', (code) => onDown(socket, `socket closed (${code})`));
  }

  function onDown(socket: WebSocket, why: string): void {
    if (ws !== socket) return;
    ws = null;
    lastTick.clear(); // after a gap there is no "previous close" to carry over
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    socket.removeAllListeners();
    socket.on('error', () => {}); // a late error on a dead socket must not crash the process
    try { socket.terminate(); } catch { /* already gone */ }
    if (destroyed || subs.size === 0) return;
    attempt++;
    const delay = backoffMs(attempt);
    setState('reconnecting', `${why}, retry in ${Math.round(delay / 1000)}s`);
    retryTimer = setTimeout(() => { retryTimer = null; connect(); }, delay);
  }

  function disconnect(): void {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    const socket = ws;
    ws = null;
    if (socket) {
      socket.removeAllListeners();
      socket.on('error', () => {});
      try { socket.close(); } catch { /* ignore */ }
    }
    attempt = 0;
  }

  function subscribe(symbol: string, handlers: FeedHandlers): () => void {
    if (destroyed) return () => {};
    let set = subs.get(symbol);
    const isNewSymbol = !set;
    if (!set) subs.set(symbol, (set = new Set()));
    set.add(handlers);
    if (!ws && !retryTimer) connect();
    else if (isNewSymbol) send({ action: 'subscribe', params: { symbols: symbol } });
    handlers.onStatus?.({ state, since, detail });
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = subs.get(symbol);
      if (!current) return;
      current.delete(handlers);
      if (current.size > 0) return;
      subs.delete(symbol);
      send({ action: 'unsubscribe', params: { symbols: symbol } });
      if (subs.size === 0) { disconnect(); state = 'closed'; detail = undefined; since = Date.now() / 1000; }
    };
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    subs.clear();
    cache.clear();
    disconnect();
    state = 'closed';
  }

  return { history, subscribe, destroy };
}
