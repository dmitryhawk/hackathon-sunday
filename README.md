# Pulse Chart

A real-time price charting library (candles, line or area) written from scratch for the Twelve Data hackathon.
No charting library, no framework: a DOM-free core, a Canvas renderer, a thin browser host.

## Live demo

**<https://twelve-data-hackathon.devgate.run>** — live BTC/USD, ETH/USD, BNB/USD and XRP/USD from Twelve Data. The test harness with fault injection is at [`/harness.html`](https://twelve-data-hackathon.devgate.run/harness.html).

<img src="docs/demo-qr.png" alt="QR code: https://twelve-data-hackathon.devgate.run" width="180">

Scan to open it on a phone: one-finger pan, pinch zoom, tap to pin the crosshair.

The demo is served from a laptop through a tunnel, so it is only up while that machine is. If it does not answer, `docker compose up --build` (below) gives the same page on `http://localhost:8080` in under a minute — with synthetic data if no API key is set.

![Chart rendered in Node without a browser](docs/snapshot.svg)

*This image was produced by `npm run snapshot`: the DOM-free core builds a scene and a second, string-only renderer ([`src/render/svg-renderer.ts`](src/render/svg-renderer.ts)) turns it into SVG — no browser, no canvas. Data is synthetic.*

- **Zero runtime dependencies** in `src/`. The library is one file: 71.1 kB minified, 24.5 kB gzipped (`dist/pulse-chart.min.js`).
- **Core without a browser.** `src/core` is type-checked without the DOM lib (`tsconfig.core.json`): using `document` there is a compile error.
- **Live data done carefully.** History + ticks, duplicates, out-of-order and late ticks, holes, reconnects — each has one written rule and a test.
- Why things are the way they are: [DECISIONS.md](DECISIONS.md). How it compares with six charting libraries and with TradingView, checked against primary sources with a protocol fixed in advance — including the claims of ours it refuted: [docs/research.md](docs/research.md). What the data vendor really sends: [docs/twelvedata-api.md](docs/twelvedata-api.md).

## Layers

```
 Feed (your data)            ── bars, ticks ──▶  chart.setData / pushTick / mergeData
                                                         │
 src/core   ChartModel ─ BarStore ─ scales ─ replay ─ profile      no DOM, no timers, no network
                │  builds
                ▼
            Scene = [ rects | lines | text | polygon | clip | unclip ]       plain data, CSS pixels
                │  executed by
                ▼
 src/render CanvasRenderer (131 lines)                             the only file a port must rewrite
                ▲
 src/host   createChart(): pointer / wheel / keyboard / resize, on-demand frames, destroy()
```

| Path | What | DOM? |
|---|---|---|
| `src/core/` | bar store and update rules, time/price scales, viewport, replay, profile, export, scene building | no |
| `src/render/` | executes scene commands on Canvas2D | yes |
| `src/host/` | input, resize, frame scheduling, `destroy()` | yes |
| `src/feed/` | data adapters: server proxy, deterministic mock, chaos wrapper — the chart does not depend on them | — |
| `server/` | small Node server: keeps the API key off the client, relays ticks, serves the demo | — |
| `demo/`, `examples/` | demo page, chaos harness, no-build examples | — |

## Quick start

```bash
# Option 1 — Docker (nothing else needed)
cp .env.example .env          # optional: put TWELVEDATA_API_KEY=... in it for live data
docker compose up --build     # → http://localhost:8080

# Option 2 — Node 24+
npm ci
npm run build
npm start                     # → http://localhost:8080
```

**No key? It still runs.** Without `TWELVEDATA_API_KEY` the server starts in mock mode: the same endpoints, deterministic synthetic data. `GET /api/health` tells which mode is active (`"mode": "live" | "mock"`).

| URL | What |
|---|---|
| `/` | demo: live BTC/USD, ETH/USD, BNB/USD and XRP/USD, timeframes, series types, indicators and RSI / MACD panes, drawing tools, markers, replay, comparison, measurements, profile, liquidation events, export |
| `/harness.html` | chaos harness: break the stream with sliders, disconnect / reconnect, create / destroy ×50 |
| `/examples/vanilla.html` | one `<script>` tag, no build step, no data server |
| `/examples/embedded.html` | a long scrolling page: three charts with `pageScroll: true` in different containers plus one inside an `<iframe>` |

