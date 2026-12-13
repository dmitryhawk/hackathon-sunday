/**
 * Chaos harness: one chart, one feed wrapped in `withChaos`, and a panel to break the stream on purpose.
 * Uses only the public API of the library and of the feeds — what an integrator's test page would look like.
 *
 * It answers three questions a reviewer will ask:
 *   1. What happens on duplicates / reordering / drops / late ticks / holes / disconnects?  → sliders + counters
 *   2. Does the chart survive being torn down and rebuilt?                                  → Create / Destroy / Recreate ×50
 *   3. Does destroy() really clean up?                                                      → DOM node count after the stress run
 */
import { createChart, findGaps, TIMEFRAMES } from '../src/index.ts';
import type { Chart, Timeframe, UpdateResult } from '../src/index.ts';
import { withChaos } from '../src/feed/chaos.ts';
import type { ChaosFeed, ChaosOptions } from '../src/feed/chaos.ts';
import { createMockFeed } from '../src/feed/mock.ts';
import { createProxyFeed } from '../src/feed/proxy.ts';
import type { LiquidationEvent, LiquidationSource } from '../src/feed/proxy.ts';

type HarnessFeed = ChaosFeed & LiquidationSource;

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);
const SYMBOL = params.get('symbol') ?? 'BTC/USD';
const HARNESS_TIMEFRAMES: Timeframe[] = ['1m', '5m', '1h'];
const SLIDERS = ['duplicateRate', 'reorderRate', 'dropRate', 'lateRate', 'gapBars'] as const;
type SliderKey = (typeof SLIDERS)[number];

let source: 'mock' | 'proxy' = params.get('source') === 'proxy' ? 'proxy' : 'mock';
let timeframe: Timeframe = '1m';
let chart: Chart | null = null;
let feed: HarnessFeed | null = null;
let unsubscribe = (): void => {};
let unsubscribeLiq = (): void => {};
let liqOn = false;
let liqSeen = 0;
let generation = 0; // async results from a previous chart/feed are ignored
let busy = false;
const handled: Record<UpdateResult, number> = { appended: 0, updated: 0, inserted: 0, ignored: 0 };
let backfills = 0;
let lifecycleRuns = 0;

// ---- small UI helpers ---------------------------------------------------------------------------------

function toast(message: string, kind: 'warn' | 'error' | 'ok' = 'warn'): void {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = message;
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), 6000);
}

function setStatus(state: string, text: string): void {
  $('status').dataset.state = state;
  $('status-text').textContent = text;
  $('status').title = text;
}

function chaosOptions(): Partial<ChaosOptions> {
  const value = (key: SliderKey) => Number($<HTMLInputElement>(key).value);
  return {
    seed: 1,
    duplicateRate: value('duplicateRate'),
    reorderRate: value('reorderRate'),
    reorderDepth: 3,
    dropRate: value('dropRate'),
    lateRate: value('lateRate'),
    lateTickSeconds: 90,
    gapBars: value('gapBars'),
  };
}

function renderSliders(): void {
  for (const key of SLIDERS) {
    const v = Number($<HTMLInputElement>(key).value);
    $(key + '-out').textContent = key === 'gapBars' ? (v ? v + ' bars' : 'off') : v ? Math.round(v * 100) + '%' : 'off';
  }
}

function renderList(id: string, rows: [string, string | number][]): void {
  const dl = $(id);
  dl.textContent = '';
  for (const [name, value] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = name;
    const dd = document.createElement('dd');
    dd.textContent = String(value);
    dl.append(dt, dd);
  }
}

function renderStats(): void {
  const s = feed?.stats();
  renderList('feed-stats', [
    ['Delivered', s?.delivered ?? '—'],
    ['Duplicated', s?.duplicated ?? '—'],
    ['Reordered', s?.reordered ?? '—'],
    ['Dropped', s?.dropped ?? '—'],
    ['Late', s?.late ?? '—'],
    ['Lost while disconnected', s?.missedWhileDisconnected ?? '—'],
    ['Bars cut from history', s?.historyBarsRemoved ?? '—'],
    ['Liquidation events shown', liqOn ? liqSeen : 'off'],
  ]);
  const store = chart?.model.store;
  const gaps = store && store.size > 1 ? findGaps(store, TIMEFRAMES[timeframe]) : [];
  renderList('chart-stats', [
    ['Bars in store', store?.size ?? '—'],
    ['Ticks → new bar', handled.appended],
    ['Ticks → updated bar', handled.updated],
    ['Ticks → inserted in the past', handled.inserted],
    ['Ticks ignored', handled.ignored],
    ['Holes detected', store ? gaps.length : '—'],
    ['Missing bars', store ? gaps.reduce((n, g) => n + g.missing, 0) : '—'],
    ['Backfills after reconnect', backfills],
    ['DOM nodes in chart container', $('chart').querySelectorAll('*').length],
    ['Create/destroy cycles', lifecycleRuns],
  ]);
  $<HTMLButtonElement>('create').disabled = busy || chart !== null;
  $<HTMLButtonElement>('destroy').disabled = busy || chart === null;
  $<HTMLButtonElement>('recreate').disabled = busy;
  $<HTMLButtonElement>('disconnect').disabled = busy || !feed || !feed.connected;
  $<HTMLButtonElement>('reconnect').disabled = busy || !feed || feed.connected;
  $<HTMLButtonElement>('reload').disabled = busy || !chart;
}

