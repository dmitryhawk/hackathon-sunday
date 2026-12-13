/**
 * Pulse Chart demo server — one port, no framework.
 *
 *   GET /api/health                       → { mode: "live" | "mock", ... }
 *   GET /api/history?symbol&timeframe&…   → { bars: Bar[] }
 *   GET /api/liquidations?symbol[&from]   → { source, events } — liquidation events (OKX perps; see liquidations.ts)
 *   WS  /ws                               → tick relay: ONE upstream connection for all browser clients
 *   everything else                       → static files: demo/ at /, examples/ at /examples/, library builds at /dist/
 *
 * Why a proxy at all: (1) the Twelve Data key stays in this process (env TWELVEDATA_API_KEY) and never
 * reaches the browser; (2) a key allows only 3 WebSocket connections, so three open tabs would kick each
 * other out — the relay multiplexes any number of tabs over a single upstream socket.
 * Without a key the server runs the same endpoints on a deterministic mock, so the project starts anywhere.
 *
 * Run: node server/index.ts        (Node 24 strips the types natively, no build step)
 */
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzip } from 'node:zlib';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import type { Feed, FeedStatus } from '../src/feed/types.ts';
import { createMockFeed } from '../src/feed/mock.ts';
import { clampLimit, createTwelveDataFeed, isTimeframe } from './twelvedata.ts';
import { createOkxLiquidations, liquidationsFromSource, noLiquidations } from './liquidations.ts';
import type { LiquidationService } from './liquidations.ts';
import { LiveTail } from './live-tail.ts';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SYMBOL_RE = /^[A-Za-z0-9][A-Za-z0-9./:_-]{0,31}$/;
const MAX_SYMBOLS_PER_CLIENT = 8;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};

export interface ServerOptions {
  port?: number;
  /** Twelve Data key. Empty/undefined → mock mode. */
  apiKey?: string;
  staticDir?: string;
  /** Upper bound of distinct symbols streamed upstream (each costs one WebSocket credit). Default 16. */
  maxSymbols?: number;
  /** Inject a feed (tests). Overrides apiKey. */
  feed?: Feed;
  /**
   * Symbols the server watches all the time to keep a live tail of minute bars (see live-tail.ts).
   * Default: the demo's four pairs; none when a feed is injected (tests decide for themselves).
   */
  liveTail?: string[];
  /** Inject a liquidation service, or `false` to switch liquidations off. Default: OKX in live mode, synthetic in mock mode. */
  liquidations?: LiquidationService | false;
  log?: (line: string) => void;
}

export interface RunningServer {
  port: number;
  mode: 'live' | 'mock';
  close(): Promise<void>;
}

type ClientState = { symbols: Set<string>; alive: boolean; statusSent?: string };

