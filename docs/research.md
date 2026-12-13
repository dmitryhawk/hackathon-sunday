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

_(filled in after collection)_

## 5. Findings

_(filled in after collection)_