```bash
npm run typecheck   # core without DOM, then library + demo, then server + tests
npm test            # node --test, no browser needed
npm run dev         # demo with rebuild on change, http://localhost:5173 (add ?api=http://localhost:8080)
npm run snapshot    # docs/snapshot.svg, rendered headlessly
npm run bench       # core micro-benchmarks (store with 1M bars, scene building)
npm run soak        # 8 h of a live 1m session with chaos, in seconds: memory, frame time, leaks
```

## Feature tour

One line per feature: what it is and which pain it removes. The reasoning, limits and rejected alternatives are in [DECISIONS.md](DECISIONS.md).

| Feature | What it does | The pain it removes |
|---|---|---|
| **Replay with no look-ahead** (`chart.replay`) | Re-plays history step by step; on higher timeframes the candle in progress forms step by step from finer real bars. The detail is loaded in the background and sized per timeframe (1m bars under 5m and 15m, 5m under 30m and 1h, 15m under 4h, 1h under 1d), so replay starts instantly. | Practising a read of the market is worthless if the future is on screen. None of the six charting libraries we read documents a replay; in the hosted TradingView product intraday replay depends on the plan (`docs/research.md`). |
| **Comparison with an explicit anchor** (`setCompare`) | Other instruments as lines rebased onto the main price scale at one bar the user picks and can drag. | Lightweight Charts, Highcharts Stock and amCharts all take the first (visible) value as the 0% point; none documents a base the user can choose. Here pan and zoom never change the numbers. |
| **Pinned measurements** (`setMeasureMode`, Shift+drag) | Δ price, Δ %, bars and time between two points, anchored to time and price, so they stay exactly where they were released through pan, zoom, resize and timeframe switches; several coexist. | Comparing two moves side by side needs measurements that stay. Highcharts Stock and amCharts have this; Lightweight Charts only as a plugin example. |
| **Time-at-price profile** (`setProfile`) | Where price spent the most time in the visible range: point of control and 70% value area. | In TradingView profile indicators start at a paid plan; in Lightweight Charts it is a plugin example. Named honestly: time at price, not volume — the feed has no volume. |
| **Heat layer** (`setHeat` / `addHeat`) | Any `(time, price, value, side)` points binned on the candles' own scales. The demo feeds it real liquidation events and names the source. | "Bring your own data" without an indicator scripting language. |
| **Export and `describe()`** | Bars with derived columns as CSV/JSON for the visible range or everything; a compact JSON summary for an AI assistant or a log. | "Let me choose what to dump and analyse it in Excel / with AI" — in TradingView chart data export starts at the Plus plan. |
| **Honest data states** | Missing intervals are marked with a count — muted "pending" for the few bars the vendor's history has not published yet, warning-coloured "missing" for real holes; bars built from ticks are flagged "live candle" until history confirms them; the demo shows feed state, the reason and the age of the last tick. | A chart that silently closes holes or hides a stale feed leads to wrong conclusions. |
| **Series types and markers** (`setSeriesType`, `setMarkers`) | The main series as candles, a line or an area; bars carry markers — arrows, circles, squares, above / below / at a price, with a label and a hover text. | Added because of the research, not before it: the brief says "setting series", and in the sample of most-upvoted issues the closest peer's users ask for series markers more than for anything except panes (`docs/research.md` §5.3). |
| **Indicators over the price** (`setIndicators`) | SMA, EMA and Bollinger Bands, computed by pure one-pass functions in the core and only when the displayed data changes. In replay they are computed from the revealed bars only — an average never sees the future. | The first thing a trader adds to a bare chart. |
| **Indicator panes** (`setIndicators` with `rsi` / `macd`) | Up to three panes under the price plot, each with its own value scale. Time axis, viewport and crosshair are shared, so a bar and its oscillator value are always on one vertical; panes pan and zoom like the plot. | Multiple panes were the single most-upvoted request in our sample of the closest peer's issues (`docs/research.md` §5.3). *Limits:* pane heights are fixed (the divider cannot be dragged); no drawings inside panes; oscillators only — no volume pane, because the feed has no volume. |
| **Drawing tools** (`setDrawTool`) | A horizontal level (one click; draggable; shows how far the last price is from it), a trend segment and a zone rectangle, anchored to time and price. | "How far are we from that level now?" — answered by a number that moves while the level stays. *Limit:* trend lines and zones cannot be edited after drawing: delete and redraw. |
| **Manual price scale** | Drag the price axis (mouse, pen or finger) or wheel over it; AUTO badge to go back. Auto-fit is the default. | Auto-scale that cannot be overridden hides context; a manual scale that cannot be reset hides the current price. |