export async function startServer(options: ServerOptions = {}): Promise<RunningServer> {
  const log = options.log ?? ((line: string) => console.log(`[server] ${line}`));
  const staticDir = resolve(options.staticDir ?? join(ROOT, 'demo'));
  const maxSymbols = options.maxSymbols ?? 16;
  const apiKey = options.apiKey?.trim() ?? '';
  const mode: 'live' | 'mock' = options.feed ? 'mock' : apiKey ? 'live' : 'mock';
  const feed: Feed = options.feed ?? (apiKey ? createTwelveDataFeed({ apiKey, log }) : createMockFeed({ seed: 12 }));
  const liquidations: LiquidationService =
    options.liquidations === false ? noLiquidations
    : options.liquidations ? options.liquidations
    : mode === 'live' ? createOkxLiquidations({ log })
    : 'onLiquidation' in feed ? liquidationsFromSource(feed as ReturnType<typeof createMockFeed>)
    : noLiquidations;

  // ---- live tail: minute bars the server aggregates itself, for the stretch REST has not published yet ----
  const tail = new LiveTail(30);
  const tailSymbols = (options.liveTail ?? (options.feed ? [] : ['BTC/USD', 'ETH/USD', 'SOL/USD', 'XRP/USD'])).map((s) => s.toUpperCase());
  const stopTail = tailSymbols.map((symbol) => feed.subscribe(symbol, { onTick: (tick) => tail.push(symbol, tick) }));

  // ---- tick relay ---------------------------------------------------------------------------------
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2048 });
  const clients = new Map<WebSocket, ClientState>();
  const streams = new Map<string, { clients: Set<WebSocket>; stop: () => void; stopLiquidations: () => void }>();
  let lastStatus: { state: 'live' | 'reconnecting'; detail?: string } = { state: 'reconnecting', detail: 'connecting' };

  const sendTo = (client: WebSocket, payload: unknown) => {
    // Drop frames for a client that cannot keep up instead of buffering without bound.
    if (client.readyState === client.OPEN && client.bufferedAmount < 1_000_000) client.send(JSON.stringify(payload));
  };

  function onUpstreamStatus(status: FeedStatus): void {
    const next = { state: status.state === 'live' ? ('live' as const) : ('reconnecting' as const), detail: status.detail ?? (status.state === 'live' ? undefined : status.state) };
    if (next.state === lastStatus.state && next.detail === lastStatus.detail) return;
    lastStatus = next;
    for (const [client, state] of clients) if (state.symbols.size > 0) sendStatus(client);
  }

  /** Tell a client the upstream state, once per change. */
  function sendStatus(client: WebSocket): void {
    const state = clients.get(client);
    const frame = JSON.stringify({ type: 'status', ...lastStatus });
    if (!state || state.statusSent === frame) return;
    state.statusSent = frame;
    if (client.readyState === client.OPEN) client.send(frame);
  }

  function join_(client: WebSocket, symbol: string): void {
    const state = clients.get(client);
    if (!state || state.symbols.has(symbol)) return;
    if (state.symbols.size >= MAX_SYMBOLS_PER_CLIENT) return sendTo(client, { type: 'error', message: `at most ${MAX_SYMBOLS_PER_CLIENT} symbols per connection` });
    let stream = streams.get(symbol);
    if (!stream) {
      if (streams.size >= maxSymbols) return sendTo(client, { type: 'error', message: 'server symbol limit reached' });
      const members = new Set<WebSocket>();
      stream = { clients: members, stop: () => {}, stopLiquidations: () => {} };
      streams.set(symbol, stream);
      stream.stop = feed.subscribe(symbol, {
        onTick: (tick) => {
          const frame = JSON.stringify({ type: 'tick', symbol, time: tick.time, price: tick.price });
          for (const c of members) if (c.readyState === c.OPEN && c.bufferedAmount < 1_000_000) c.send(frame);
        },
        onStatus: onUpstreamStatus,
      });
      stream.stopLiquidations = liquidations.subscribe(symbol, (event) => {
        const frame = JSON.stringify({ type: 'liquidation', symbol, ...event });
        for (const c of members) if (c.readyState === c.OPEN && c.bufferedAmount < 1_000_000) c.send(frame);
      });
    }
    stream.clients.add(client);
    state.symbols.add(symbol);
    sendStatus(client);
  }

  function leave(client: WebSocket, symbol: string): void {
    const state = clients.get(client);
    if (!state || !state.symbols.delete(symbol)) return;
    const stream = streams.get(symbol);
    if (!stream) return;
    stream.clients.delete(client);
    if (stream.clients.size === 0) { streams.delete(symbol); stream.stop(); stream.stopLiquidations(); }
  }

  wss.on('connection', (client) => {
    clients.set(client, { symbols: new Set(), alive: true });
    client.on('pong', () => { const s = clients.get(client); if (s) s.alive = true; });
    client.on('message', (data) => {
      let msg: { type?: unknown; symbol?: unknown };
      try { msg = JSON.parse(String(data)); } catch { return sendTo(client, { type: 'error', message: 'invalid JSON' }); }
      if (typeof msg?.symbol !== 'string' || !SYMBOL_RE.test(msg.symbol)) return sendTo(client, { type: 'error', message: 'invalid symbol' });
      const symbol = msg.symbol.toUpperCase();
      if (msg.type === 'subscribe') join_(client, symbol);
      else if (msg.type === 'unsubscribe') leave(client, symbol);
      else sendTo(client, { type: 'error', message: 'unknown message type' });
    });
    const drop = () => {
      const state = clients.get(client);
      if (!state) return;
      for (const symbol of [...state.symbols]) leave(client, symbol);
      clients.delete(client);
    };
    client.on('close', drop);
    client.on('error', drop);
  });

  // Detect half-open browser connections so their upstream subscriptions are released.
  const pingTimer = setInterval(() => {
    for (const [client, state] of clients) {
      if (!state.alive) { client.terminate(); continue; }
      state.alive = false;
      client.ping();
    }
  }, 30000);

  // ---- HTTP ---------------------------------------------------------------------------------------
  /**
   * Send a body, gzip-compressed when the client accepts it and the content is text. Price history is highly
   * repetitive JSON (2000 bars ≈ 170 kB → ≈ 40 kB), and on a phone over a tunnel the transfer is what the user waits for.
   * `Vary: Accept-Encoding` is always set on compressible responses so a cache never serves gzip to a client without it.
   */
  const acceptsGzip = new WeakSet<ServerResponse>();
  function deliver(res: ServerResponse, code: number, headers: Record<string, string | number>, body: Buffer, head = false): void {
    const type = String(headers['Content-Type'] ?? '');
    const compressible = /^(application\/json|text\/|image\/svg)/.test(type);
    if (compressible) headers.Vary = 'Accept-Encoding';
    if (!compressible || !acceptsGzip.has(res) || body.length < 1024) {
      res.writeHead(code, { ...headers, 'Content-Length': body.length });
      res.end(head ? undefined : body);
      return;
    }
    gzip(body, { level: 6 }, (err, packed) => {
      if (err) { // never fail a request because of compression: send it as it is
        res.writeHead(code, { ...headers, 'Content-Length': body.length });
        res.end(head ? undefined : body);
        return;
      }
      res.writeHead(code, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': packed.length });
      res.end(head ? undefined : packed);
    });
  }

  function json(res: ServerResponse, code: number, body: unknown): void {
    deliver(res, code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }, Buffer.from(JSON.stringify(body)));
  }

  async function handleHistory(url: URL, res: ServerResponse): Promise<void> {
    const symbol = (url.searchParams.get('symbol') ?? '').toUpperCase();
    const timeframe = url.searchParams.get('timeframe') ?? '1m';
    if (!SYMBOL_RE.test(symbol)) return json(res, 400, { error: 'invalid symbol' });
    if (!isTimeframe(timeframe)) return json(res, 400, { error: 'invalid timeframe (1m, 5m, 15m, 30m, 1h, 4h, 1d)' });
    const num = (name: string): number | undefined | null => {
      const raw = url.searchParams.get(name);
      if (raw === null || raw === '') return undefined;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    const limit = num('limit'), before = num('before'), from = num('from');
    if (limit === null || before === null || from === null) return json(res, 400, { error: 'limit, before and from must be non-negative numbers' });
    try {
      const bars = await feed.history({ symbol, timeframe, limit: clampLimit(limit), before, from });
      // `live`: minute bars from the server's own aggregation. For 1m only what REST has not published yet
      // (strictly after its last bar), so the two never overlap; for other timeframes the whole tail — the
      // client folds it into its bars as provisional data. Absent for symbols the server does not watch.
      let live = timeframe === '1m' ? tail.bars(symbol, bars.length ? bars[bars.length - 1].time : -Infinity) : tail.bars(symbol);
      if (before !== undefined) live = live.filter((b) => b.time < before);
      json(res, 200, live.length ? { bars, live } : { bars });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`history ${symbol} ${timeframe} failed: ${message}`);
      json(res, 502, { error: message });
    }
  }

  async function handleLiquidations(url: URL, res: ServerResponse): Promise<void> {
    const symbol = (url.searchParams.get('symbol') ?? '').toUpperCase();
    if (!SYMBOL_RE.test(symbol)) return json(res, 400, { error: 'invalid symbol' });
    const raw = url.searchParams.get('from');
    const from = raw === null || raw === '' ? undefined : Number(raw);
    if (from !== undefined && !(Number.isFinite(from) && from >= 0)) return json(res, 400, { error: 'from must be a non-negative number' });
    try {
      json(res, 200, { source: liquidations.sourceName(symbol) ?? 'none', events: await liquidations.events(symbol, from) });
    } catch (err) {
      log(`liquidations ${symbol} failed: ${err instanceof Error ? err.message : String(err)}`);
      json(res, 200, { source: liquidations.sourceName(symbol) ?? 'none', events: [] }); // optional data must never break the page
    }
  }

  /**
   * Static files. `/` is demo/, `/examples/` is examples/, and `/dist/…` falls back from demo/dist (page bundles)
   * to dist/ (the library builds the examples load with a plain <script> tag).
   */
  function staticCandidates(rel: string): { root: string; file: string }[] {
    const under = (root: string, path: string) => ({ root, file: normalize(join(root, path)) });
    if (rel === '/examples' || rel.startsWith('/examples/')) return [under(join(ROOT, 'examples'), rel.slice('/examples'.length))];
    const candidates = [under(staticDir, rel)];
    if (rel.startsWith('/dist/')) candidates.push(under(join(ROOT, 'dist'), rel.slice('/dist'.length)));
    return candidates;
  }

  async function handleStatic(pathname: string, res: ServerResponse, head: boolean): Promise<void> {
    let rel: string;
    try { rel = decodeURIComponent(pathname); } catch { res.writeHead(400).end(); return; }
    if (rel.includes('\0')) { res.writeHead(400).end(); return; }
    for (const { root, file: candidate } of staticCandidates(rel)) {
      if (candidate !== root && !candidate.startsWith(root + sep)) { res.writeHead(403).end(); return; }
      try {
        let file = candidate;
        if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
        const body = await readFile(file);
        deliver(res, 200, { 'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' }, body, head);
        return;
      } catch { /* try the next root */ }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (/\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''))) acceptsGzip.add(res);
    if (req.method !== 'GET' && req.method !== 'HEAD') { json(res, 405, { error: 'method not allowed' }); return; }
    if (url.pathname === '/api/health') {
      json(res, 200, { mode, upstream: streams.size ? lastStatus.state : 'idle', detail: lastStatus.detail, liquidations: liquidations.state, clients: clients.size, symbols: [...streams.keys()] });
    } else if (url.pathname === '/api/history') {
      void handleHistory(url, res);
    } else if (url.pathname === '/api/liquidations') {
      void handleLiquidations(url, res);
    } else if (url.pathname.startsWith('/api/')) {
      json(res, 404, { error: 'not found' });
    } else {
      void handleStatic(url.pathname, res, req.method === 'HEAD');
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    if (pathname !== '/ws') { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (client) => wss.emit('connection', client, req));
  });

  const port = await new Promise<number>((done, fail) => {
    server.once('error', fail);
    server.listen(options.port ?? 8080, () => {
      const address = server.address();
      done(typeof address === 'object' && address ? address.port : (options.port ?? 8080));
    });
  });
  log(`http://localhost:${port} — mode: ${mode}${mode === 'mock' ? ' (no TWELVEDATA_API_KEY: synthetic data)' : ' (Twelve Data)'}`);
  if (!existsSync(join(staticDir, 'dist'))) log('demo/dist is missing — run "npm run build" to serve the demo page');

  return {
    port,
    mode,
    close: () =>
      new Promise<void>((done) => {
        clearInterval(pingTimer);
        for (const stream of streams.values()) { stream.stop(); stream.stopLiquidations(); }
        liquidations.destroy();
        streams.clear();
        for (const client of clients.keys()) client.terminate();
        clients.clear();
        for (const stop of stopTail) stop();
        feed.destroy();
        wss.close();
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

// ---- entry point ------------------------------------------------------------------------------------
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const envFile = join(ROOT, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const running = await startServer({ port: Number(process.env.PORT) || 8080, apiKey: process.env.TWELVEDATA_API_KEY });
  const shutdown = () => { void running.close().then(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
