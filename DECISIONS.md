# Decisions

What we built, what we rejected, and why. Written as we went, not after the fact.

## Architecture

| Decision | Why | What we rejected |
|---|---|---|
| Four layers: `core` (no DOM) → scene → `render` → `host` | The core must make sense outside a browser. `src/core` is type-checked **without the DOM lib** (`tsconfig.core.json`), so a stray `document` is a compile error, not a code-review finding. | One "Chart" class that owns a canvas — fastest to write, impossible to port. |
| Core emits a **scene** (batched rects / lines / text in CSS px), renderers execute it | Porting to Flutter means rewriting one ~130-line file (`CustomPainter` over the same 6 commands). All math stays. | Core calling `ctx.fillRect` through an abstract "canvas-like" interface: leaks Canvas2D semantics (state machine, paths) into the port. |
| Batches are reused `Float32Array`s | A frame with 2,000 candles allocates nothing → no GC hitches while panning. | One object per candle per frame. |
| Time axis is **index-based** (`x = plotWidth − (right − i) · spacing`) | Markets close and feeds drop; a time-proportional axis draws holes for every weekend. Two numbers (`spacing`, `right`) describe the whole horizontal view, so pan/zoom/anchoring are one-liners. Missing intervals are **flagged explicitly** instead. | Time-proportional axis (uPlot/D3 style): right for sensor data, wrong for market sessions. |
| Columnar `BarStore` (typed arrays, sorted, unique by time) with **one write path** | Duplicate, in-progress bar, late tick, out-of-order bar, backfill — all the same binary-search upsert. Rules are written down in `applyTick` and covered by tests. Maps 1:1 to `Float64List` in Dart. | Array of bar objects + ad-hoc `if` branches at call sites. |
| Writes return a result (`appended / updated / inserted / ignored`), never throw | A feed sending garbage must not take the chart down. `ignored` does not bump `version`, so nothing is redrawn. | Exceptions on bad input. |
| Two canvases: main + overlay | Crosshair moves on every pointer event; candles do not need to be redrawn for it. | One canvas, full redraw on hover. |
| On-demand frames (`requestAnimationFrame` only when dirty) | Zero CPU when idle; no loop to forget in `destroy()`. | Perpetual rAF loop. |
| All DOM listeners share one `AbortController` | `destroy()` cannot miss a listener by construction. | Manual `removeEventListener` bookkeeping. |
| Chart knows nothing about data vendors; `Feed` is a separate contract | Twelve Data today, anything tomorrow; the test harness plugs a mock feed into the same API. | `chart.connect(apiKey)`. |
| API key stays on a tiny proxy server | A key in browser code is public no matter how it is obfuscated — we do not pretend otherwise. The proxy also shares one upstream WebSocket (the vendor allows 3 per key). | Calling Twelve Data from the browser (CORS allows it; the key would leak). |
| TypeScript + esbuild only, zero runtime dependencies in `src/` | "Lean" is checkable: dev dependencies only (esbuild, typescript, type packages); `npm run build` prints the bundle size. | Vite/webpack toolchains, any UI framework. |

## Data facts that shaped the code (verified live, see `docs/`)

- Twelve Data's WebSocket sends **price ticks, not candles**, and no volume for crypto → candles are built in the core; no volume pane.
- Tick timestamps are **rounded to the minute** and switch to the new minute up to ~16 s late → "same time" cannot mean "duplicate"; only same time **and** price is a no-op.
- History lags ~2 closed bars behind the stream → merging history with ticks is the normal path, not an edge case. The demo re-syncs the tail every minute; history is authoritative over tick-built bars.

## Measured, not assumed (`npm run bench`, Node 24, Apple Silicon; taken at commit 3ace0c8, before the later features)

| | 100k bars | 1M bars |
|---|---|---|
| load + sort (`setAll`) | 2.4 ms | 39 ms |
| store memory | 4.7 MB | 47 MB |
| live tick (`applyTick`) | 34 ns | 240 ns |
| late tick into an old bar | 126 ns | 165 ns |
| insert in the middle (worst case) | 39 µs | 390 µs |

