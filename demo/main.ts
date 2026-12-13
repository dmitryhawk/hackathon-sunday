/**
 * Demo glue: wires a Feed to the chart. Everything here uses only the public API —
 * this file is what an integrator would write.
 */
import { createChart, DEFAULT_EXPORT_FIELDS, EXPORT_FIELDS, findGaps, TIMEFRAMES } from '../src/index.ts';
import type { DrawTool, ExportField, IndicatorSpec, Marker, SeriesType, Tick, Timeframe } from '../src/index.ts';
import { createProxyFeed } from '../src/feed/proxy.ts';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const params = new URLSearchParams(location.search);
// `npm run dev` serves this page on another port than the data server: ?api=http://localhost:8080
const feed = createProxyFeed(params.get('api') ? { baseUrl: params.get('api')! } : {});
// Show times in the viewer's local zone; the core itself is timezone-agnostic (UTC + an offset).
const chart = createChart($('chart'), { timezoneOffsetMinutes: -new Date().getTimezoneOffset() });

let symbol = params.get('symbol') ?? 'BTC/USD';
let timeframe: Timeframe = (params.get('tf') as Timeframe) in TIMEFRAMES ? (params.get('tf') as Timeframe) : '1m';
let unsubscribe = (): void => {};
let unsubscribeLiq = (): void => {};
let unsubscribeCompare: (() => void)[] = [];
const compareSet = new Set<string>();
let liqOn = params.get('liq') === '1'; // off by default, like every other layer: a clean chart first, the user opts in
let marksOn = false;
let lastLiquidations: { time: number; price: number; size: number; side: 'long' | 'short' }[] = [];
let generation = 0; // guards against responses that arrive after the user switched symbol/timeframe
let loadingOlder = false;
let noMoreHistory = false;
let lastTickAt = 0;
const gapTries = new Map<number, number>(); // hole start time → how many times we asked the vendor for it
let loading = false; // true between a symbol/timeframe switch and its history arriving

