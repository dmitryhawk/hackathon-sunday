/**
 * Getting data OUT of the chart: per-bar rows with derived fields (for a spreadsheet or a model)
 * and a compact summary of a range (for an AI agent, a log, or a screen reader).
 *
 * Pure functions: the same code answers "what is on screen?" in a browser and in a headless script.
 */
import { findGaps } from './bar-store.ts';
import type { BarStore } from './bar-store.ts';
import { timeAtPrice } from './profile.ts';
import { civilFromUnix } from './time-format.ts';

/** Every column a row can have. Callers pick a subset; order in the output follows their list. */
export const EXPORT_FIELDS = [
  'time', // UNIX seconds, bar open
  'datetime', // ISO-8601 UTC
  'open',
  'high',
  'low',
  'close',
  'volume',
  'direction', // bull | bear | doji
  'range', // high - low
  'body', // |close - open|
  'upper_wick',
  'lower_wick',
  'change', // close - previous close
  'change_pct', // % vs previous close
  'source', // history | live | backfill — how trustworthy the bar is
  'missing_before', // bars missing between this bar and the previous one
] as const;

export type ExportField = (typeof EXPORT_FIELDS)[number];
export type ExportRow = Partial<Record<ExportField, number | string>>;

export const DEFAULT_EXPORT_FIELDS: ExportField[] = ['datetime', 'open', 'high', 'low', 'close', 'direction', 'range', 'change_pct'];

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

export function isoUTC(time: number): string {
  const c = civilFromUnix(time);
  return `${pad(c.year, 4)}-${pad(c.month)}-${pad(c.day)}T${pad(c.hour)}:${pad(c.minute)}:${pad(c.second)}Z`;
}

/** Floating-point noise (0.1 + 0.2) has no place in an export: round derived values to 10 significant decimals. */
const clean = (v: number): number => Number(v.toFixed(10));

/** Rows for bars [from, to] (inclusive, clamped) with the requested fields. */
export function exportRows(
  store: BarStore,
  from: number,
  to: number,
  stepSeconds: number,
  fields: readonly ExportField[] = DEFAULT_EXPORT_FIELDS,
): ExportRow[] {
  const a = Math.max(0, Math.floor(from));
  const b = Math.min(store.size - 1, Math.floor(to));
  const rows: ExportRow[] = [];
  for (let i = a; i <= b; i++) {
    const o = store.open(i);
    const h = store.high(i);
    const l = store.low(i);
    const c = store.close(i);
    const prev = i > 0 ? store.close(i - 1) : NaN;
    const row: ExportRow = {};
    for (const f of fields) {
      switch (f) {
        case 'time':
          row.time = store.time(i);
          break;
        case 'datetime':
          row.datetime = isoUTC(store.time(i));
          break;
        case 'open':
          row.open = o;
          break;
        case 'high':
          row.high = h;
          break;
        case 'low':
          row.low = l;
          break;
        case 'close':
          row.close = c;
          break;
        case 'volume':
          row.volume = store.volume(i);
          break;
        case 'direction':
          row.direction = c > o ? 'bull' : c < o ? 'bear' : 'doji';
          break;
        case 'range':
          row.range = clean(h - l);
          break;
        case 'body':
          row.body = clean(Math.abs(c - o));
          break;
        case 'upper_wick':
          row.upper_wick = clean(h - Math.max(o, c));
          break;
        case 'lower_wick':
          row.lower_wick = clean(Math.min(o, c) - l);
          break;
        case 'change':
          row.change = Number.isFinite(prev) ? clean(c - prev) : '';
          break;
        case 'change_pct':
          row.change_pct = Number.isFinite(prev) && prev !== 0 ? Number((((c - prev) / prev) * 100).toFixed(4)) : '';
          break;
        case 'source':
          row.source = store.source(i);
          break;
        case 'missing_before':
          row.missing_before = i > 0 ? Math.max(0, Math.round((store.time(i) - store.time(i - 1)) / stepSeconds) - 1) : 0;
          break;
      }
    }
    rows.push(row);
  }
  return rows;
}

/** RFC 4180 CSV. Values that could be read as a formula by a spreadsheet are neutralised. */
export function toCSV(rows: readonly ExportRow[], fields: readonly ExportField[]): string {
  const cell = (v: number | string | undefined): string => {
    if (v === undefined) return '';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
    let s = v;
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [fields.join(',')];
  for (const row of rows) lines.push(fields.map((f) => cell(row[f])).join(','));
  return lines.join('\r\n') + '\r\n';
}

/** A machine-readable description of a range: what a trader would say about it at a glance. */
export interface RangeSummary {
  bars: number;
  from: string;
  to: string;
  barSeconds: number;
  open: number;
  close: number;
  change: number;
  changePct: number;
  high: { price: number; at: string };
  low: { price: number; at: string };
  /** Share of bars that closed above their open. */
  bullShare: number;
  averageRange: number;
  /** Largest single-bar range and when. */
  widestBar: { range: number; at: string };
  /** Where price spent the most time, and the band holding 70% of the time. */
  pointOfControl: number;
  valueArea: { low: number; high: number };
  /** Data quality: holes and bars not yet confirmed by history. */
  missingIntervals: { from: string; to: string; bars: number }[];
  unconfirmedBars: number;
}

export function summarizeRange(store: BarStore, from: number, to: number, stepSeconds: number, sessionGapSeconds = 0): RangeSummary | null {
  const a = Math.max(0, Math.floor(from));
  const b = Math.min(store.size - 1, Math.floor(to));
  if (b < a) return null;
  let hi = -Infinity;
  let hiAt = a;
  let lo = Infinity;
  let loAt = a;
  let bulls = 0;
  let rangeSum = 0;
  let widest = 0;
  let widestAt = a;
  let unconfirmed = 0;
  for (let i = a; i <= b; i++) {
    const h = store.high(i);
    const l = store.low(i);
    if (h > hi) {
      hi = h;
      hiAt = i;
    }
    if (l < lo) {
      lo = l;
      loAt = i;
    }
    if (store.close(i) > store.open(i)) bulls++;
    rangeSum += h - l;
    if (h - l > widest) {
      widest = h - l;
      widestAt = i;
    }
    if (store.source(i) === 'live') unconfirmed++;
  }
  const n = b - a + 1;
  const open = store.open(a);
  const close = store.close(b);
  const bins = 60;
  const profile = hi > lo ? timeAtPrice(store, a, b, lo, hi, bins) : null;
  const level = (bin: number): number => clean(lo + ((bin + 0.5) / bins) * (hi - lo));
  return {
    bars: n,
    from: isoUTC(store.time(a)),
    to: isoUTC(store.time(b)),
    barSeconds: stepSeconds,
    open,
    close,
    change: clean(close - open),
    changePct: open !== 0 ? Number((((close - open) / open) * 100).toFixed(4)) : 0,
    high: { price: hi, at: isoUTC(store.time(hiAt)) },
    low: { price: lo, at: isoUTC(store.time(loAt)) },
    bullShare: Number((bulls / n).toFixed(4)),
    averageRange: clean(rangeSum / n),
    widestBar: { range: clean(widest), at: isoUTC(store.time(widestAt)) },
    pointOfControl: profile ? level(profile.poc) : close,
    valueArea: profile ? { low: level(profile.valueLow), high: level(profile.valueHigh) } : { low: lo, high: hi },
    missingIntervals: findGaps(store, stepSeconds, a, b, sessionGapSeconds).map((g) => ({
      from: isoUTC(g.from),
      to: isoUTC(g.to),
      bars: g.missing,
    })),
    unconfirmedBars: unconfirmed,
  };
}