Building a frame of the main scene with a 1M-bar store: 0.03 ms for 500 visible bars, 0.08 ms for 5,000. Frame cost depends on **visible** bars, not on how much history is loaded; the core uses under 1% of a 16.7 ms frame. Canvas `fillRect` time is not in these numbers (no canvas in Node).

A second renderer exists to keep us honest about portability: `renderSceneToSVG` turns the same scene into an SVG string with no DOM. `docs/snapshot.svg` is drawn by `npm run snapshot` in plain Node.

## The live candle: what we assumed, what we measured, what we changed

A user comparing us with TradingView noticed that the newest candles changed shape — once even colour — when history confirmed them. TradingView builds candles from the full trade stream; we get a price sample about once a second plus official bars that arrive later. Three separate causes, found one at a time:

1. **A candle started in the middle of a minute.** Switching timeframe re-subscribed to the stream and threw away the ticks already heard, so the new candle only knew the tail of its minute. *Fix:* the stream stays open across timeframe switches and the last ~25 minutes of ticks are replayed into the new series.
2. **Our open was not the vendor's open.** In the morning we *assumed* ticks should be bucketed by the vendor's timestamp and took the first tick of a minute as the open. A live experiment (400 s, BTC/USD and ETH/USD, five closed minutes against REST `1min`) showed: vendor timestamp → close exact, open off by $3.50 on average (max $9.52); arrival time → the reverse (close off by $0.63). The real rule: **the vendor's open of a minute is the close of the previous one.** With that rule our candle matched REST to $0.00–0.01 on open, close and low in that first sample. **A second live check an hour later did not repeat the "to the cent" result for BTC/USD:** open, high, low and close differed by about $2 on average and up to $7.29 (0.015%), while ETH/USD stayed within $0.04. The tick stream simply does not contain every trade that goes into the official bar; the first sample was lucky. The open rule is still right (REST's open equalled REST's previous close in both checks) and the candle's direction matched in all 20 minutes observed — but a tick-built candle can still shift by a few dollars when it is confirmed, and we say so instead of claiming an exact match. It lives in the Twelve Data adapter on the server, not in the core: for a market with session gaps it would be wrong.
   The same experiment corrected an earlier claim of ours: the timestamp does not lag by 16 s (that was one outlier), it switches 1–3 s into the minute.