function toast(message: string, kind: 'warn' | 'error' | 'ok' = 'warn'): void {
  const el = document.createElement('div');
  el.className = 'toast' + (kind === 'error' ? ' error' : kind === 'ok' ? ' ok' : '');
  el.textContent = message;
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

/**
 * Loading state of the stage. With no bars yet, a skeleton stands in for the chart; when bars are already
 * on screen (symbol / timeframe switch) only a thin progress line shows and the old picture stays.
 */
function setLoading(on: boolean): void {
  const stage = $('stage');
  const empty = chart.model.store.size === 0;
  stage.dataset.loading = String(on);
  stage.dataset.empty = String(empty);
  if (!on && empty) {
    // Loading finished and there is still nothing to draw: say so instead of leaving a silent skeleton.
    stage.dataset.loading = 'true';
    $('skeleton-note').textContent = 'No data yet — retrying when the feed answers';
  } else {
    $('skeleton-note').textContent = 'Loading market data…';
  }
}

function setStatus(state: string, text: string): void {
  $('status').dataset.state = state;
  $('status-text').textContent = text;
}

/** History already fetched this session, by "symbol|timeframe". Lets a timeframe switch paint at once. */
const historyCache = new Map<string, import('../src/index.ts').Bar[]>();
let liquidationsFor = '';
let prefetchedFor = '';

/**
 * After the first paint, quietly fetch the other timeframes of this symbol so that the first switch
 * to each of them is instant too. One request at a time, abandoned if the user changes symbol.
 */
function prefetchTimeframes(gen: number): void {
  if (prefetchedFor === symbol) return;
  prefetchedFor = symbol;
  const forSymbol = symbol;
  const others = (Object.keys(TIMEFRAMES) as Timeframe[]).filter((tf) => !historyCache.has(forSymbol + '|' + tf));
  let i = 0;
  const next = (): void => {
    if (i >= others.length || symbol !== forSymbol) return;
    const tf = others[i++];
    feed
      .history({ symbol: forSymbol, timeframe: tf, limit: 1000 })
      .then((bars) => {
        if (!historyCache.has(forSymbol + '|' + tf)) historyCache.set(forSymbol + '|' + tf, bars);
      })
      .catch(() => {
        /* not critical: that timeframe will simply load on demand */
      })
      .finally(() => setTimeout(next, 150));
  };
  setTimeout(next, 600); // let the first screen finish before spending bandwidth on this
  void gen;
}

/**
 * Ticks received in the last minutes, kept across timeframe switches. The vendor's history lags the
 * stream by a bar or two, so after a switch the newest minutes exist only in what we heard ourselves.
 * Replaying these ticks into the new series fills that stretch instead of leaving a hole, and gives
 * the candle in progress its true open rather than "the price at the moment of the click".
 */
const recentTicks: Tick[] = [];
let subscribedSymbol = '';

function rememberTick(tick: Tick): void {
  recentTicks.push(tick);
  if (recentTicks.length > 1800) recentTicks.splice(0, recentTicks.length - 1500); // ~25 minutes at 1 tick/s
}

/**
 * The server listens to the stream all the time and keeps the last minutes as complete minute bars
 * (true high/low since each minute began, open carried from the previous close as the vendor does).
 * History lags the stream by a bar or two; this tail covers exactly that stretch, so a freshly opened
 * page has no hole behind the live candle and the candle in progress is whole, not "since page load".
 * Bars history already confirmed are never overwritten.
 */
function applyLiveTail(): void {
  const source = feed as Partial<{ liveTail(symbol: string): import('../src/index.ts').Bar[] }>;
  const tail = source.liveTail?.(symbol) ?? [];
  if (!tail.length) return;
  const step = TIMEFRAMES[timeframe];
  const store = chart.model.store;
  // minute bars → bars of the chart's timeframe
  const grouped = new Map<number, { time: number; open: number; high: number; low: number; close: number; whole: boolean }>();
  for (const m of tail) {
    const t = Math.floor(m.time / step) * step;
    const g = grouped.get(t);
    if (!g) grouped.set(t, { time: t, open: m.open, high: m.high, low: m.low, close: m.close, whole: m.time === t });
    else {
      g.high = Math.max(g.high, m.high);
      g.low = Math.min(g.low, m.low);
      g.close = m.close;
    }
  }
  const newest = Math.max(...grouped.keys());
  for (const g of grouped.values()) {
    const i = store.indexOf(g.time);
    if (i < 0) {
      // History has nothing here. A group that does not start at the bar's first minute is only part of
      // the bar; show it only for the bar still in progress, where a partial candle is the honest state.
      if (g.whole || g.time === newest) chart.update({ time: g.time, open: g.open, high: g.high, low: g.low, close: g.close });
      continue;
    }
    const confirmed = store.source(i) !== 'live';
    // A confirmed, closed bar is the vendor's word: leave it. The bar in progress (history gives a
    // partial one on 1h and above) and our own tick-built bars are completed from the tail.
    if (confirmed && (step === 60 || g.time !== newest)) continue;
    chart.update({
      time: g.time,
      open: confirmed || !g.whole ? store.open(i) : g.open,
      high: Math.max(store.high(i), g.high),
      low: Math.min(store.low(i), g.low),
      close: g.close,
    });
  }
}

/** Feed the remembered ticks to the chart. Ticks for bars history already has change nothing (see BarStore.applyTick). */
function replayRecentTicks(): void {
  for (const tick of recentTicks) chart.pushTick(tick);
}

async function load(): Promise<void> {
  const gen = ++generation;
  gapTries.clear();
  if (subscribedSymbol !== symbol) {
    // New instrument: new stream, nothing remembered applies. A timeframe switch keeps the stream open.
    unsubscribe();
    recentTicks.length = 0;
    subscribedSymbol = symbol;
    let wasDown = false;
    const forSymbol = symbol;
    unsubscribe = feed.subscribe(symbol, {
      onTick(tick) {
        if (symbol !== forSymbol) return;
        lastTickAt = Date.now();
        rememberTick(tick);
        // While a new series is still loading, the chart shows the previous timeframe: only remember.
        if (!loading) chart.pushTick(tick);
      },
      onStatus(status) {
        if (symbol !== forSymbol) return;
        setStatus(status.state, status.detail ? status.state + ' · ' + status.detail : status.state);
        if (status.state === 'reconnecting') wasDown = true;
        if (status.state === 'live' && wasDown) {
          wasDown = false;
          void backfill(generation); // the stream does not replay what we missed: close the hole from history
        }
      },
    });
  }
  noMoreHistory = false;
  chart.setTitle(symbol);
  const key = symbol + '|' + timeframe;
  const cached = historyCache.get(key);
  if (cached) {
    // Seen before (or prefetched): show it NOW, then bring the tail up to date in the background.
    // Measured: a history request costs 0.33–0.45 s at the vendor; a switch should not wait for that.
    chart.setData(cached, { timeframe });
    applyLiveTail();
    replayRecentTicks();
    refreshMarks();
    loading = false;
    setLoading(false);
    feed
      .history({ symbol, timeframe, limit: 1000 })
      .then((bars) => {
        historyCache.set(key, bars);
        if (gen === generation) {
          chart.mergeData(bars, 'history'); // merge, not replace: the view stays put
          applyLiveTail();
          replayRecentTicks();
        }
      })
      .catch(() => {
        /* the cached picture stays; the periodic sync will retry */
      });
  } else {
    loading = true;
    setLoading(true);
    try {
      const bars = await feed.history({ symbol, timeframe, limit: 1000 });
      historyCache.set(key, bars);
      if (gen !== generation) return;
      chart.setData(bars, { timeframe });
      applyLiveTail();
      replayRecentTicks();
      refreshMarks();
    } catch (err) {
      if (gen !== generation) return;
      toast('History failed: ' + (err as Error).message, 'error');
    } finally {
      if (gen === generation) {
        loading = false;
        setLoading(false);
      }
    }
  }

  // Liquidations do not depend on the timeframe: reload them only when the symbol changes.
  if (liquidationsFor !== symbol) {
    liquidationsFor = symbol;
    void loadLiquidations(gen);
  } else {
    refreshMarks();
  }
  void loadCompare(gen);
  prefetchTimeframes(gen);
}

/** Comparison lines: same timeframe, their own history and live ticks, rebased by the chart at the anchor. */
async function loadCompare(gen: number): Promise<void> {
  unsubscribeCompare.forEach((stop) => stop());
  unsubscribeCompare = [];
  const ids = [...compareSet].filter((s) => s !== symbol);
  $('compare').setAttribute('aria-pressed', String(ids.length > 0));
  if (!ids.length) return chart.setCompare([]);
  const results = await Promise.allSettled(ids.map((id) => feed.history({ symbol: id, timeframe, limit: 1000 })));
  if (gen !== generation) return;
  const series = [];
  for (let i = 0; i < ids.length; i++) {
    const r = results[i];
    if (r.status === 'fulfilled' && r.value.length) series.push({ id: ids[i], bars: r.value });
    else toast('No data for ' + ids[i] + ' on ' + timeframe);
  }
  chart.setCompare(series);
  for (const s of series) {
    unsubscribeCompare.push(feed.subscribe(s.id, { onTick: (t) => gen === generation && chart.pushCompareTick(s.id, t) }));
  }
}

/**
 * Liquidation events → the chart's generic heat layer. A liquidated LONG is a forced sell, so it is
 * coloured like a down candle; a liquidated SHORT like an up candle. The source is always shown.
 */
async function loadLiquidations(gen: number): Promise<void> {
  unsubscribeLiq();
  unsubscribeLiq = (): void => {};
  chart.setHeat(null);
  lastLiquidations = [];
  if (!liqOn) return refreshMarks();
  // Guarded by symbol, not by load generation: the layer outlives timeframe switches.
  const forSymbol = symbol;
  void gen;
  const unit = symbol.split('/')[0];
  const toHeat = (e: { time: number; price: number; size: number; side: 'long' | 'short' }) => ({
    time: e.time,
    price: e.price,
    value: e.size,
    side: e.side === 'long' ? ('down' as const) : ('up' as const),
  });
  try {
    const { source, events } = await feed.liquidations(symbol);
    if (symbol !== forSymbol || !liqOn) return;
    if (source === 'none') return; // no derivatives venue for this symbol: show nothing rather than something made up
    chart.setHeat(events.map(toHeat), { label: 'Liquidations · ' + source, unit });
    lastLiquidations = events;
    refreshMarks();
    unsubscribeLiq = feed.onLiquidation(symbol, (e) => {
      if (symbol === forSymbol) chart.addHeat([toHeat(e)]);
    });
  } catch {
    toast('Liquidation feed is unavailable');
  }
}

/** Re-fetch the tail: closes holes after a reconnect and replaces tick-built bars with authoritative ones. */
async function backfill(gen: number): Promise<void> {
  // While a switch is loading, the store still holds the PREVIOUS series: its last time is not ours to use.
  if (loading) return;
  const store = chart.model.store;
  const last = store.lastTime;
  if (last === undefined) return;
  const step = TIMEFRAMES[timeframe];
  // Start from the oldest unexplained hole near the live edge, not from "a few bars back": after a
  // laptop sleep or a long outage the hole can be hours wide, and ticks have already put a fresh bar
  // on the right of it. A hole the vendor could not fill twice is left alone (and stays flagged).
  let from = last - step * 5;
  for (const gap of findGaps(store, step, Math.max(0, store.size - 3000), store.size - 1)) {
    const tries = gapTries.get(gap.from) ?? 0;
    if (tries >= 2) continue;
    gapTries.set(gap.from, tries + 1);
    from = Math.min(from, gap.from - step);
    break;
  }
  // Right after a reconnect no tick has arrived yet, so the hole is not in the store: look up to "now".
  const end = Math.max(last, Math.floor(Date.now() / 1000 / step) * step);
  const need = Math.ceil((end - from) / step) + 2;
  if (need > 5000) {
    // Away for longer than one request can cover: a fresh start is more honest than a patchwork.
    toast('Back after a long pause: reloading history');
    return void load();
  }
  try {
    const bars = await feed.history({ symbol, timeframe, from, before: end + step, limit: Math.max(50, need) });
    if (gen === generation && bars.length) chart.mergeData(bars, 'backfill');
    for (const c of chart.getCompare().series) {
      const tail = await feed.history({ symbol: c.id, timeframe, from, before: end + step, limit: Math.max(50, need) });
      if (gen === generation && tail.length) chart.mergeCompare(c.id, tail);
    }
  } catch {
    /* next reconnect or the periodic sync will retry */
  }
}

/** Infinite scroll to the left: when few bars remain before the view, page older history in. */
async function loadOlder(): Promise<void> {
  if (loadingOlder || noMoreHistory) return;
  const first = chart.model.store.firstTime;
  if (first === undefined) return;
  loadingOlder = true;
  const gen = generation;
  try {
    const bars = await feed.history({ symbol, timeframe, before: first, limit: 1000 });
    if (gen !== generation) return;
    if (!bars.length) noMoreHistory = true;
    else chart.mergeData(bars, 'history');
    for (const c of chart.getCompare().series) {
      const older = await feed.history({ symbol: c.id, timeframe, before: first, limit: 1000 });
      if (gen === generation && older.length) chart.mergeCompare(c.id, older);
    }
  } catch (err) {
    toast('Older history failed: ' + (err as Error).message, 'error');
  } finally {
    loadingOlder = false;
  }
}

chart.on('visibleRange', (range) => {
  if (range && $('stage').dataset.empty === 'true') setLoading(loading); // first bars arrived (possibly from ticks alone)
  if (range && range.barsBefore < 120 && !chart.replay.getState()) void loadOlder();
  const show = range && !range.atLiveEdge && !chart.replay.getState();
  $('live').style.visibility = show ? 'visible' : 'hidden';
});

// ---- full screen
// Real full screen through the Fullscreen API, toolbar included — every tool stays reachable.
// iPhone Safari has no such API for pages (video only): there the button folds the toolbar down to
// one row instead, which is the most room a web page can give itself on that device.
const ICON_EXPAND = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4v-4"/></svg>';
const ICON_COLLAPSE = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 6h4V2M14 6h-4V2M2 10h4v4M14 10h-4v4"/></svg>';
const fsButton = $('fs');
// Feature detection alone is not trustworthy here: some iOS versions expose requestFullscreen and then
// reject every call. So we try, and on ANY refusal fall back to the compact toolbar for good.
let nativeFullscreen = typeof document.documentElement.requestFullscreen === 'function' && document.fullscreenEnabled !== false;

function isExpanded(): boolean {
  return document.fullscreenElement != null || document.body.classList.contains('compact');
}

function paintFsButton(): void {
  const on = isExpanded();
  fsButton.innerHTML = on ? ICON_COLLAPSE : ICON_EXPAND;
  fsButton.setAttribute('aria-pressed', String(on));
  const label = on ? 'Exit (F)' : nativeFullscreen ? 'Full screen (F)' : 'More room for the chart (F)';
  fsButton.title = label;
  fsButton.setAttribute('aria-label', label);
}

function toggleCompact(): void {
  document.body.classList.toggle('compact');
  paintFsButton();
}

async function toggleFullscreen(): Promise<void> {
  if (document.body.classList.contains('compact')) return toggleCompact();
  if (!nativeFullscreen) return toggleCompact();
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else {
      await document.documentElement.requestFullscreen();
      // Some browsers resolve without entering full screen: check that it really happened.
      if (!document.fullscreenElement) throw new Error('not entered');
    }
  } catch {
    nativeFullscreen = false;
    toggleCompact();
  }
}

