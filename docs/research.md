# Research: existing charting tools

**Status of this file:** sections 1–3 (the protocol) were committed **before any data was collected**; see the git
history of this file. Sections 4+ are filled in afterwards and may not change sections 1–3.

## 1. Questions

- **Q1 — capabilities.** What do the tools named in the brief (TradingView incl. Lightweight Charts, Highcharts Stock,
  amCharts, ECharts, uPlot, D3) state about themselves on the dimensions in §2.1?
- **Q2 — friction.** What do users of these tools report as problems or missing features most often?
- **Q3 — our claims.** `DECISIONS.md` already contains claims about TradingView written from experience and
  second-hand reports. Each is a hypothesis to test, not a fact (§3). We look for evidence **against** each one.

## 2. Method fixed in advance

### 2.1 Capability dimensions (same list for every tool)
rendering technology · runtime dependencies · published package size · framework coupling · API for pushing live
updates · how the time axis treats missing intervals · touch support · explicit teardown/destroy API · licence and cost.

### 2.2 Sources and their rank
1. The tool's own documentation, pricing page, changelog and source repository (**primary**).
2. The tool's public issue tracker (**primary for Q2**).
3. Independent third parties (**secondary**; only used when a primary source is silent, and labelled as such).
Marketing copy without a technical statement does not count as evidence of a capability.

### 2.3 Sampling rule for Q2 (no hand-picking)
For every open-source tool: the **15 issues with the most 👍 reactions**, open and closed alike, returned by the GitHub
search API (`repo:<owner>/<name> is:issue`, `sort=reactions-+1`, `order=desc`, `per_page=15`). The raw API responses are
stored in `docs/research-data/`. Every issue in the sample is categorised; none is dropped. Categories are assigned
after reading the titles, with the rule stated next to the table.

Repositories: `tradingview/lightweight-charts`, `leeoniya/uPlot`, `apache/echarts`, `highcharts/highcharts`,
`amcharts/amcharts5`, `d3/d3`.

TradingView's hosted product has no public issue tracker. For it, Q2 is answered only from its own documentation
(what a feature does and on which plan), and this asymmetry is stated in the findings rather than papered over.

### 2.4 Package size
`dist.unpackedSize` of the latest version from the npm registry API, plus the size of the main minified browser file
fetched from a public CDN and measured in bytes (raw and gzip) by the same script for every package. Packages:
`lightweight-charts`, `uplot`, `echarts`, `highcharts`, `@amcharts/amcharts5`, `d3`, and our own build.

### 2.5 Search queries
Queries name the tool and the feature only — never an expected answer, price or verdict
(e.g. `TradingView bar replay`, not `TradingView replay paid`). Every query that was run is listed in §4 with the
date, including the ones that returned nothing useful.

### 2.6 Reporting rules
- Each statement is tagged **[fact]** (quoted or directly read from a primary source, with URL), **[inference]**
  (our reasoning from facts) or **[unverified]** (could not be confirmed either way).
- Evidence against a hypothesis is reported with the same prominence as evidence for it.
- A sample of 15 issues per repository describes that tracker's most-upvoted requests. It is **not** a measure of
  how many users are affected, and no such generalisation is made.
- If the data is insufficient, the finding says so.
- If a hypothesis in §3 is refuted, `DECISIONS.md` is corrected.

## 3. Hypotheses to test (written before looking anything up)

| # | Claim currently in `DECISIONS.md` or the README | Would be refuted by |
|---|---|---|
| H1 | TradingView's bar replay is restricted by plan | documentation showing full replay (all timeframes) on the free plan |
| H2 | On higher timeframes TradingView's replay reveals whole bars at once | documentation of intrabar / lower-timeframe replay available to everyone |
| H3 | TradingView's measure tool is single-use (the next click removes it) | documentation of a measurement that persists by default |
| H4 | In TradingView's percent comparison the 0% point is the left edge of the visible range, so scrolling changes the numbers | documentation of a user-set fixed base date |
| H5 | TradingView's price/volume profile tools require a paid plan | documentation listing a profile tool on the free plan |
| H6 | Exporting chart data from TradingView requires a paid plan | documentation of export on the free plan |
| H7 | TradingView does not show liquidation events on its charts | an official built-in liquidation data series or indicator |
| H8 | Lightweight Charts uses an index-based time axis (no visual hole for missing bars); uPlot and D3 time scales are time-proportional by default | their documentation stating otherwise |
| H9 | None of the open-source libraries ships replay, pinned measurements, an anchored comparison or a time-at-price profile out of the box | documentation of such a built-in feature |

