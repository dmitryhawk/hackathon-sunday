/**
 * Demo glue: wires a Feed to the chart. Everything here uses only the public API —
 * this file is what an integrator would write.
 */
import { createChart, TIMEFRAMES } from '../src/index.ts';
import type { Timeframe } from '../src/index.ts';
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
let generation = 0; // guards against responses that arrive after the user switched symbol/timeframe
let loadingOlder = false;
let noMoreHistory = false;
let lastTickAt = 0;

function toast(message: string, kind: 'warn' | 'error' = 'warn'): void {
  const el = document.createElement('div');
  el.className = 'toast' + (kind === 'error' ? ' error' : '');
  el.textContent = message;
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

function setStatus(state: string, text: string): void {
  $('status').dataset.state = state;
  $('status-text').textContent = text;
}

async function load(): Promise<void> {
  const gen = ++generation;
  unsubscribe();
  noMoreHistory = false;
  chart.setTitle(symbol);
  setStatus('connecting', 'loading history');
  try {
    const bars = await feed.history({ symbol, timeframe, limit: 1000 });
    if (gen !== generation) return;
    chart.setData(bars, { timeframe });
  } catch (err) {
    if (gen !== generation) return;
    toast('History failed: ' + (err as Error).message, 'error');
  }

  let wasDown = false;
  unsubscribe = feed.subscribe(symbol, {
    onTick(tick) {
      if (gen !== generation) return;
      lastTickAt = Date.now();
      chart.pushTick(tick);
    },
    onStatus(status) {
      if (gen !== generation) return;
      setStatus(status.state, status.detail ? status.state + ' · ' + status.detail : status.state);
      if (status.state === 'reconnecting') wasDown = true;
      if (status.state === 'live' && wasDown) {
        wasDown = false;
        void backfill(gen); // the stream does not replay what we missed: close the hole from history
      }
    },
  });
}

/** Re-fetch the tail: closes holes after a reconnect and replaces tick-built bars with authoritative ones. */
async function backfill(gen: number): Promise<void> {
  const from = chart.model.store.lastTime;
  if (from === undefined) return;
  try {
    const bars = await feed.history({ symbol, timeframe, from: from - TIMEFRAMES[timeframe] * 5, limit: 500 });
    if (gen === generation && bars.length) chart.mergeData(bars, 'backfill');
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
  } catch (err) {
    toast('Older history failed: ' + (err as Error).message, 'error');
  } finally {
    loadingOlder = false;
  }
}

chart.on('visibleRange', (range) => {
  if (range && range.barsBefore < 120) void loadOlder();
  $('live').style.visibility = range && !range.atLiveEdge ? 'visible' : 'hidden';
});

// Authoritative bars lag ~1–2 minutes behind ticks: periodically sync the tail from history.
const syncTimer = setInterval(() => void backfill(generation), 60_000);
// "Seconds since the last tick" — a stale feed must be visible, not silent.
const ageTimer = setInterval(() => {
  if ($('status').dataset.state !== 'live' || !lastTickAt) return;
  const age = Math.round((Date.now() - lastTickAt) / 1000);
  $('status-text').textContent = age <= 3 ? 'live' : 'live · last tick ' + age + 's ago';
}, 1000);

// ---- toolbar
const tfBox = $('timeframes');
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
  feed.destroy();
  chart.destroy();
});

void load();