paintFsButton();
fsButton.addEventListener('click', () => void toggleFullscreen());
document.addEventListener('fullscreenchange', paintFsButton); // also covers leaving with the browser's own Esc
document.addEventListener('keydown', (e) => {
  const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA)$/.test(e.target.tagName);
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'f' || e.key === 'F') void toggleFullscreen();
});

// ---- series type
const SERIES: [SeriesType, string, string][] = [
  ['candles', 'Candles', 'Open, high, low and close of every bar'],
  ['line', 'Line', 'A line through the closes'],
  ['area', 'Area', 'The same line with a filled area'],
];
$('series-type').textContent = '';
for (const [type, label, hint] of SERIES) {
  const b = document.createElement('button');
  b.textContent = label;
  b.title = hint;
  b.setAttribute('aria-pressed', String(type === 'candles'));
  b.addEventListener('click', () => {
    chart.setSeriesType(type);
    $('series-type').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  });
  $('series-type').appendChild(b);
}

// ---- indicators
const INDICATORS: [string, IndicatorSpec][] = [
  ['EMA 20', { type: 'ema', period: 20 }],
  ['EMA 50', { type: 'ema', period: 50 }],
  ['SMA 200', { type: 'sma', period: 200 }],
  ['Bollinger 20', { type: 'bollinger', period: 20, multiplier: 2 }],
  ['RSI 14', { type: 'rsi', period: 14 }],
  ['MACD 12 26 9', { type: 'macd', fast: 12, slow: 26, signal: 9 }],
];
const indicatorsOn = new Set<string>();
const indicatorsPanel = $('indicators-panel');
const indicatorsButton = $('indicators');