## 4. Queries run and raw data

Collected on 13 Dec 2026. Web pages were read through a fetch tool that summarises pages, so wording below is
paraphrase unless quoted; nothing here was re-checked against raw HTML. That is a limitation of the method.

### 4.1 Scripts (reproducible)
- `node scripts/research-collect.mjs` → `docs/research-data/issues-top15-by-thumbs-up.json` (6 repositories × 15 issues,
  exactly the query in §2.3) and `package-sizes.json`.
- `node scripts/research-sizes.mjs` → `package-sizes-minified.json`.

**Deviation from the protocol (§2.4).** The first size pass measured whichever file `package.json` declares. For
`uplot` that is an un-minified CommonJS build and for `highcharts` the core without Stock, so the numbers were not
comparable. The second pass measures, for every package, the minified browser build its documentation tells users to
load. Both raw files are kept. The second pass is the one reported below.

### 4.2 Search queries — hosted TradingView (16)
`TradingView bar replay` · `TradingView measure tool` · `TradingView compare symbols percent scale` ·
`TradingView volume profile indicators` · `TradingView export chart data` · `TradingView liquidations indicator` ·
`TradingView bar replay update interval` · `TradingView support measure tool price range date range drawing` ·
`TradingView support percent scale how is it calculated` · `TradingView support volume profile indicators plan` ·
`TradingView liquidations data built-in` · `TradingView measure tool shift click support article` ·
`TradingView percent scale compare starting point visible range` · `TradingView Liquidations indicator chart long short` ·
`TradingView compare percent scale first visible bar scroll` · `TradingView volume profile Basic plan`

### 4.3 Search queries — libraries (11)
`lightweight-charts time scale gaps` · `amCharts 5 free license` · `Highcharts non-commercial license` ·
`amCharts 5 rendering canvas` · `Highcharts Stock replay` (nothing useful) · `ECharts candlestick xAxis type` ·
`amCharts 5 stock chart replay` (nothing useful) · `lightweight-charts bar replay` (nothing useful) ·
`ECharts candlestick volume profile measure tool` (nothing useful) · `amCharts 5 touch gestures pinch zoom` ·
`uPlot touch zoom demo`

### 4.4 Pages that could not be read
`blognew.tradingview.com/.../measuring-tools-improvements-5118` (DNS) · `echarts.apache.org/en/api.html` and the
candlestick example editor (client-rendered, navigation only) · `highcharts.com/docs/getting-started/how-it-works`
(404) · `amcharts.com/free-license/` (404) · `docs.amcharts.com/v5/concepts/root-element/` (404) · the Lightweight
Charts realtime-updates demo (moved).

## 5. Findings

### 5.1 Q3 — our claims about TradingView, tested

| # | Verdict | Evidence (primary unless marked) |
|---|---|---|
| H1 replay restricted by plan | **Supported, but narrower than we wrote** | [fact] Pricing page: replay on daily and higher is included on every plan, free included; minute data in replay is not included on the free plan, 180 days on Essential, 365 on Plus. So it is intraday depth that is gated, not the feature. |
| H2 whole bars on higher timeframes | **Outdated** | [fact] Blog post of 10 Feb 2025 and help article 43000739158: a selectable replay update interval exists (minimum 1 minute on intraday and daily charts). [fact] 12 Aug 2025: a 1-second interval is for Premium and up. Conflict: help article 43000712747 still says bars cannot be replayed in smaller segments; the dated posts are presumably newer. |
| H3 measure tool is single-use | **Unverified; and the broader point is refuted** | [unverified] No primary source says whether the Measure result persists. [fact] Help articles 43000516996 / 43000517005 describe *Price range*, *Date range* and *Date and price range* as drawing tools with style, coordinates and visibility settings — i.e. persistent measurements exist. |
| H4 percent comparison floats with the left edge | **Unverified** | [fact] Help article 43000748166 says percent is the distance from the "chart's starting point" and does not say "visible" or mention scrolling. [secondary, snippet only] two third-party pages say the reference moves with the left edge. No source describes a user-set base date. Needs a hands-on check. |
| H5 profile tools need a paid plan | **Supported** | [fact] Pricing page: volume profile indicators are not on the free plan, included from Essential. |
| H6 data export needs a paid plan | **Supported, stricter than we wrote** | [fact] Pricing page: chart data export from Plus up (not on free or Essential). |
| H7 no liquidation data | **Refuted** | [fact] Help article 43000762400: a built-in *Liquidations* indicator (Indicators → Fundamentals → Derivatives), aggregated or per exchange, including OKX. [unverified] its format (per-bar totals vs price-level events) and plan gating. |