## Integration in 20 lines

Plain script tag — this is `examples/vanilla.html` without the buttons:

```html
<div id="chart" style="height: 400px"></div>
<script src="dist/pulse-chart.iife.js"></script>
<script>
  const chart = PulseChart.createChart(document.getElementById('chart'), { timeframe: '1m', title: 'BTC/USD' });
  chart.setData(bars);                                   // [{ time, open, high, low, close }], time = UTC seconds
  socket.onmessage = (e) => chart.pushTick(JSON.parse(e.data));   // { time, price } — candles are built by the chart
  // later: chart.destroy();
</script>
```

ES module / TypeScript:

```ts
import { createChart, type Bar, type Tick } from 'pulse-chart';

const chart = createChart(container, { timeframe: '5m', title: 'ETH/USD' });
chart.setData(history);                          // replace the series
chart.pushTick(tick);                            // raw price tick → the chart builds the candle
chart.update(bar);                               // …or push ready-made bars instead
chart.mergeData(olderBars);                      // older history / backfill; the view does not jump
chart.setData(hourly, { timeframe: '1h' });      // switch timeframe, keeps its place in time
const off = chart.on('crosshair', (info) => console.log(info?.time, info?.price));
chart.resize();                                  // only needed with { autoResize: false }
off();
chart.destroy();                                 // removes listeners, observer, frames, canvases
```

The chart follows its container through a `ResizeObserver`; there is nothing to call on window resize.

## API

`createChart(container, options?) → Chart`. Options: `timeframe`, `title`, `theme`, `seriesType`, `timezoneOffsetMinutes`, `pricePrecision`, `barSpacing`, `rightMarginBars`, `maxBars`, `sessionGapSeconds`, `fontFamily`, `autoResize`, `pageScroll`.

| Method | What it does |
|---|---|
| `setData(bars, { timeframe?, keepPosition? })` | Replace the series. With `timeframe` the view keeps its place in time. |
| `mergeData(bars, source?)` | Merge older history, a backfill or corrections. Returns how many bars changed. |
| `update(bar)` | Upsert one complete or in-progress bar. |
| `pushTick(tick)` | Apply one raw price tick; the chart aggregates candles for the current timeframe. |
| `resize(width?, height?)` | Explicit size, or re-measure the container. |
| `scrollToLive()` / `resetView()` / `fitContent()` | Jump to the newest bar / default zoom / show everything. |
| `setTheme(partial)` / `setTitle(text)` | Colours (`DARK_THEME`, `LIGHT_THEME` are exported) and the legend title. |
| `setSeriesType('candles' \| 'line' \| 'area')` | How the main series is drawn. Same data, same viewport, same layers; also the `seriesType` option. |
| `setMarkers(list \| null)` / `addMarkers(list)` | Marks attached to bars by time: `{ time, position: 'above' \| 'below' \| 'price', price?, shape: 'arrowUp' \| 'arrowDown' \| 'circle' \| 'square', color?, text?, tooltip?, id? }`. Several on one bar stack; an existing `id` is replaced; the tooltip shows under the crosshair; hidden while in replay's future. |
| `setIndicators([spec, …])` / `getIndicators()` | Indicators. On the price scale: `{ type: 'sma' \| 'ema', period, color? }`, `{ type: 'bollinger', period, multiplier?, color? }`. In a pane of their own under the price plot: `{ type: 'rsi', period? }`, `{ type: 'macd', fast?, slow?, signal? }` (up to three panes; fewer when the chart is too short to keep the price plot at 140 px). `[]` removes them; at most 12; invalid specs are dropped. `getIndicators()` returns label, colour and the values at the newest bar on screen. |
| `setDrawTool('level' \| 'trend' \| 'zone' \| null)` / `getDrawings()` / `clearDrawings()` | Drawing tools. Level: one click places a horizontal price line, draggable when no tool is active, labelled with the live distance of the last price from it. Trend: a segment; zone: a rectangle (drag). Double-click removes a drawing. Kept across timeframe switches, dropped when the series is replaced. |
| `setProfile(enabled)` | Time-at-price profile of the visible range: point of control and value area. |
| `setHeat(points \| null, { label?, unit? })` / `addHeat(points)` | Layer of your own `(time, price, value)` points — liquidations, fills, signals. |
| `setMeasureMode(enabled)` / `getMeasurements()` / `clearMeasurements()` | Pinned measurements (Δ price, Δ %, bars, time) anchored to time and price. Shift+drag measures at any time; double-click removes one. |
| `setCompare([{ id, bars, label?, color? }])` / `mergeCompare(id, bars)` / `pushCompareTick(id, tick)` | Comparison lines rebased to an anchor: every series is shown as % change since one moment. `[]` removes them. |
| `setCompareAnchor(time)` / `getCompare()` | Move the 0% point (or drag its line); read the anchor and the % change of each series. |
| `exportData({ range?, fields?, format? })` | Visible or all bars as CSV or JSON. |
| `describe(range?)` | Plain-data summary of what is on screen (range, change, gaps, mode). |
| `replay.start(time, { fineBars? })` / `setFineBars(bars, fineSeconds?)` / `step()` / `play(speed?)` / `pause()` / `stop()` / `getState()` | Bar-by-bar replay with no look-ahead. Finer bars for candle formation can be passed at start or supplied later with `setFineBars` — the replay starts at once on whole bars and switches to the detail when it arrives. |
| `on(event, handler) → unsubscribe` | Events below. |
| `destroy()` | Remove everything the chart created. Idempotent; every method is inert afterwards. |
| `model` | The platform-independent `ChartModel`, for tests and advanced integrations. |