function applyIndicators(): void {
  chart.setIndicators(INDICATORS.filter(([name]) => indicatorsOn.has(name)).map(([, spec]) => spec));
  indicatorsButton.setAttribute('aria-pressed', String(indicatorsOn.size > 0));
}
for (const [name] of INDICATORS) {
  const b = document.createElement('button');
  b.textContent = name;
  b.setAttribute('aria-pressed', 'false');
  b.addEventListener('click', () => {
    if (indicatorsOn.has(name)) indicatorsOn.delete(name);
    else indicatorsOn.add(name);
    b.setAttribute('aria-pressed', String(indicatorsOn.has(name)));
    applyIndicators();
  });
  $('ind-list').appendChild(b);
}
function setIndicatorsOpen(open: boolean): void {
  indicatorsPanel.dataset.open = String(open);
  indicatorsButton.setAttribute('aria-expanded', String(open));
}
indicatorsButton.addEventListener('click', () => setIndicatorsOpen(indicatorsPanel.dataset.open !== 'true'));
document.addEventListener('pointerdown', (e) => {
  const target = e.target as Node;
  if (!indicatorsPanel.contains(target) && !indicatorsButton.contains(target)) setIndicatorsOpen(false);
});

// ---- drawing tools
const DRAW: [DrawTool, string, string][] = [
  ['level', 'Level', 'Click to place a horizontal price level. Drag it to move it; it shows how far the price is from it. Double-click removes it.'],
  ['trend', 'Trend', 'Drag to draw a trend line. Double-click removes it.'],
  ['zone', 'Zone', 'Drag to mark a price/time zone. Double-click removes it.'],
];
let drawTool: DrawTool | null = null;
function setDrawTool(tool: DrawTool | null): void {
  drawTool = tool;
  chart.setDrawTool(tool);
  $('draw-tools').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String((x as HTMLElement).dataset.tool === tool)));
  if (tool && measureOn) $('measure').click(); // one pointer mode at a time
}
$('draw-tools').textContent = '';
for (const [tool, label, hint] of DRAW) {
  const b = document.createElement('button');
  b.textContent = label;
  b.title = hint;
  b.dataset.tool = tool;
  b.setAttribute('aria-pressed', 'false');
  b.addEventListener('click', () => setDrawTool(drawTool === tool ? null : tool));
  $('draw-tools').appendChild(b);
}
$('draw-clear').addEventListener('click', () => chart.clearDrawings());
chart.on('drawing', (list) => {
  $('draw-clear').hidden = list.length === 0;
  $('draw-clear').textContent = 'Clear ' + list.length;
  if (drawTool === 'level') setDrawTool(null); // a level is one click: hand the pointer back
});