// ---- chart + feed lifecycle ---------------------------------------------------------------------------

function makeFeed(): HarnessFeed {
  const api = params.get('api');
  const inner = source === 'mock' ? createMockFeed({ seed: 7 }) : createProxyFeed(api ? { baseUrl: api } : {});
  return withChaos(inner, chaosOptions());
}

function create(): void {
  if (chart) return;
  generation++;
  for (const key of Object.keys(handled) as UpdateResult[]) handled[key] = 0;
  backfills = 0;
  feed = makeFeed();
  chart = createChart($('chart'), { timeframe, title: `${SYMBOL} · ${source}`, timezoneOffsetMinutes: -new Date().getTimezoneOffset() });
  lifecycleRuns++;
  void load();
  renderStats();
}

function destroy(): void {
  generation++;
  unsubscribe();
  unsubscribe = () => {};
  unsubscribeLiq();
  unsubscribeLiq = () => {};
  feed?.destroy();
  feed = null;
  chart?.destroy();
  chart = null;
  setStatus('closed', 'no feed');
  renderStats();
}

async function load(): Promise<void> {
  const gen = ++generation;
  const f = feed;
  const c = chart;
  if (!f || !c) return;
  unsubscribe();
  setStatus('connecting', 'loading history');
  try {
    const bars = await f.history({ symbol: SYMBOL, timeframe, limit: 500 });
    if (gen !== generation) return;
    c.setData(bars, { timeframe });
  } catch (err) {
    if (gen !== generation) return;
    toast('History failed: ' + (err as Error).message, 'error');
  }
  let wasDown = false;
  unsubscribe = f.subscribe(SYMBOL, {
    onTick(tick) {
      if (gen !== generation) return;
      handled[c.pushTick(tick)]++;
    },
    onStatus(status) {
      if (gen !== generation) return;
      setStatus(status.state, status.detail ? `${status.state} · ${status.detail}` : status.state);
      if (status.state === 'reconnecting') wasDown = true;
      if (status.state === 'live' && wasDown) {
        wasDown = false;
        void backfill(gen);
        void loadLiquidations(); // the heat layer has the same hole as the candles
      }
    },
  });
  void loadLiquidations();
}

/** Liquidation events of the same (chaos-wrapped) feed on the chart's heat layer; the source is always named. */
async function loadLiquidations(): Promise<void> {
  const gen = generation;
  const f = feed;
  const c = chart;
  unsubscribeLiq();
  unsubscribeLiq = () => {};
  if (!f || !c) return;
  c.setHeat(null);
  liqSeen = 0;
  if (!liqOn) return;
  const toHeat = (e: LiquidationEvent) => ({ time: e.time, price: e.price, value: e.size, side: e.side === 'long' ? ('down' as const) : ('up' as const) });
  try {
    const { source: origin, events } = await f.liquidations(SYMBOL);
    if (gen !== generation || !liqOn) return;
    liqSeen = events.length;
    c.setHeat(events.map(toHeat), { label: 'Liquidations · ' + origin, unit: SYMBOL.split('/')[0] });
    unsubscribeLiq = f.onLiquidation(SYMBOL, (e) => {
      if (gen !== generation) return;
      liqSeen++;
      c.addHeat([toHeat(e)]);
    });
  } catch (err) {
    if (gen === generation) toast('Liquidations failed: ' + (err as Error).message, 'error');
  }
}

/** After a reconnect the stream does not replay what was missed: fetch the tail and merge it. */
async function backfill(gen: number): Promise<void> {
  const f = feed;
  const c = chart;
  const from = c?.model.store.lastTime;
  if (!f || !c || from === undefined) return;
  try {
    const bars = await f.history({ symbol: SYMBOL, timeframe, from: from - TIMEFRAMES[timeframe] * 5, limit: 500 });
    if (gen !== generation) return;
    const merged = c.mergeData(bars, 'backfill');
    backfills++;
    toast(`Reconnected: backfilled ${bars.length} bars (${merged} changed)`, 'ok');
  } catch (err) {
    if (gen === generation) toast('Backfill failed: ' + (err as Error).message, 'error');
  }
}