`update`, `pushTick` return `'appended' | 'updated' | 'inserted' | 'ignored'` — they never throw on bad input.

| Event | Payload | Fired when |
|---|---|---|
| `crosshair` | `{ index, time, price, bar, x, y } \| null` | the crosshair moves to another bar/price or hides |
| `visibleRange` | `{ fromIndex, toIndex, from, to, barsBefore, atLiveEdge } \| null` | pan, zoom, resize, new data — use `barsBefore` to page older history in |
| `click` | same as `crosshair` | a click / tap on the plot that was not a drag |
| `replay` | `{ time, playing, speed, done } \| null` | replay starts, advances, pauses or stops |
| `measure` | `Measurement[]` | a measurement is pinned, removed or all are cleared |
| `drawing` | `Drawing[]` | a drawing is added, moved, removed or all are cleared |

Input: drag to pan, wheel or pinch to zoom around the pointer (touch pinch, trackpad pinch in Chromium/Firefox via Ctrl+wheel and in Safari via gesture events), double-click to reset, arrow keys / `+` / `-` / `Home` when focused; on touch a tap pins the crosshair. Drag the price axis (mouse, pen or finger) or wheel over it to stretch the price scale by hand; an AUTO badge (or a double-click on the axis) returns to auto-fit.

**Embedding in a scrolling page.** By default the chart owns every gesture over its area (`touch-action: none`, the wheel zooms) — right for a full-screen view. With `pageScroll: true` a plain wheel and a vertical swipe scroll the page, and the chart keeps horizontal drag, pinch and Ctrl/⌘ + wheel; see `examples/embedded.html`.

**Accessibility.** The chart is a focusable `role="application"` with a visible keyboard focus ring and an `aria-label` kept up to date from `describe()`.

Without a browser: `renderSceneToSVG(model.buildMainScene())` turns the same scene into an SVG string (`scripts/snapshot.mjs` is the complete example).

## Writing your own feed

The chart never talks to a data vendor. A feed is anything that implements `Feed` from [`src/feed/types.ts`](src/feed/types.ts):