// ---- marks
// A demonstration of the marker API with things that are true of the data on screen:
// the extremes of the loaded range and the largest liquidation events.
function refreshMarks(): void {
  if (!marksOn) return chart.setMarkers(null);
  const marks: Marker[] = [];
  // Extremes of what is on screen at the moment the marks are placed; the marks then stay on those bars.
  const summary = chart.describe('visible');
  const unit = symbol.split('/')[0];
  if (summary) {
    const price = (v: number): string => v.toLocaleString('en', { maximumFractionDigits: 2 });
    marks.push({ id: 'high', time: Date.parse(summary.high.at) / 1000, position: 'above', shape: 'arrowDown', text: 'High', tooltip: 'High of the range that was on screen: ' + price(summary.high.price) });
    marks.push({ id: 'low', time: Date.parse(summary.low.at) / 1000, position: 'below', shape: 'arrowUp', text: 'Low', tooltip: 'Low of the range that was on screen: ' + price(summary.low.price) });
  }
  const first = summary ? Date.parse(summary.from) / 1000 : 0;
  const biggest = lastLiquidations.filter((e) => e.time >= first).sort((a, b) => b.size - a.size).slice(0, 3);
  biggest.forEach((e, i) => {
    marks.push({
      id: 'liq' + i,
      time: e.time,
      position: 'price',
      price: e.price,
      shape: 'circle',
      color: e.side === 'long' ? '#ef5350' : '#26a69a',
      tooltip: `Liquidated ${e.side}: ${e.size.toFixed(4)} ${unit} at ${e.price.toLocaleString('en')}`,
    });
  });
  chart.setMarkers(marks);
}
$('marks').addEventListener('click', () => {
  marksOn = !marksOn;
  $('marks').setAttribute('aria-pressed', String(marksOn));
  refreshMarks();
});

// ---- compare
const comparePanel = $('compare-panel');
const compareButton = $('compare');
let compareHintShown = false;

function renderCompareChips(): void {
  const host = $('cmp-symbols');
  host.textContent = '';
  for (const item of SYMBOLS) {
    if (item.symbol === symbol) continue;
    const b = document.createElement('button');
    b.textContent = item.symbol;
    b.setAttribute('aria-pressed', String(compareSet.has(item.symbol)));
    b.addEventListener('click', () => {
      if (compareSet.has(item.symbol)) compareSet.delete(item.symbol);
      else compareSet.add(item.symbol);
      b.setAttribute('aria-pressed', String(compareSet.has(item.symbol)));
      void loadCompare(generation);
      if (compareSet.size && !compareHintShown) {
        compareHintShown = true;
        toast('Drag the white anchor line to choose the 0% point.', 'ok');
      }
    });
    host.appendChild(b);
  }
}

function setCompareOpen(open: boolean): void {
  comparePanel.dataset.open = String(open);
  compareButton.setAttribute('aria-expanded', String(open));
  if (open) renderCompareChips();
}

compareButton.addEventListener('click', () => setCompareOpen(comparePanel.dataset.open !== 'true'));
$('cmp-anchor').addEventListener('click', () => {
  const range = chart.model.visibleRangeInfo();
  if (range) chart.setCompareAnchor(range.from);
});
document.addEventListener('pointerdown', (e) => {
  const target = e.target as Node;
  if (!comparePanel.contains(target) && !compareButton.contains(target)) setCompareOpen(false);
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  setIndicatorsOpen(false);
  if (drawTool) setDrawTool(null);
  setCompareOpen(false);
  setExportOpen(false);
});

// ---- measurements
let measureOn = false;
let measureHintShown = false;
$('measure').addEventListener('click', () => {
  measureOn = !measureOn;
  if (measureOn && drawTool) setDrawTool(null);
  chart.setMeasureMode(measureOn);
  $('measure').setAttribute('aria-pressed', String(measureOn));
  if (measureOn && !measureHintShown) {
    measureHintShown = true;
    toast('Drag across the chart to measure. It stays pinned — double-click it to remove.', 'ok');
  }
});
$('measure-clear').addEventListener('click', () => chart.clearMeasurements());
chart.on('measure', (list) => {
  $('measure-clear').hidden = list.length === 0;
  $('measure-clear').textContent = 'Clear ' + list.length;
});