### 5.2 Q1 — the libraries, from their own documentation

| | Lightweight Charts 5.4 | uPlot 1.6 | ECharts 6.1 | Highcharts Stock 13.1 | amCharts 5.25 | D3 7.9 |
|---|---|---|---|---|---|---|
| Rendering | canvas | canvas 2D | canvas or SVG | SVG (+ some canvas/WebGL) | canvas or SVG | none of its own |
| Runtime dependencies | 1 (`fancy-canvas`) | 0 | 2 (`tslib`, `zrender`) | 0 | 17 (d3-*, pdfmake, …) | 30 d3-* modules |
| Minified / gzip (measured) | 195 / 62 kB | 50 / 22 kB | 1 096 / 361 kB | 373 / 133 kB | not comparable¹ | 274 / 92 kB |
| Live update API | `series.update()`: append, or replace the last bar; older bars only with `historicalUpdate` | `setData()` after any change; no "update last" | `setOption()` merge; `appendData` not for candlestick | `addPoint`, `Point.update`, `setData` | `data.push / setIndex / …`, ascending dates required | none (data joins) |
| Time axis vs missing intervals | ordinal (per data point), no proportional option | time-proportional by default; `distr: 2` = ordinal | `category` (ordinal) or `time` (continuous) | `xAxis.ordinal`, default true | `DateAxis` proportional; `GaplessDateAxis` | `scaleTime` linear |
| Touch | pinch + kinetic scroll built in | not built in (plugin/demo) | pinch via `dataZoom` | pinch via `zooming.pinchType` | [unverified] | `d3-zoom` |
| Teardown | `chart.remove()` | `destroy()` | `dispose()` | `Chart.destroy()` | `root.dispose()` | none as a whole |
| Licence | Apache-2.0, attribution required | MIT | Apache-2.0 | proprietary; paid for commercial use | free with logo on the chart, else paid | ISC |
| Replay built in | no | [unverified] | [unverified] | no | [unverified] | no |
| Persistent measurement built in | no (plugin example) | [unverified] | [unverified] | **yes** (`annotations.measure`) | **yes** (Measure tool) | no |
| % comparison from a user-chosen base | no — first visible value | [unverified] | [unverified] | no — first visible value (`compareStart`) | no — first / first visible | no |
| Price/volume profile built in | no (plugin example) | [unverified] | [unverified] | **yes** (`vbp` module) | **yes** (`VolumeProfile`) | no |

¹ `dist/index.js` is an ES-module entry that imports further chunks; its 506 / 146 kB is not the whole library and is
not compared. Our own build had no dependencies and measured 54 / 19 kB when this table was made; after indicators,
drawing tools, markers, series types and indicator panes were added it is **70 / 24 kB — larger than uPlot
(50 / 22 kB) on both measures**. The feature sets differ, so the numbers say "same order of magnitude" and nothing more.

Verdicts: **H8 supported** (and the documentation adds that uPlot and ECharts can switch to an ordinal axis, and that
Highcharts Stock and amCharts are gapless by default or by a different axis class). **H9 partly refuted:** Highcharts
Stock and amCharts ship a persistent measurement tool and a volume profile; no documentation we read describes a
replay; no documentation describes a comparison base the user can choose.

### 5.3 Q2 — the most-upvoted issues (6 repositories × 15 = 90, none dropped)