```ts
import type { Feed } from 'pulse-chart';

export function createMyFeed(url: string): Feed {
  const sockets = new Set<WebSocket>();
  return {
    async history({ symbol, timeframe, before, from, limit = 500 }) {
      const res = await fetch(`${url}/bars?symbol=${encodeURIComponent(symbol)}&tf=${timeframe}&limit=${limit}`);
      return res.json();                       // Bar[]: ascending, unique times, UTC seconds of the bar open
    },
    subscribe(symbol, { onTick, onStatus }) {
      const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/ticks?symbol=${encodeURIComponent(symbol)}`);
      sockets.add(ws);
      ws.onopen = () => onStatus?.({ state: 'live', since: Date.now() / 1000 });
      ws.onmessage = (e) => onTick(JSON.parse(e.data));             // { time, price }, raw: may repeat or arrive late
      ws.onclose = () => onStatus?.({ state: 'closed', since: Date.now() / 1000 });
      return () => { sockets.delete(ws); ws.close(); };
    },
    destroy() { sockets.forEach((ws) => ws.close()); sockets.clear(); },
  };
}
```

Three feeds ship in `src/feed/`: `createProxyFeed()` (the demo server, reconnect with backoff), `createMockFeed({ seed })` (deterministic, no network; history is an exact aggregate of its ticks) and `withChaos(feed, options)` (damages any feed on purpose: duplicates, reordering, drops, late ticks, holes, manual disconnect).

Closing holes after a reconnect is the one piece of glue every integration needs, so it ships too: `createBackfill(feed, { store: chart.model.store, merge: (bars, source) => chart.mergeData(bars, source) })`, then `run(symbol, timeframe, { until: now })` after `reconnecting → live` and plain `run()` on a slow timer (`src/feed/backfill.ts`). It requests the hole itself — the oldest one near the live edge — instead of "the last few bars", which never reaches a hole once a fresh bar has opened to the right of it.

## How edge cases are handled

Every write goes through one rule set in [`src/core/bar-store.ts`](src/core/bar-store.ts) (`upsert` / `applyTick`).

| Case | Rule | Test |
|---|---|---|
| Duplicate tick (same time **and** price) | Ignored; nothing is redrawn. | `tests/core/bar-store.test.ts` — "duplicate tick is ignored…" |
| Duplicate bar | Replaced in place (the later one wins); an identical bar is ignored. | "upsert: append, replace, insert out of order…" |
| Out-of-order tick inside the current bar | May widen high/low, never moves `close`. | "…out-of-order tick never moves close" |
| Late tick for a bar that already closed | Only widens that bar's high/low; open/close of a finished bar are never rewritten by a tick. | "late tick for a finished bar only widens high/low…" |
| Late tick for a bar that does not exist | A single-price bar is inserted so the hole is not silently lost. | same test |
| Out-of-order bar | Inserted at its place by binary search; the view does not jump. | "upsert: …insert out of order…" |
| Random mix of duplicates and reordering | Converges to the same store as the clean stream. | "random stream with duplicates and reordering converges…" |
| Missing interval | Not interpolated. The x-axis is index-based, so the hole takes no width; it is detected (`findGaps`) and marked on the chart with a count. A short hole right behind the candle being built from ticks is the vendor's history lagging: it is marked "pending" in a muted colour and closes on the next sync; any other hole is "missing" in the warning colour. | "findGaps reports missing intervals", `tests/host/phone-fixes.test.ts` |
| History lags behind the stream (Twelve Data: ~2 bars) | Every bar records where it came from (`history` / `live` / `backfill`); bars built from ticks carry a small "live candle" marker. History is authoritative and replaces them; the demo re-syncs the tail every 60 s. | "history replaces a live-built bar…" |
| Reconnect | `ProxyFeed` reconnects with backoff, resubscribes and reports `reconnecting → live`; the consumer then calls `history({ from })` and `mergeData()` to close the hole. | `tests/feed/proxy.test.ts` — "…server restart → reconnecting → live…" |
| Garbage input (NaN, missing fields) | `'ignored'`, never an exception. | "upsert: …ignore invalid…" |
| `destroy()` | Zero listeners, observers, pending frames, timers and DOM nodes afterwards; safe to call twice. | `tests/host/destroy.test.ts` (50 create/destroy rounds), `tests/host/input.test.ts` (replay timer) |
| Mouse, touch, pinch, wheel, keyboard | Driven through a counting fake DOM, no browser. | `tests/host/input.test.ts` |

All of the feed-side cases can be produced on demand: open `/harness.html` and move the sliders, or use `withChaos()` in a test (`tests/feed/chaos.test.ts`).

One vendor fact shaped these rules: Twelve Data's tick timestamps are rounded to the minute, so "same time" alone cannot mean "duplicate" (details in [docs/twelvedata-api.md](docs/twelvedata-api.md)).

## Porting to Flutter

| Part | Port effort | Why |
|---|---|---|
| `src/core/` (≈4,000 lines) | Transliterate to Dart 1:1. | Plain data and pure functions; no DOM, timers or network. The store is typed-array columns → `Float64List`. |
| Scene | Nothing to port — it is the contract. | A flat list of six commands in CSS pixels (below). |
| `src/render/canvas-renderer.ts` (131 lines) | Rewrite as a `CustomPainter`. | One `switch` over the six commands: `drawRect`, `drawLine`, `TextPainter`, `drawPath`, `clipRect`, `restore`. |
| `src/host/chart.ts` | Rewrite with `GestureDetector` / `Listener`. | It only translates gestures into model intents (`panBy`, `zoomAt`, `setCrosshair`) and schedules a repaint when the model is dirty. |

```ts
type Command =
  | { type: 'rects'; color; data: Float32Array /* x, y, w, h per rect */; count }
  | { type: 'lines'; color; width; dash; data: Float32Array /* x1, y1, x2, y2 per segment */; count }
  | { type: 'text'; text; x; y; color; size; bold; align; baseline; background; padX; padY }
  | { type: 'polygon'; color; points: Float32Array /* x, y per vertex */; count }
  | { type: 'clip'; x; y; w; h }
  | { type: 'unclip' };