// ---- liquidations
$('liq').setAttribute('aria-pressed', String(liqOn));
$('liq').addEventListener('click', () => {
  liqOn = !liqOn;
  $('liq').setAttribute('aria-pressed', String(liqOn));
  void loadLiquidations(generation);
});

// ---- time-at-price profile
$('profile').addEventListener('click', () => {
  const on = !chart.model.profileEnabled;
  chart.setProfile(on);
  $('profile').setAttribute('aria-pressed', String(on));
});

// ---- export
const exportPanel = $('export-panel');
const exportButton = $('export');
let exRange: 'visible' | 'all' = 'visible';
let exFormat: 'csv' | 'json' = 'csv';
const exFields = new Set<ExportField>(DEFAULT_EXPORT_FIELDS);

function segmented<T extends string>(host: HTMLElement, items: [T, string][], current: T, pick: (v: T) => void): void {
  for (const [value, label] of items) {
    const b = document.createElement('button');
    b.textContent = label;
    b.setAttribute('aria-pressed', String(value === current));
    b.addEventListener('click', () => {
      host.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      pick(value);
    });
    host.appendChild(b);
  }
}

function selectedFields(): ExportField[] {
  return EXPORT_FIELDS.filter((f) => exFields.has(f)); // keep the canonical column order
}

function refreshExportMeta(): void {
  const rows = chart.model.rows({ range: exRange, fields: ['time'] }).length;
  $('ex-meta').textContent = rows + ' bars · ' + selectedFields().length + ' columns · ' + symbol + ' ' + timeframe;
}

function setExportOpen(open: boolean): void {
  exportPanel.dataset.open = String(open);
  exportButton.setAttribute('aria-expanded', String(open));
  if (open) refreshExportMeta();
}

segmented($('ex-range'), [['visible', 'Visible'], ['all', 'All loaded']], exRange, (v) => {
  exRange = v;
  refreshExportMeta();
});
segmented($('ex-format'), [['csv', 'CSV'], ['json', 'JSON']], exFormat, (v) => {
  exFormat = v;
});
for (const field of EXPORT_FIELDS) {
  const b = document.createElement('button');
  b.textContent = field.replace(/_/g, ' ');
  b.setAttribute('aria-pressed', String(exFields.has(field)));
  b.addEventListener('click', () => {
    if (exFields.has(field)) exFields.delete(field);
    else exFields.add(field);
    b.setAttribute('aria-pressed', String(exFields.has(field)));
    refreshExportMeta();
  });
  $('ex-fields').appendChild(b);
}

function exportText(): string | null {
  const fields = selectedFields();
  if (!fields.length) {
    toast('Pick at least one column');
    return null;
  }
  return chart.exportData({ range: exRange, fields, format: exFormat });
}

async function copy(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(what + ' copied to the clipboard', 'ok');
  } catch {
    toast('Clipboard is not available in this context', 'error');
  }
}