/**
 * Stress the lifecycle: 50 full create → feed → interact → destroy rounds, synchronously.
 * If destroy() leaked DOM nodes they would pile up in the container; listeners and frames are covered
 * by tests/host/destroy.test.ts, which can count them — a page cannot enumerate its own listeners.
 */
async function recreate50(): Promise<void> {
  if (busy) return;
  busy = true;
  destroy();
  renderStats();
  await new Promise((r) => requestAnimationFrame(r)); // let the "busy" state paint
  const container = $('chart');
  const seedFeed = createMockFeed({ seed: 7, autoStart: false });
  const bars = await seedFeed.history({ symbol: SYMBOL, timeframe, limit: 500 });
  seedFeed.destroy();
  const heap = () => (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
  const heapBefore = heap();
  const started = performance.now();
  let errors = 0;
  for (let i = 0; i < 50; i++) {
    try {
      const f = withChaos(createMockFeed({ seed: i + 1, autoStart: false }), { duplicateRate: 0.3, reorderRate: 0.3 });
      const c = createChart(container, { timeframe });
      c.on('crosshair', () => {});
      c.setData(bars, { timeframe });
      const stop = f.subscribe(SYMBOL, { onTick: (t) => c.pushTick(t) });
      c.pushTick({ time: bars[bars.length - 1].time + 1, price: bars[bars.length - 1].close });
      c.resize();
      stop();
      f.destroy();
      c.destroy();
      c.destroy(); // idempotent
      c.pushTick({ time: 0, price: 1 }); // inert after destroy
      lifecycleRuns++;
    } catch (err) {
      errors++;
      console.error(err);
    }
  }
  const ms = performance.now() - started;
  const left = container.querySelectorAll('*').length;
  const heapAfter = heap();
  const heapNote = heapBefore !== undefined && heapAfter !== undefined ? `, heap ${((heapAfter - heapBefore) / 1048576).toFixed(1)} MB` : '';
  busy = false;
  if (errors || left) toast(`Recreate ×50: ${errors} errors, ${left} DOM nodes left behind`, 'error');
  else toast(`Recreate ×50 in ${ms.toFixed(0)} ms: 0 DOM nodes left behind, 0 errors${heapNote}`, 'ok');
  create();
}

// ---- wiring -----------------------------------------------------------------------------------------

const listeners = new AbortController();
const on = <K extends keyof HTMLElementEventMap>(id: string, type: K, fn: (e: HTMLElementEventMap[K]) => void) =>
  $(id).addEventListener(type, fn, { signal: listeners.signal });

on('create', 'click', create);
on('destroy', 'click', destroy);
on('recreate', 'click', () => void recreate50());
on('disconnect', 'click', () => { feed?.disconnect(); renderStats(); });
on('reconnect', 'click', () => { feed?.reconnect(); renderStats(); });
on('reload', 'click', () => void load());
on('liq', 'click', () => {
  liqOn = !liqOn;
  $('liq').setAttribute('aria-pressed', String(liqOn));
  void loadLiquidations();
});
on('calm', 'click', () => {
  for (const key of SLIDERS) $<HTMLInputElement>(key).value = '0';
  feed?.set(chaosOptions());
  renderSliders();
});
for (const key of SLIDERS) {
  on(key, 'input', () => {
    feed?.set(chaosOptions());
    renderSliders();
  });
}

function pressOnly(groupId: string, pressed: HTMLElement): void {
  $(groupId).querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === pressed)));
}

$('source').querySelectorAll<HTMLButtonElement>('button').forEach((button) => {
  button.setAttribute('aria-pressed', String(button.dataset.source === source));
  button.addEventListener('click', () => {
    if (busy || button.dataset.source === source) return;
    source = button.dataset.source as typeof source;
    pressOnly('source', button);
    destroy();
    create();
  }, { signal: listeners.signal });
});

for (const tf of HARNESS_TIMEFRAMES) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = tf;
  button.setAttribute('aria-pressed', String(tf === timeframe));
  button.addEventListener('click', () => {
    if (busy || tf === timeframe) return;
    timeframe = tf;
    pressOnly('timeframes', button);
    if (chart) void load();
  }, { signal: listeners.signal });
  $('timeframes').appendChild(button);
}

const statsTimer = setInterval(renderStats, 500);
window.addEventListener('pagehide', () => {
  clearInterval(statsTimer);
  listeners.abort();
  destroy();
}, { once: true });

renderSliders();
create();