Categorisation rule, applied to titles: a request for a new chart capability → *feature*; ESM / tree-shaking / types /
dependencies / build → *packaging*; releases, docs, sponsorship, housekeeping → *meta*; colours, styles, layout →
*appearance*; programmatic control and events → *API*; crashes, wrong output, performance → *bugs*; time zones,
locales, null/empty data → *time & data*; React / Angular / Blazor / Flutter → *frameworks*.

| | LWC | uPlot | ECharts | Highcharts | amCharts 5 | D3 | all |
|---|---|---|---|---|---|---|---|
| packaging | 0 | 1 | 2 | 5 | 5 | 4 | **17** |
| feature | 8 | 2 | 0 | 2 | 1 | 3 | **16** |
| meta | 0 | 5 | 1 | 0 | 1 | 7 | **14** |
| appearance | 5 | 0 | 4 | 1 | 2 | 0 | **12** |
| API | 2 | 3 | 3 | 0 | 1 | 1 | **10** |
| bugs | 0 | 2 | 2 | 3 | 3 | 0 | **10** |
| time & data | 0 | 1 | 3 | 2 | 1 | 0 | **7** |
| frameworks | 0 | 1 | 0 | 2 | 1 | 0 | **4** |

What the sample says, including against us:
- [fact] In the closest peer (Lightweight Charts) the most-upvoted requests are **multiple panes** (#50, 52 👍) and
  **series markers** (#127, #24, #694, #1583). **We have neither.**
- [fact] **No issue in any of the six samples asks for replay, measurements, an anchored comparison or a profile.**
  This sample gives no support to the idea that those are what library users most want. Our reasons for building
  them come from traders' accounts of the hosted product, which is a different population — see §5.4.
- [fact] Requests that match something we did build: zooming the price scale with the wheel over the axis (LWC #1237,
  open); hiding off-hours on the time axis (uPlot #261); a wheel listener that blocks page scroll (ECharts #18255,
  open); per-chart time zone (ECharts #14453, Highcharts #5168); chart jumping or mis-sizing on creation/resize
  (amCharts #350, Highcharts #6427); "Highcharts for Flutter" (#13998, 26 👍).
- [fact] The largest single category is packaging: ESM, tree-shaking, types, heavy dependencies.
- Limits: 15 issues per tracker are that tracker's most-upvoted items, not a count of affected users; uPlot and
  amCharts have very few reactions at all (top issue 10 and 7 👍), so their samples are close to noise.

### 5.4 What changed because of this research

1. **`DECISIONS.md` corrected.** Removed: "TradingView has no liquidations" (refuted) and "replay reveals whole
   higher-timeframe bars" (outdated since Feb 2025). Reworded with evidence: replay (intraday depth is plan-gated),
   profile (Essential+), export (Plus+). Marked unverified: single-use ruler, floating comparison base.
2. **How we describe the "beyond standard tools" features.** Not "missing everywhere": most exist in the hosted
   TradingView product behind a plan, and Highcharts Stock / amCharts ship measurement and profile. What the evidence
   does support: among the embeddable libraries we read, **none documents a replay and none documents a comparison
   base the user can choose** — every one uses the first (visible) value.
3. **Both gaps the sample pointed at were then closed.** Series markers and a line / area series type came first;
   indicator panes (RSI, MACD) — the most-upvoted Lightweight Charts request in the sample — came last, on a
   separate branch with a merge rule fixed in advance, because they touch layout, scales and hit-testing everywhere.
4. **Architecture choices the documentation backs up:** an ordinal time axis is what Lightweight Charts and Highcharts
   Stock use by default [fact]; an update path that accepts out-of-order bars is not the default elsewhere
   (Lightweight Charts needs `historicalUpdate`, ECharts' `appendData` does not cover candlesticks) [fact]; touch is
   not built into uPlot [fact]; two of the six need a commercial licence or a logo for commercial use [fact].

### 5.5 Not established
- Whether TradingView's Measure result can be pinned, and whether its percent comparison base moves with scrolling
  (H3, H4) — needs someone to try it in the product.
- The format and plan gating of TradingView's Liquidations indicator.
- Replay / measurement / profile in uPlot and ECharts: their documentation does not mention them; absence of mention
  is not proof of absence.
- Anything about how many users are affected by any of the issues above.