exportButton.addEventListener('click', () => setExportOpen(exportPanel.dataset.open !== 'true'));
$('ex-copy').addEventListener('click', () => {
  const text = exportText();
  if (text) void copy(text, exFormat.toUpperCase());
});
$('ex-summary').addEventListener('click', () => {
  const summary = chart.describe(exRange);
  if (summary) void copy(JSON.stringify(summary, null, 2), 'Summary');
  else toast('Nothing to describe yet');
});
$('ex-download').addEventListener('click', () => {
  const text = exportText();
  if (!text) return;
  const blob = new Blob([text], { type: exFormat === 'csv' ? 'text/csv;charset=utf-8' : 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = symbol.replace(/[^A-Za-z0-9]+/g, '-') + '_' + timeframe + '_' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.' + exFormat;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
document.addEventListener('pointerdown', (e) => {
  const target = e.target as Node;
  if (!exportPanel.contains(target) && !exportButton.contains(target)) setExportOpen(false);
});

// ---- replay
const stage = $('stage');
const replayButton = $('replay');
const transport = $('transport');
const SPEEDS = [1, 2, 5, 10, 30];
const ICON_PLAY = '<svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><path d="M3 1.5l9 5.5-9 5.5v-11z"/></svg>';
const ICON_PAUSE = '<svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><rect x="2.5" y="2" width="3.2" height="10" rx=".8"/><rect x="8.3" y="2" width="3.2" height="10" rx=".8"/></svg>';

function setPicking(on: boolean): void {
  stage.dataset.picking = String(on);
  replayButton.setAttribute('aria-pressed', String(on || chart.replay.getState() !== null));
}

/**
 * Finer bars for honest candle formation, chosen per timeframe. Measured: 5000 one-minute bars are
 * 410 kB and take ~1.3 s from the vendor — and on a daily chart they cover three candles. A coarser
 * detail level is both faster to fetch and covers far more of the replay.
 */
const REPLAY_DETAIL: Partial<Record<Timeframe, { timeframe: Timeframe; bars: number }>> = {
  '5m': { timeframe: '1m', bars: 1500 }, // 25 hours of formation
  '15m': { timeframe: '1m', bars: 2000 }, // 33 hours
  '30m': { timeframe: '5m', bars: 1500 }, // 5 days
  '1h': { timeframe: '5m', bars: 2000 }, // 7 days
  '4h': { timeframe: '15m', bars: 2000 }, // 3 weeks
  '1d': { timeframe: '1h', bars: 2000 }, // 12 weeks
};

/** Small, non-blocking "detail is on its way" state. The replay itself is already running. */
function setPreparingReplay(on: boolean): void {
  stage.dataset.preparing = String(on);
}

/**
 * Start at once, fetch the detail in the background. Until it arrives the replay steps by whole
 * bars; when it arrives, candles start forming from the finer bars. A click never waits for the network.
 */
let replayStartedAt = 0; // where the current replay began, so it can be watched again

function startReplay(time: number): void {
  setPicking(false);
  replayStartedAt = time;
  chart.replay.start(time);
  const detail = REPLAY_DETAIL[timeframe];
  if (!detail) return;
  const gen = generation;
  const seconds = TIMEFRAMES[detail.timeframe];
  setPreparingReplay(true);
  feed
    .history({ symbol, timeframe: detail.timeframe, from: time, before: time + detail.bars * seconds, limit: detail.bars })
    .then((bars) => {
      // still the same chart and still replaying? (the user may have left or switched meanwhile)
      if (gen === generation && chart.replay.getState()) chart.replay.setFineBars(bars, seconds);
    })
    .catch(() => {
      if (gen === generation && chart.replay.getState()) toast('Finer data unavailable: replay steps by whole ' + timeframe + ' bars');
    })
    .finally(() => setPreparingReplay(false));
}

chart.on('click', (info) => {
  if (stage.dataset.picking === 'true') startReplay(info.time);
});

chart.on('replay', (state) => {
  transport.dataset.on = String(state !== null);
  replayButton.setAttribute('aria-pressed', String(state !== null));
  if (!state) return;
  $('rp-play').innerHTML = state.playing ? ICON_PAUSE : ICON_PLAY;
  paintStepButton(state.done);
  $('rp-play').setAttribute('aria-label', state.playing ? 'Pause' : 'Play');
  const d = new Date(state.time * 1000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  $('rp-clock').title = state.fine || timeframe === '1m' ? '' : 'No finer data for this stretch: each step reveals one whole ' + timeframe + ' bar';
  $('rp-clock').textContent = state.done
    ? 'End · reached the newest bar'
    : (state.fine || timeframe === '1m' ? '' : '▮ whole bars · ') +
      d.getDate() + ' ' + d.toLocaleString('en', { month: 'short' }) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  $('rp-speed')
    .querySelectorAll('button')
    .forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.speed) === state.speed)));
});

const ICON_STEP = '<svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><path d="M2 2l7 5-7 5V2z"/><rect x="10.2" y="2" width="1.8" height="10" rx=".6"/></svg>';
const ICON_RESTART = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 8a5.5 5.5 0 1 0 1.7-4"/><path d="M2.3 2.2v2.9h2.9"/></svg>';

/** At the end there is nothing left to step through: the step button turns into "watch again from the same bar". */
function paintStepButton(done: boolean): void {
  const b = $('rp-step');
  if (b.dataset.mode === (done ? 'restart' : 'step')) return;
  b.dataset.mode = done ? 'restart' : 'step';
  b.innerHTML = done ? ICON_RESTART : ICON_STEP;
  const label = done ? 'Watch again from the same bar' : 'Step forward (→)';
  b.title = label;
  b.setAttribute('aria-label', label);
}

function restartReplay(andPlay: boolean): void {
  if (!replayStartedAt) return;
  const speed = chart.replay.getState()?.speed;
  startReplay(replayStartedAt);
  if (andPlay) chart.replay.play(speed);
}

function togglePlay(): void {
  const state = chart.replay.getState();
  if (!state) return;
  if (state.playing) chart.replay.pause();
  else if (state.done) restartReplay(true); // "play" at the end means "play it again"
  else chart.replay.play();
}

replayButton.addEventListener('click', () => {
  if (chart.replay.getState()) chart.replay.stop();
  else setPicking(stage.dataset.picking !== 'true');
});
$('rp-play').innerHTML = ICON_PLAY;
$('rp-play').addEventListener('click', togglePlay);
$('rp-step').addEventListener('click', () => {
  if (chart.replay.getState()?.done) return restartReplay(false);
  chart.replay.pause();
  chart.replay.step();
});
$('rp-exit').addEventListener('click', () => chart.replay.stop());
// Collapse: tuck the transport to the left edge so it does not cover indicator panes; click again to bring it back.
$('rp-collapse').addEventListener('click', () => {
  const collapsed = transport.dataset.collapsed !== 'true';
  transport.dataset.collapsed = String(collapsed);
  const button = $('rp-collapse');
  button.setAttribute('aria-expanded', String(!collapsed));
  button.title = collapsed ? 'Show the replay controls' : 'Tuck the controls away to the left';
  button.setAttribute('aria-label', collapsed ? 'Expand replay controls' : 'Collapse replay controls');
});
for (const speed of SPEEDS) {
  const b = document.createElement('button');
  b.textContent = speed + '×';
  b.dataset.speed = String(speed);
  b.title = speed + ' step' + (speed > 1 ? 's' : '') + ' per second';
  b.setAttribute('aria-pressed', String(speed === 2));
  b.addEventListener('click', () => {
    const playing = chart.replay.getState()?.playing;
    chart.replay.play(speed);
    if (!playing) chart.replay.pause(); // changing speed while paused must not start playback
  });
  $('rp-speed').appendChild(b);
}
// Capture phase: while replaying, Space and → drive the replay instead of panning the chart.
document.addEventListener(
  'keydown',
  (e) => {
    if (e.key === 'Escape' && stage.dataset.picking === 'true') return setPicking(false);
    if (!chart.replay.getState()) return;
    if (e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      togglePlay();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      chart.replay.pause();
      chart.replay.step();
    } else if (e.key === 'Escape') {
      chart.replay.stop();
    }
  },
  true,
);

// Authoritative bars lag ~1–2 minutes behind ticks: periodically sync the tail from history.
// Every minute as a matter of course — and every 10 s while a hole sits right behind the live candle,
// so a bar the vendor publishes late is picked up as soon as it exists instead of up to a minute later.
let syncTick = 0;
const syncTimer = setInterval(() => {
  syncTick++;
  const store = chart.model.store;
  const edgeHole = store.size > 2 && findGaps(store, TIMEFRAMES[timeframe], store.size - 6, store.size - 1).length > 0;
  // A CLOSED candle that is still our own tick-built version should be replaced by the official one
  // as soon as the vendor publishes it — do not let it sit for up to a minute.
  let unconfirmedClosed = false;
  for (let i = Math.max(0, store.size - 6); i < store.size - 1; i++) {
    if (store.source(i) === 'live') unconfirmedClosed = true;
  }
  if (edgeHole || unconfirmedClosed || syncTick % 6 === 0) void backfill(generation);
}, 10_000);
// "Seconds since the last tick" — a stale feed must be visible, not silent.
const ageTimer = setInterval(() => {
  if ($('status').dataset.state !== 'live' || !lastTickAt) return;
  const age = Math.round((Date.now() - lastTickAt) / 1000);
  $('status-text').textContent = age <= 3 ? 'live' : 'live · last tick ' + age + 's ago';
}, 1000);

// ---- toolbar
const tfBox = $('timeframes');
tfBox.textContent = ''; // the page ships static buttons so the toolbar is complete before this script runs
for (const tf of Object.keys(TIMEFRAMES) as Timeframe[]) {
  const b = document.createElement('button');
  b.textContent = tf;
  b.setAttribute('aria-pressed', String(tf === timeframe));
  b.addEventListener('click', () => {
    timeframe = tf;
    tfBox.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    void load();
  });
  tfBox.appendChild(b);
}
// Symbol picker: a small custom listbox instead of a native <select> (consistent look, keyboard support).
const SYMBOLS: { symbol: string; name: string }[] = [
  { symbol: 'BTC/USD', name: 'Bitcoin' },
  { symbol: 'ETH/USD', name: 'Ethereum' },
  { symbol: 'SOL/USD', name: 'Solana' },
  { symbol: 'XRP/USD', name: 'XRP' },
];
const dropdown = $('symbol');
const dropdownButton = $<HTMLButtonElement>('symbol-button');
const menu = $('symbol-menu');
let activeItem = 0;

function renderMenu(): void {
  menu.textContent = '';
  SYMBOLS.forEach((item, i) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String(item.symbol === symbol));
    li.dataset.active = String(i === activeItem);
    const label = document.createElement('span');
    label.textContent = item.symbol;
    const hint = document.createElement('small');
    hint.textContent = item.name;
    li.append(label, hint);
    li.addEventListener('click', () => pickSymbol(i));
    li.addEventListener('pointerenter', () => {
      activeItem = i;
      renderMenu();
    });
    menu.appendChild(li);
  });
  $('symbol-label').textContent = symbol;
}