3. **A freshly opened page had heard nothing yet.** The server now listens all the time and keeps the last 30 minutes as complete minute bars (the user's idea: "a smart cache"); `/api/history` returns them next to the official bars, and the page uses them only where history has nothing yet. Confirmed bars are never overwritten.

Checked and ruled out: the vendor's `/quote?interval=1min` does **not** return the candle in progress — it returns the last closed minute, the same as history, about 40 s after it closes. So there is no official source for the forming candle; ours is built from ticks, marked as such, and replaced by the official bar within ~10 s of its publication.

What remains true: a candle built from one price sample per second is an approximation of the official one — close, usually the same colour, not identical. Both checks were short (five minutes each, calm market); on a violent move the difference will be larger. Getting it exact would need the full trade stream, which this feed does not provide.

## Features

### Built
- **Replay with no look-ahead.** The replay owns a second store that contains only "what has happened so far" and is fed through the same `upsert` rules as live data. On higher timeframes the candle in progress forms **minute by minute from real 1m bars** and is replaced by the authoritative bar when it closes. Live data keeps flowing into the main store meanwhile, so leaving replay loses nothing.
  *Why:* practising a read of the market is worthless if the future is on screen. What we checked afterwards (`docs/research.md`): TradingView's free plan replays daily and higher only — minute data in replay starts at the Essential plan — and none of the six libraries we read documents a replay at all. *Correction:* we first wrote that TradingView "reveals whole higher-timeframe bars at once"; that stopped being true in February 2025, when it added a replay update interval. Forming the candle from finer bars is therefore not unique to us; doing it in an embeddable library, on any data the host supplies, is.
  *Honest limit:* on 1m we reveal whole bars — we have no tick history and will not invent an intrabar path.

- **Time-at-price profile** (`chart.setProfile`). Where price spent the most time in the visible range: point of control and the 70% value area, recomputed from the visible bars only. Named honestly: it is *time* at price (TPO-style), not a volume profile — the feed has no volume. In TradingView volume-profile indicators start at the Essential plan (pricing page); Highcharts Stock and amCharts ship one as a module, Lightweight Charts only as a plugin example.
- **Heat layer** (`chart.setHeat / addHeat`). Any `(time, price, value, side)` series binned into bar × price-row cells on the same scales as the candles — "bring your own data" as a first-class layer instead of an indicator-language workaround. The demo fills it with **real liquidation events** (OKX BTC-USDT perpetual, public feed, relayed and cached by our server), so a trader sees where forced closes clustered. The legend always names the source; in replay, events from the future are hidden too. *Correction after research:* a trader told us TradingView has no liquidation data; it does — a built-in Liquidations indicator, aggregated or per exchange. What differs here is the placement: each event is drawn at the price and time it happened, on the price chart itself, and the layer accepts any data the host has.
  *Why not Binance:* its public liquidation stream connected but delivered nothing in 3 minutes and has no public history; OKX has both a stream and REST history, so the layer is never empty on open (verified live, `docs/liquidations.md`).
- **Export and `describe()`** (`chart.exportData`, `chart.describe`). Per-bar rows with derived columns a trader actually logs (direction, range, body, wicks, % change, data source, missing bars) as CSV/JSON, for the visible range or everything loaded; plus a compact JSON summary (trend, extremes, value area, data-quality flags) for an AI assistant. CSV cells that a spreadsheet would execute as formulas are neutralised.
  *Why:* asked for by a trader — "let me choose what to dump and analyse it in Excel / with AI". In TradingView chart data export starts at the Plus plan (pricing page).

- **Pinned measurements** (`chart.setMeasureMode`, Shift+drag). Δ price, Δ %, bars and elapsed time between two points. Anchored to **time and price, not pixels**, so they survive pan, zoom, resize and timeframe switches; several can coexist. They never move on their own: a first version made a measurement that ended on the newest bar follow the live price, and in testing on a phone that read as the drawing "resetting" — removed. Double-click removes one.
  *Why:* comparing two moves side by side needs measurements that stay. *Correction after research:* we first justified this with "TradingView's ruler is single-use"; we could not confirm that from its documentation, and TradingView does have persistent *Price range* / *Date range* drawings, as do Highcharts Stock and amCharts. So this is parity with the mature tools, not something they lack; Lightweight Charts has it only as a plugin example.

- **Honest data states.** Missing intervals are drawn as dashed markers with a count instead of being silently closed up; a bar built locally from ticks carries a dot and "live candle" in the legend until history confirms it; the demo shows feed state with the reason and the age of the last tick. A hole right behind the candle in progress (the vendor's history lags ~2 bars) is drawn muted as "pending" and closes on the next sync; only a hole that should not be there gets the warning colour — a first version flagged both the same way and looked like a fault on every page load. Verified live twice: an 8.5-minute outage on a second machine — the 8-bar hole was closed 17 seconds after the server came back (an earlier version only re-fetched the last five bars and would have left it open forever; found while checking long sessions). And earlier: server stopped for 3 minutes → `reconnecting · socket closed (1006), retry in 8s` → on return the hole was backfilled from history and the one minute the vendor had not published yet stayed flagged until the next sync.
- **Manual price scale.** Drag the price axis (or wheel over it) to stretch around the grabbed price; with a manual scale the plot pans vertically too. An `AUTO` badge appears while the axis is not fitting the data — one click (or double-click on the axis) goes back. Auto-fit is the default because a chart that hides the current price is a trap.

- **Comparison with an explicit anchor** (`chart.setCompare`, drag the anchor line). Other instruments are drawn as lines **rebased onto the main price scale at one anchor bar**: `y = mainClose(anchor) × otherClose(t) / otherClose(anchor)`. The anchor is a moment in time the user picks and can drag; the axis and the legend show each line's % since it.
  *Why:* a comparison whose 0% point depends on where you happened to stop scrolling leads to wrong conclusions. In every library whose documentation we read (Lightweight Charts, Highcharts Stock, amCharts) the base is the first or first *visible* value and cannot be chosen. For the hosted TradingView product this is **unverified**: its help says "the chart's starting point" without saying whether that moves; only third-party pages say it does. Rebasing (instead of switching the axis to %) keeps the main chart in prices, so measurements, the profile and liquidations keep working on top.
  *Honest limits:* a line with no data at the anchor is not drawn (no guessing a base); a line is cut where its data is more than 3 bars stale.

- **Series types and markers — added because of the research, not before it.** The brief says "setting series", and in our sample of most-upvoted issues the closest peer's users ask for series markers more than for anything except panes (`docs/research.md` §5.3). So: the main series can be drawn as candles, a line or an area (`chart.setSeriesType`; same data, same layers), and bars can carry markers (`chart.setMarkers / addMarkers`: arrows, circles, squares, above / below / at a price, with a label and a hover text). Both needed one new scene primitive, a filled polygon — about ten lines in each renderer, which is what the scene format is for.
  Multiple panes, the single most-upvoted request in that sample, came last — see "Indicator panes" below for how that was handled.

- **Indicators over the price** (`chart.setIndicators`): SMA, EMA, Bollinger Bands. Pure one-pass functions in the core (`indicators.ts`), recomputed only when the displayed data changes, drawn for the visible range. They read the store being displayed, so in replay an average is computed from the revealed bars only. Oscillators (RSI, MACD) get a pane of their own, see the next entry.
- **Indicator panes** (`setIndicators` with `rsi` / `macd`). Up to three panes under the price plot, each with its own value scale; time axis, viewport and crosshair are shared, so a bar and its oscillator value are always on one vertical. If the panes would squeeze the price plot below 140 px, fewer are shown. Drawing, measuring and price-axis scaling stay in the price plot; panes pan and zoom.
  *How it was done, because it was the risky one:* this is the only feature that changes shared foundations (layout, hit zones, crosshair) rather than adding next to them, so it was built on a separate branch with a rule agreed in advance — merge only if every existing test stays green and an independent review says so before a fixed cut-off, otherwise ship without it. It went in with 262 tests green, 19 of them new, and the reviewer's one finding fixed.
  *Estimate vs. reality:* we first judged panes "3–4 hours, not today". After comparing earlier estimates with actual times (they were 6–8× too high) we re-estimated, and the working version took about 12 minutes plus review. The first refusal was the wrong call; the branch-and-cut-off rule is what made the second attempt safe.
  *Limits:* pane heights are fixed (no dragging the divider); no drawings inside panes; oscillators only (no volume — see below).
- **Drawing tools** (`chart.setDrawTool`): a horizontal **level** (one click; draggable; shows the live distance of the last price from it — the unambiguous version of the "follow the price" idea we removed from measurements), a **trend** segment and a **zone** rectangle. Anchored to time and price like everything else; double-click removes one. *Limit:* trend lines and zones cannot be edited after drawing — delete and redraw.
- **No volume pane.** Twelve Data sends no volume for crypto and stock markets are closed on a Sunday; a pane filled with invented numbers would contradict everything above. The `volume` field exists in the bar and in the export for feeds that have it.

### Considered and rejected
- **Continuous zoom across timeframes** (zooming out silently merges 1m → 5m → 1h). Rejected after review with a trader: a timeframe is a deliberate choice; levels, patterns and indicator values are defined per timeframe, and changing it implicitly changes what the trader is looking at without telling them.
- **Strategy optimisation, portfolio backtest, event studies, alerts.** Real needs, but they are platform features (strategy engine, backend). In a 7-hour charting library they would be exactly the "half-baked widgets" the brief warns about.
- **Calling any of this "missing in TradingView" without checking.** We did, at first, from memory and second-hand accounts. A pre-registered check against primary sources (`docs/research.md`) refuted one claim, found one outdated and left two unverified; the texts above carry the corrections.
- **"Liquidation map" from estimated levels.** We have no open-interest or leverage data; drawing estimated levels would show a trader fiction. We show *actual* liquidation events instead and label the source.
- **Volume pane.** The feed has no volume for crypto; an empty pane is clutter.
- **Fake intrabar animation in replay on 1m.** See above.