interface Scene { width: number; height: number; commands: Command[] }
```

The model exposes two scenes: the main one (grid, candles, axes, indicator panes) and an overlay (crosshair, legend), so hovering never re-draws candles. `model.layout()` returns the geometry a host needs for hit-testing: `plotWidth`, `plotHeight` (the price plot), `chartBottom` (where the time axis starts) and `panes: { top, height }[]` between the two.

## Data hygiene

- The series lives in typed arrays inside the model (`BarStore`) — not in globals, not in DOM nodes or attributes. Several charts on one page share nothing (`examples/embedded.html`).
- Only the visible index range is turned into draw commands; batches are reused `Float32Array`s, so a frame allocates nothing per candle.
- The store is bounded (`maxBars`, default 200,000; the oldest bars are dropped), and `destroy()` clears it.
- **Timeframe switches are instant in the demo.** History is kept per symbol and timeframe for the session and the other timeframes are prefetched in the background; a switch paints from that cache at once and then refreshes the tail. Ticks received so far are replayed into the new series, so the live candle has no hole behind it. **To now** (or Home) jumps back to the newest bar after scrolling into the past.
- **Live tail.** The vendor publishes a minute bar about 40 s after it closes and has no endpoint for the candle in progress, so the server keeps the tick stream open and aggregates the latest minutes itself; `/api/history` returns them as `live` next to the official bars (`ProxyFeed.liveTail(symbol)`). A page that has just loaded therefore shows whole recent candles, not ones that start mid-minute. A new minute opens at the previous close, which is the vendor's own convention. Measured against the official bars over two live sessions: ETH/USD within $0.04, BTC/USD exact in the first session and within $2 on average (worst $7.29, 0.015%) in the second — the tick stream does not carry every trade the official bar sees. Candle direction matched in all 20 minutes. A candle built from ticks is therefore provisional and is replaced by the official bar when it is published.
- The server compresses its responses when the client accepts gzip (2,000 bars: 166 kB → 38 kB on the wire) — on a phone that transfer is what the user waits for.
- The Twelve Data key exists only in the server's environment (`.env`, git-ignored). It is sent upstream in headers and is never written to logs, URLs or the Docker image.
- What this does **not** protect: everything that reaches the browser — bars, ticks, liquidation events — can be read by the user in DevTools. No client-side trick changes that, so we do not pretend to hide it. Protecting data means not sending it: the server caps history requests (5,000 bars), symbols per connection (8) and distinct upstream symbols (16).

## Liquidation events

The demo can overlay liquidations on the heat layer (the **Liquidations** toggle; off by default, like every other optional layer). They are **events that already happened on one exchange** (OKX perpetual swaps, public API, no key), not a predictive "liquidation map", and the source is named in the UI. Price candles come from Twelve Data spot, so levels are close but not identical. Details and what was checked live: [docs/liquidations.md](docs/liquidations.md).

## Repository map

```
src/core/      bar-store, chart-model, scales, scene, replay, profile, indicators, export, theme, time-format, types
src/render/    canvas-renderer, svg-renderer (headless)
src/host/      chart (createChart)
src/feed/      types (contract), proxy, mock, chaos, random
server/        index (HTTP + WS relay), twelvedata (vendor adapter), liquidations (OKX)
demo/          index.html + main.ts, harness.html + harness.ts
examples/      vanilla.html, embedded.html
tests/         core/, feed/, host/, render/ — 276 tests, node --test
docs/          twelvedata-api.md, liquidations.md   (in Russian: working notes of what was verified live)
```