function setMenuOpen(open: boolean): void {
  dropdown.dataset.open = String(open);
  dropdownButton.setAttribute('aria-expanded', String(open));
  if (open) {
    activeItem = Math.max(0, SYMBOLS.findIndex((s) => s.symbol === symbol));
    renderMenu();
  }
}

function pickSymbol(index: number): void {
  const next = SYMBOLS[index];
  setMenuOpen(false);
  if (!next || next.symbol === symbol) return;
  symbol = next.symbol;
  chart.clearMeasurements(); // measurements are anchored to prices of the previous instrument
  chart.clearDrawings();
  renderMenu();
  void load();
}

dropdownButton.addEventListener('click', () => setMenuOpen(dropdown.dataset.open !== 'true'));
dropdown.addEventListener('keydown', (e) => {
  const open = dropdown.dataset.open === 'true';
  if (e.key === 'Escape') setMenuOpen(false);
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!open) return setMenuOpen(true);
    activeItem = (activeItem + (e.key === 'ArrowDown' ? 1 : SYMBOLS.length - 1)) % SYMBOLS.length;
    renderMenu();
  } else if (e.key === 'Enter' && open) {
    e.preventDefault();
    pickSymbol(activeItem);
  }
});
document.addEventListener('pointerdown', (e) => {
  if (!dropdown.contains(e.target as Node)) setMenuOpen(false);
});
if (!SYMBOLS.some((s) => s.symbol === symbol)) SYMBOLS.push({ symbol, name: '' });
renderMenu();

$('live').addEventListener('click', () => chart.scrollToLive());

window.addEventListener('pagehide', () => {
  clearInterval(syncTimer);
  clearInterval(ageTimer);
  unsubscribe();
  unsubscribeLiq();
  unsubscribeCompare.forEach((stop) => stop());
  feed.destroy();
  chart.destroy();
});

void load();
