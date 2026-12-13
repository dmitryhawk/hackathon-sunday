/**
 * ChartModel — all chart state and behaviour, with zero platform dependencies.
 *
 * It owns: the bar store, the viewport (two numbers), the plot size, the crosshair position.
 * It exposes: intent methods (setData, applyTick, panBy, zoomAt, …) and two scene builders.
 * It does not know about canvas, DOM events, timers or the network — a host feeds it inputs
 * and asks for scenes when `mainDirty` / `overlayDirty` are set.
 *
 * Two scenes instead of one: the main scene (grid, candles, axes) changes on data/pan/zoom;
 * the overlay (crosshair, legend) changes on every pointer move. Keeping them apart means
 * hovering never re-draws candles.
 */
import { BarStore, findGaps } from './bar-store.ts';
import { DEFAULT_EXPORT_FIELDS, exportRows, summarizeRange, toCSV } from './export.ts';
import type { ExportField, ExportRow, RangeSummary } from './export.ts';
import { bollinger, ema, macd, rsi, sma } from './indicators.ts';
import { timeAtPrice } from './profile.ts';
import type { HeatPoint, PriceProfile } from './profile.ts';
import { Replay } from './replay.ts';
import type { ReplayOptions } from './replay.ts';
import type { Gap } from './bar-store.ts';
import {
  clamp,
  clampViewport,
  indexToX,
  padRange,
  panBy,
  priceTicks,
  priceToY,
  timeTicks,
  visibleRange,
  xToIndex,
  yToPrice,
  zoomAt,
} from './scales.ts';
import type { IndexRange, PriceRange, Viewport } from './scales.ts';
import { SceneBuilder } from './scene.ts';
import type { Scene } from './scene.ts';
import { DARK_THEME } from './theme.ts';
import type { Theme } from './theme.ts';
import { autoDecimals, formatClock, formatDay, formatFull, formatMonth, formatPrice } from './time-format.ts';
import { TIMEFRAMES } from './types.ts';
import type { Bar, BarSource, Tick, Timeframe, UpdateResult, UTCSeconds } from './types.ts';

export interface ChartModelOptions {
  timeframe?: Timeframe;
  theme?: Partial<Theme>;
  /** Empty space (in bars) kept to the right of the last bar when following live data. */
  rightMarginBars?: number;
  /** Initial pixels per bar. */
  barSpacing?: number;
  /** Display timezone as an offset from UTC, minutes. Default 0 (UTC). */
  timezoneOffsetMinutes?: number;
  /** Decimals for price labels. Default: derived from the price level. */
  pricePrecision?: number;
  /** Cap on stored bars (oldest dropped first). */
  maxBars?: number;
  /** Text shown top-left before the OHLC legend, e.g. "BTC/USD". */
  title?: string;
  /** Candles (default), a line through the closes, or the same line with a filled area. */
  seriesType?: SeriesType;
  /**
   * Gaps longer than this many seconds are treated as normal market closures (weekends, nights)
   * and are not flagged. 0 = every missing interval is flagged (right for 24/7 markets).
   */
  sessionGapSeconds?: number;
}

export interface Layout {
  width: number;
  height: number;
  plotWidth: number;
  plotHeight: number;
  axisWidth: number;
  axisHeight: number;
  /** y where the time axis starts. Equals plotHeight when there are no indicator panes. */
  chartBottom: number;
  /** Indicator panes stacked between the price plot and the time axis (top to bottom). */
  panes: { top: number; height: number }[];
}

export interface CrosshairInfo {
  index: number;
  time: UTCSeconds;
  price: number;
  bar: Bar;
  x: number;
  y: number;
}

export interface VisibleRangeInfo {
  fromIndex: number;
  toIndex: number;
  from: UTCSeconds;
  to: UTCSeconds;
  /** Bars that exist to the left of the view — when this gets small, load more history. */
  barsBefore: number;
  /** True when the newest bar is on screen (the chart is following live data). */
  atLiveEdge: boolean;
}

/**
 * A measurement between two points. Anchored to TIME and PRICE, not pixels, so it stays put through
 * pan, zoom, resize and timeframe switches. `live` is reserved (always false): nothing moves on its own.
 */
export interface Measurement {
  id: number;
  fromTime: UTCSeconds;
  fromPrice: number;
  toTime: UTCSeconds;
  toPrice: number;
  live: boolean;
}

export interface MeasurementStats {
  change: number;
  changePct: number;
  bars: number;
  seconds: number;
}

/** A price overlay computed from closes and drawn on the main scale. */
export type IndicatorSpec =
  | { type: 'sma' | 'ema'; period: number; color?: string }
  | { type: 'bollinger'; period: number; multiplier?: number; color?: string }
  // Oscillators live on their own scale, so each gets a pane under the price chart:
  | { type: 'rsi'; period?: number; color?: string }
  | { type: 'macd'; fast?: number; slow?: number; signal?: number; color?: string };

export interface IndicatorInfo {
  label: string;
  color: string;
  /** Values at the newest bar on screen (one for sma/ema; middle, upper, lower for bollinger). */
  values: number[];
}

const INDICATOR_COLORS = ['#e3b341', '#d2a8ff', '#56d4dd', '#f0883e', '#7ee787'];

/** Which drawing a drag or a click creates. */
export type DrawTool = 'level' | 'trend' | 'zone';

/**
 * Something the user drew. Anchored to time and price like measurements, so it stays on its bars.
 * - level: a horizontal price line (only `fromPrice` matters); shows the live distance to the last price
 * - trend: a straight segment between two points
 * - zone:  a rectangle between two points
 */
export interface Drawing {
  id: number;
  type: DrawTool;
  fromTime: UTCSeconds;
  fromPrice: number;
  toTime: UTCSeconds;
  toPrice: number;
}

/** How the main series is drawn. The data is always OHLC bars; line and area use the close. */
export type SeriesType = 'candles' | 'line' | 'area';

/**
 * A mark attached to a bar: a trade, a signal, an event. Anchored to time (and optionally a price),
 * so it follows its bar through pan, zoom and timeframe changes.
 */
export interface Marker {
  time: UTCSeconds;
  /** 'above' / 'below' the bar (default 'above'), or at an exact `price`. */
  position?: 'above' | 'below' | 'price';
  price?: number;
  shape?: 'arrowUp' | 'arrowDown' | 'circle' | 'square';
  color?: string;
  /** Short label drawn next to the mark. */
  text?: string;
  /** Longer text shown while the crosshair is on the mark's bar. */
  tooltip?: string;
  id?: string;
}

/** One comparison line as the caller supplies it. */
export interface CompareInput {
  /** Stable identifier, usually the symbol. */
  id: string;
  /** Legend text. Defaults to `id`. */
  label?: string;
  color?: string;
  bars: readonly Bar[];
}

export interface CompareInfo {
  id: string;
  label: string;
  color: string;
  /** % change since the anchor at the newest bar on screen (null when the series has no data there). */
  changePct: number | null;
}

const COMPARE_COLORS = ['#58a6ff', '#d2a8ff', '#f0883e', '#e3b341', '#56d4dd'];

export interface ChartDescription extends RangeSummary {
  symbol: string;
  timeframe: Timeframe;
  /** live = newest bar on screen; history = scrolled back; replay = future is hidden. */
  mode: 'live' | 'history' | 'replay';
  /** Totals of the heat layer over the range (e.g. liquidated size by side). */
  heat?: { label: string; unit: string; up: number; down: number; other: number };
}

const AXIS_HEIGHT = 26;
const MAX_PANES = 3;
/** The price plot never gets smaller than this because of panes. */
const MIN_PLOT_WITH_PANES = 140;
const MIN_AXIS_WIDTH = 56;

export class ChartModel {
  readonly store: BarStore;

  timeframe: Timeframe;
  theme: Theme;
  title: string;

  width = 0;
  height = 0;
  pixelRatio = 1;

  mainDirty = true;
  overlayDirty = true;

  private vp: Viewport;
  private readonly rightMargin: number;
  private readonly initialSpacing: number;
  private tzOffset: number;
  private precision: number | undefined;
  private sessionGap: number;

  private axisWidth = MIN_AXIS_WIDTH;
  private priceRange: PriceRange = { min: 0, max: 1 };
  /** Set while the user has taken over the price scale; null = auto-fit to the visible bars. */
  private manualRange: PriceRange | null = null;
  private crosshair: { x: number; y: number } | null = null;

  private replay: Replay | null = null;

  private profileOn = false;
  private profileBins = new Float64Array(256);
  private profile: PriceProfile | null = null;

  /**
   * Comparison overlays. Each line is REBASED onto the main price scale at one explicit anchor bar:
   * y = mainClose(anchor) × otherClose(t) / otherClose(anchor). The anchor is a point in time the
   * user sets, so the picture does not change when the chart is scrolled.
   */
  private compare: { id: string; label: string; color: string; store: BarStore; y: Float64Array; pct: number | null }[] = [];
  private anchorTime: UTCSeconds | null = null;
  private compareFrom = 0;
  private compareCount = 0;
  private mainPct: number | null = null;

  private seriesKind: SeriesType = 'candles';
  private areaPoints = new Float32Array(256);
  /** Markers sorted by time. */
  private markers: Marker[] = [];

  private indicators: {
    spec: IndicatorSpec;
    label: string;
    color: string;
    lines: Float64Array[];
    version: number;
    source: BarStore | null;
    /** True for oscillators: drawn in a pane of their own, not over the price. */
    pane: boolean;
  }[] = [];
  /** Value range of each pane as drawn in the last frame (for the crosshair label). */
  private paneRanges: PriceRange[] = [];

  private drawings: Drawing[] = [];
  private drawDraft: Drawing | null = null;
  private nextDrawingId = 1;

  private measures: Measurement[] = [];
  private draft: Measurement | null = null;
  private nextMeasureId = 1;

  /** Heat layer points, sorted by time. */
  private heat: HeatPoint[] = [];
  private heatLabel = '';
  private heatUnit = '';
  private readonly heatCells = new Map<number, number>();

  private readonly mainBuilder = new SceneBuilder();
  private readonly overlayBuilder = new SceneBuilder();

  constructor(options: ChartModelOptions = {}) {
    this.store = new BarStore({ maxBars: options.maxBars });
    this.timeframe = isTimeframe(options.timeframe) ? options.timeframe : '1m';
    this.theme = { ...DARK_THEME, ...options.theme };
    this.title = options.title ?? '';
    if (isSeriesType(options.seriesType)) this.seriesKind = options.seriesType;
    this.rightMargin = options.rightMarginBars ?? 6;
    this.initialSpacing = options.barSpacing ?? 8;
    this.tzOffset = Number.isFinite(options.timezoneOffsetMinutes) ? (options.timezoneOffsetMinutes as number) : 0;
    this.precision = options.pricePrecision;
    this.sessionGap = options.sessionGapSeconds ?? 0;
    this.vp = { spacing: this.initialSpacing, right: 0 };
  }

  /**
   * The series being displayed: the full store, or — during replay — the replay's own store that
   * only contains what "has happened so far". Everything visual reads from here; live updates
   * always go to `store`, so nothing is lost while the user is replaying history.
   */
  get data(): BarStore {
    return this.replay ? this.replay.out : this.store;
  }

  // ------------------------------------------------------------- geometry

  get barSeconds(): number {
    return TIMEFRAMES[this.timeframe];
  }

  layout(): Layout {
    const axisWidth = Math.min(this.axisWidth, Math.max(0, this.width - 40));
    const axisHeight = Math.min(AXIS_HEIGHT, Math.max(0, this.height - 20));
    const chartBottom = Math.max(0, this.height - axisHeight);
    // Panes take a fixed share each; if that would squeeze the price plot below a usable height,
    // show fewer panes rather than a chart nobody can read.
    let count = 0;
    for (const ind of this.indicators) if (ind.pane) count++;
    count = Math.min(count, MAX_PANES);
    const paneHeight = Math.round(clamp(chartBottom * 0.2, 56, 150));
    while (count > 0 && chartBottom - count * paneHeight < MIN_PLOT_WITH_PANES) count--;
    const plotHeight = chartBottom - count * paneHeight;
    const panes: { top: number; height: number }[] = [];
    for (let k = 0; k < count; k++) panes.push({ top: plotHeight + k * paneHeight, height: paneHeight });
    return {
      width: this.width,
      height: this.height,
      plotWidth: Math.max(0, this.width - axisWidth),
      plotHeight,
      axisWidth,
      axisHeight,
      chartBottom,
      panes,
    };
  }

  /** Called by the host on mount and on every container resize. The right edge stays anchored. */
  setSize(width: number, height: number, pixelRatio = 1): void {
    if (!Number.isFinite(width) || !Number.isFinite(height)) return; // a bad measurement must not wipe the layout
    if (!(pixelRatio > 0) || !Number.isFinite(pixelRatio)) pixelRatio = this.pixelRatio;
    width = Math.max(0, Math.floor(width));
    height = Math.max(0, Math.floor(height));
    if (width === this.width && height === this.height && pixelRatio === this.pixelRatio) return;
    this.width = width;
    this.height = height;
    this.pixelRatio = pixelRatio > 0 ? pixelRatio : 1;
    this.setViewport(this.vp);
  }

  // ----------------------------------------------------------------- data

  /**
   * Replace the series. With `timeframe` this is a timeframe switch: the moment that was in the
   * centre of the screen stays in the centre, so the user does not lose their place.
   */
  setData(bars: readonly Bar[], options: { timeframe?: Timeframe; keepPosition?: boolean } = {}): void {
    this.replay = null;
    const hadData = this.data.size > 0;
    const keep = hadData && (options.keepPosition ?? options.timeframe !== undefined);
    const { plotWidth } = this.layout();
    const wasLive = this.isAtLiveEdge();
    const centreTime = keep ? this.timeAtX(plotWidth / 2) : undefined;

    if (isTimeframe(options.timeframe)) this.timeframe = options.timeframe;
    // A new series (not a timeframe switch of the same one) has its own price level: measurements
    // anchored to the old prices would be drawn off-scale, so they go.
    if (options.timeframe === undefined && !options.keepPosition) {
      this.measures = [];
      this.drawings = [];
    }
    this.data.setAll(this.aligned(bars), 'history');
    this.axisWidth = MIN_AXIS_WIDTH;
    this.manualRange = null; // a new symbol/timeframe has a new price level
    // Comparison lines were built for the previous series/timeframe: empty them until the caller sends
    // matching bars, and forget last frame's percentages instead of reporting stale ones.
    for (const c of this.compare) {
      c.store.clear();
      c.pct = null;
    }
    this.mainPct = null;
    this.compareCount = 0;

    if (keep && !wasLive && centreTime !== undefined && this.data.size > 0) {
      const index = this.data.lowerBound(centreTime);
      this.setViewport({ spacing: this.vp.spacing, right: index + plotWidth / 2 / this.vp.spacing });
    } else {
      this.setViewport({ spacing: hadData ? this.vp.spacing : this.initialSpacing, right: this.liveRight() });
    }
    this.invalidate();
  }

  /** Merge more bars (older history, a backfill after reconnect, corrections). The view does not jump. */
  mergeBars(bars: readonly Bar[], source: BarSource = 'history'): number {
    let accepted = 0;
    this.mutate(() => {
      accepted = this.store.merge(this.aligned(bars), source);
    });
    return accepted;
  }

  /** Apply one complete (or in-progress) bar from a feed that already aggregates. */
  applyBar(bar: Bar, source: BarSource = 'live'): UpdateResult {
    let result: UpdateResult = 'ignored';
    this.mutate(() => {
      result = this.store.upsert(this.aligned([bar])[0], source);
    });
    return result;
  }

  /** Apply one raw price tick; candles of the current timeframe are built here. */
  applyTick(tick: Tick): UpdateResult {
    let result: UpdateResult = 'ignored';
    this.mutate(() => {
      result = this.store.applyTick(tick, this.barSeconds);
    });
    return result;
  }

  /**
   * Snap bar open times to the timeframe grid. Ticks are always bucketed on that grid, so a history
   * bar stamped 17 s late would otherwise sit next to — not under — the candle built from ticks.
   */
  private aligned(bars: readonly Bar[]): readonly Bar[] {
    if (!Array.isArray(bars)) return [];
    const step = this.barSeconds;
    let out: Bar[] | null = null;
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      if (!bar || !Number.isFinite(bar.time) || bar.time % step === 0) {
        if (out) out.push(bar);
        continue;
      }
      if (!out) out = bars.slice(0, i); // copy only when something actually needs fixing
      out.push({ ...bar, time: Math.floor(bar.time / step) * step });
    }
    return out ?? bars;
  }

  clear(): void {
    this.replay = null;
    this.store.clear();
    for (const c of this.compare) c.store.clear();
    this.mainPct = null;
    this.compareCount = 0;
    this.invalidate();
  }

  /**
   * Run a store mutation and keep the picture stable:
   * - at the live edge the view follows the newest bar (distance to the right edge is preserved);
   * - scrolled back into history, the bar under the right edge stays where it is even if bars
   *   were inserted before it (older history, out-of-order data) — no layout jump.
   */
  private mutate(change: () => void, target: BarStore = this.store): void {
    if (target !== this.data) {
      change(); // the main store keeps collecting live data behind a replay; the picture must not move
      return;
    }
    const store = target;
    const sizeBefore = store.size;
    const versionBefore = store.version;
    const atLive = this.isAtLiveEdge();
    const anchorIndex = sizeBefore ? clamp(Math.round(this.vp.right), 0, sizeBefore - 1) : 0;
    const anchorTime = sizeBefore ? store.time(anchorIndex) : undefined;
    const anchorOffset = this.vp.right - anchorIndex;

    change();
    if (store.version === versionBefore) return;

    if (sizeBefore === 0) {
      this.setViewport({ spacing: this.vp.spacing, right: this.liveRight() });
    } else if (atLive) {
      this.setViewport({ spacing: this.vp.spacing, right: this.vp.right + (store.size - sizeBefore) });
    } else if (anchorTime !== undefined && (store.size !== sizeBefore || store.time(Math.min(anchorIndex, store.size - 1)) !== anchorTime)) {
      // Indexes shifted (bars inserted before the view, or the oldest ones trimmed at maxBars): follow the bar, not the index.
      this.setViewport({ spacing: this.vp.spacing, right: store.lowerBound(anchorTime) + anchorOffset });
    }
    this.invalidate();
  }

  // --------------------------------------------------------- series type

  get seriesType(): SeriesType {
    return this.seriesKind;
  }

  /** Switch between candles, line and area. Data, viewport and every layer stay as they are. */
  setSeriesType(type: SeriesType): void {
    if (!isSeriesType(type) || type === this.seriesKind) return;
    this.seriesKind = type;
    this.invalidate();
  }

  // -------------------------------------------------------------- markers

  /** Replace all markers (null / [] removes them). Invalid entries are dropped, not thrown on. */
  setMarkers(markers: readonly Marker[] | null): void {
    // Copies, so a caller mutating its own objects later cannot change the chart behind its back;
    // and the same cap as addMarkers (the newest are kept).
    const list = Array.isArray(markers) ? markers.filter(isMarker).map((m) => ({ ...m })).sort((a, b) => a.time - b.time) : [];
    this.markers = list.length > 5000 ? list.slice(list.length - 5000) : list;
    this.invalidate();
  }

  /** Add markers, keeping time order. A marker with an `id` that already exists replaces the old one. */
  addMarkers(markers: readonly Marker[]): void {
    if (!Array.isArray(markers)) return;
    let changed = false;
    for (const m of markers) {
      if (!isMarker(m)) continue;
      if (m.id !== undefined) {
        const old = this.markers.findIndex((x) => x.id === m.id);
        if (old >= 0) this.markers.splice(old, 1);
      }
      let i = this.markers.length;
      while (i > 0 && this.markers[i - 1].time > m.time) i--;
      this.markers.splice(i, 0, { ...m });
      changed = true;
    }
    if (this.markers.length > 5000) this.markers.splice(0, this.markers.length - 5000);
    if (changed) this.invalidate();
  }

  getMarkers(): Marker[] {
    return this.markers.map((m) => ({ ...m }));
  }

  /** Markers attached to one bar (respecting replay: nothing from the hidden future). */
  markersAt(index: number): Marker[] {
    const data = this.data;
    if (index < 0 || index >= data.size || !this.markers.length) return [];
    const from = data.time(index);
    const to = index + 1 < data.size ? data.time(index + 1) : from + this.barSeconds;
    const limit = this.replay ? Math.min(to, this.replay.time) : to;
    const out: Marker[] = [];
    for (let i = this.firstMarkerAt(from); i < this.markers.length && this.markers[i].time < limit; i++) out.push(this.markers[i]);
    return out;
  }

  private firstMarkerAt(time: UTCSeconds): number {
    let lo = 0;
    let hi = this.markers.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.markers[mid].time < time) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private drawMarkers(b: SceneBuilder, range: IndexRange, plotWidth: number, plotHeight: number): void {
    const markers = this.markers;
    if (!markers.length) return;
    const data = this.data;
    const th = this.theme;
    const step = this.barSeconds;
    const pr = this.priceRange;
    const end = Math.min(data.time(range.to) + step, this.replay ? this.replay.time : Infinity);
    const size = clamp(this.vp.spacing * 0.9, 7, 12);
    const half = size / 2;
    // several marks on one bar stack outwards instead of covering each other
    const stacked = new Map<number, number>();
    for (let i = this.firstMarkerAt(data.time(range.from)); i < markers.length && markers[i].time < end; i++) {
      const m = markers[i];
      let index = data.lowerBound(Math.floor(m.time / step) * step);
      if (index >= data.size || data.time(index) > m.time) index--;
      if (index < range.from || index > range.to) continue;
      const position = m.position === 'price' && Number.isFinite(m.price) ? 'price' : m.position === 'below' ? 'below' : 'above';
      const shape = m.shape ?? (position === 'below' ? 'arrowUp' : position === 'above' ? 'arrowDown' : 'circle');
      const color = m.color ?? (shape === 'arrowUp' ? th.up : shape === 'arrowDown' ? th.down : th.provisional);
      const x = indexToX(this.vp, plotWidth, index);
      const key = index * 3 + (position === 'above' ? 0 : position === 'below' ? 1 : 2);
      const level = stacked.get(key) ?? 0;
      stacked.set(key, level + 1);
      const gap = 6 + level * (size + (m.text ? 15 : 4));
      // In a line/area chart there is no wick to stand clear of: hang the mark on the close.
      const top = this.seriesKind === 'candles' ? data.high(index) : data.close(index);
      const bottom = this.seriesKind === 'candles' ? data.low(index) : data.close(index);
      const y =
        position === 'price'
          ? priceToY(pr, plotHeight, m.price as number)
          : position === 'above'
            ? priceToY(pr, plotHeight, top) - gap - half
            : priceToY(pr, plotHeight, bottom) + gap + half;
      if (y < -size || y > plotHeight + size) continue;
      if (shape === 'square') {
        b.rects(color).push(x - half, y - half, size, size);
      } else if (shape === 'circle') {
        const pts = new Float32Array(24);
        for (let k = 0; k < 12; k++) {
          const a = (k / 12) * Math.PI * 2;
          pts[k * 2] = x + Math.cos(a) * half;
          pts[k * 2 + 1] = y + Math.sin(a) * half;
        }
        b.polygon(color, pts, 12);
      } else {
        const up = shape === 'arrowUp';
        const pts = new Float32Array(6);
        pts[0] = x;
        pts[1] = up ? y - half : y + half;
        pts[2] = x - half;
        pts[3] = up ? y + half : y - half;
        pts[4] = x + half;
        pts[5] = pts[3];
        b.polygon(color, pts, 3);
      }
      if (m.text && this.vp.spacing >= 2) {
        const above = position !== 'below';
        b.text(m.text, x, above ? y - half - 8 : y + half + 8, color, { align: 'center', size: 10, bold: true });
      }
    }
  }

  /** Line through the closes; with 'area' also a fill down to the bottom of the plot. */
  private drawLineSeries(b: SceneBuilder, range: IndexRange, plotWidth: number, plotHeight: number): void {
    const data = this.data;
    const th = this.theme;
    const pr = this.priceRange;
    const n = range.to - range.from + 1;
    if (this.seriesKind === 'area' && n >= 2) {
      const needed = (n + 2) * 2;
      if (this.areaPoints.length < needed) this.areaPoints = new Float32Array(needed * 2);
      const pts = this.areaPoints;
      for (let i = 0; i < n; i++) {
        pts[i * 2] = indexToX(this.vp, plotWidth, range.from + i);
        pts[i * 2 + 1] = priceToY(pr, plotHeight, data.close(range.from + i));
      }
      pts[n * 2] = pts[(n - 1) * 2];
      pts[n * 2 + 1] = plotHeight;
      pts[n * 2 + 2] = pts[0];
      pts[n * 2 + 3] = plotHeight;
      b.polygon(th.areaFill, pts, n + 2);
    }
    const line = b.lines(th.line, 1.8);
    let px = indexToX(this.vp, plotWidth, range.from);
    let py = priceToY(pr, plotHeight, data.close(range.from));
    if (n === 1) line.push(px - 2, py, px + 2, py); // a single point is still something to look at
    for (let i = range.from + 1; i <= range.to; i++) {
      const x = indexToX(this.vp, plotWidth, i);
      const y = priceToY(pr, plotHeight, data.close(i));
      line.push(px, py, x, y);
      px = x;
      py = y;
    }
  }

  /** Drop every series and layer the model holds (called by the host on destroy). */
  dispose(): void {
    this.indicators = [];
    this.markers = [];
    this.drawings = [];
    this.drawDraft = null;
    this.replay = null;
    this.store.clear();
    this.compare = [];
    this.anchorTime = null;
    this.heat = [];
    this.heatCells.clear();
    this.measures = [];
    this.draft = null;
    this.profile = null;
  }

  // --------------------------------------------------------------- layers

  /** Toggle the time-at-price profile of the visible range (POC + value area). */
  setProfile(enabled: boolean): void {
    if (this.profileOn === enabled) return;
    this.profileOn = enabled;
    this.invalidate();
  }

  get profileEnabled(): boolean {
    return this.profileOn;
  }

  /** The profile that was drawn in the last frame (null when off or no data). */
  currentProfile(): PriceProfile | null {
    return this.profileOn ? this.profile : null;
  }

  /**
   * Heat layer: any value attached to (time, price) — liquidations, own fills, model signals.
   * Points are binned into bar × price-row cells; intensity = summed value relative to the view.
   * Pass null to remove the layer.
   */
  setHeat(points: readonly HeatPoint[] | null, options: { label?: string; unit?: string } = {}): void {
    this.heat = Array.isArray(points) ? points.filter(isHeatPoint).sort((a, b) => a.time - b.time) : [];
    this.heatLabel = options.label ?? this.heatLabel;
    this.heatUnit = options.unit ?? this.heatUnit;
    if (!points) this.heatLabel = this.heatUnit = '';
    this.invalidate();
  }

  /** Append live heat points. Out-of-order points are placed correctly; exact duplicates are dropped. */
  addHeat(points: readonly HeatPoint[]): void {
    if (!Array.isArray(points)) return;
    let changed = false;
    for (const p of points) {
      if (!isHeatPoint(p)) continue;
      const heat = this.heat;
      let i = heat.length;
      while (i > 0 && heat[i - 1].time > p.time) i--;
      let duplicate = false;
      for (let k = i - 1; k >= 0 && heat[k].time === p.time; k--) {
        if (heat[k].price === p.price && heat[k].value === p.value && heat[k].side === p.side) duplicate = true;
      }
      if (duplicate) continue;
      heat.splice(i, 0, p);
      changed = true;
    }
    if (this.heat.length > 20000) this.heat.splice(0, this.heat.length - 20000);
    if (changed) this.invalidate();
  }

  get heatCount(): number {
    return this.heat.length;
  }

  // -------------------------------------------------------------- compare

  /** Replace the comparison lines ([] removes them). The anchor is kept; the first call puts it at the left edge. */
  setCompare(series: readonly CompareInput[]): void {
    const used = new Set<string>();
    this.compare = (Array.isArray(series) ? series : [])
      .filter((s) => s && typeof s.id === 'string' && Array.isArray(s.bars) && !used.has(s.id) && used.add(s.id))
      .map((s, i) => {
        const store = new BarStore({ capacity: Math.max(64, s.bars.length) });
        store.setAll(this.aligned(s.bars), 'history');
        return { id: s.id, label: s.label ?? s.id, color: s.color ?? COMPARE_COLORS[i % COMPARE_COLORS.length], store, y: new Float64Array(0), pct: null };
      });
    if (!this.compare.length) this.anchorTime = null;
    else if (this.anchorTime === null) this.resetCompareAnchor();
    this.invalidate();
  }

  /** Merge more bars into one comparison line (older history, backfill). */
  mergeCompare(id: string, bars: readonly Bar[]): void {
    const s = this.compare.find((c) => c.id === id);
    if (s && s.store.merge(this.aligned(bars), 'history')) this.invalidate();
  }

  /** Live tick for a comparison line; candles are built with the chart's timeframe, like the main series. */
  applyCompareTick(id: string, tick: Tick): void {
    const s = this.compare.find((c) => c.id === id);
    if (s && s.store.applyTick(tick, this.barSeconds) !== 'ignored') this.invalidate();
  }

  /** Move the 0% point to a moment in time (snapped to a bar). */
  setCompareAnchor(time: UTCSeconds): void {
    const data = this.data;
    if (!data.size || !Number.isFinite(time)) return;
    const index = Math.min(data.size - 1, data.lowerBound(time));
    if (data.time(index) === this.anchorTime) return;
    this.anchorTime = data.time(index);
    this.invalidate();
  }

  /** Move the anchor to the bar under pixel x (used while dragging the anchor line). */
  setCompareAnchorAtX(x: number): void {
    const p = this.pointAt(x, 0);
    if (p) this.setCompareAnchor(p.time);
  }

  /** Put the anchor on the first bar whose centre is comfortably inside the plot (so its line can be grabbed). */
  resetCompareAnchor(): void {
    const { plotWidth } = this.layout();
    if (!this.data.size || plotWidth <= 0) return;
    const index = clamp(Math.ceil(xToIndex(this.vp, plotWidth, 16)), 0, this.data.size - 1);
    this.setCompareAnchor(this.data.time(index));
  }

  /** Pixel x of the anchor line, or null when no comparison is shown. */
  compareAnchorX(): number | null {
    if (!this.compare.length || this.anchorTime === null || !this.data.size) return null;
    const index = Math.min(this.data.size - 1, this.data.lowerBound(this.anchorTime));
    return indexToX(this.vp, this.layout().plotWidth, index);
  }

  getCompare(): { anchor: UTCSeconds | null; mainChangePct: number | null; series: CompareInfo[] } {
    return {
      anchor: this.anchorTime,
      mainChangePct: this.mainPct,
      series: this.compare.map((c) => ({ id: c.id, label: c.label, color: c.color, changePct: c.pct })),
    };
  }

  /**
   * Rebase every comparison line for the visible bars and return the price span they cover,
   * so auto-scale can keep them on screen. One forward pass per line: both series are sorted by time.
   */
  private prepareCompare(range: IndexRange): PriceRange | null {
    this.compareFrom = range.from;
    this.compareCount = 0;
    this.mainPct = null;
    const data = this.data;
    if (!this.compare.length || this.anchorTime === null || !data.size) return null;
    const n = range.to - range.from + 1;
    this.compareCount = n;
    const anchorIndex = Math.min(data.size - 1, data.lowerBound(this.anchorTime));
    const anchorTime = data.time(anchorIndex);
    const baseMain = data.close(anchorIndex);
    this.mainPct = baseMain !== 0 ? (data.close(range.to) / baseMain - 1) * 100 : null;
    // In replay a comparison bar is only known once it has closed before the replay clock.
    const horizon = this.replay ? this.replay.time : Infinity;
    const step = this.barSeconds;
    let min = Infinity;
    let max = -Infinity;
    for (const s of this.compare) {
      if (s.y.length < n) s.y = new Float64Array(n * 2);
      s.pct = null;
      const st = s.store;
      let j = st.lowerBound(anchorTime);
      if (j >= st.size || st.time(j) > anchorTime) j--;
      const baseOther = j >= 0 ? st.close(j) : NaN;
      if (!st.size || !(baseOther > 0)) {
        s.y.fill(NaN, 0, n);
        continue; // the line has no data at the anchor: draw nothing rather than rebase on a guess
      }
      let k = st.lowerBound(data.time(range.from));
      if (k >= st.size || st.time(k) > data.time(range.from)) k--;
      for (let i = 0; i < n; i++) {
        const t = data.time(range.from + i);
        while (k + 1 < st.size && st.time(k + 1) <= t) k++;
        if (k < 0 || t - st.time(k) > step * 3 || st.time(k) + step > horizon) {
          s.y[i] = NaN; // no data near this bar (or it is still in the replay's future)
          continue;
        }
        const ratio = st.close(k) / baseOther;
        const y = baseMain * ratio;
        s.y[i] = y;
        s.pct = (ratio - 1) * 100;
        if (y < min) min = y;
        if (y > max) max = y;
      }
    }
    return max >= min ? { min, max } : null;
  }

  private drawCompare(b: SceneBuilder, range: IndexRange, plotWidth: number, plotHeight: number): void {
    if (!this.compareCount) return;
    const pr = this.priceRange;
    for (const s of this.compare) {
      const line = b.lines(s.color, 1.6);
      let px = NaN;
      let py = NaN;
      for (let i = 0; i < this.compareCount; i++) {
        const v = s.y[i];
        if (v !== v) {
          px = NaN;
          continue;
        }
        const x = indexToX(this.vp, plotWidth, range.from + i);
        const y = priceToY(pr, plotHeight, v);
        if (px === px) line.push(px, py, x, y);
        px = x;
        py = y;
      }
    }
    const ax = this.compareAnchorX();
    if (ax !== null && ax >= -1 && ax <= plotWidth + 1) {
      const x = this.snap(ax);
      b.lines(this.theme.text, 1 / this.pixelRatio).push(x, 0, x, plotHeight);
      // a grip so the line reads as draggable
      b.rects(this.theme.text).push(x - 3, plotHeight / 2 - 12, 6, 24);
      b.text('0% anchor', clamp(x + 8, 4, Math.max(4, plotWidth - 70)), plotHeight - 12, this.theme.text, { size: 10, bold: true });
    }
  }

  // ----------------------------------------------------------- indicators

  /** Replace the price overlays ([] removes them). Unknown types and bad periods are dropped. */
  setIndicators(specs: readonly IndicatorSpec[]): void {
    const list = Array.isArray(specs) ? specs : [];
    const usable = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 1;
    const optional = (v: unknown): boolean => v === undefined || usable(v);
    const whole = (v: number | undefined, fallback: number): number => Math.round(v ?? fallback);
    this.indicators = list
      .filter((s) => {
        if (!s || typeof s !== 'object') return false;
        if (s.type === 'sma' || s.type === 'ema' || s.type === 'bollinger') return usable(s.period);
        if (s.type === 'rsi') return optional(s.period);
        if (s.type === 'macd') return optional(s.fast) && optional(s.slow) && optional(s.signal);
        return false;
      })
      .slice(0, 12)
      .map((spec, i) => {
        let normal: IndicatorSpec;
        let label: string;
        if (spec.type === 'macd') {
          const fast = whole(spec.fast, 12);
          const slow = whole(spec.slow, 26);
          const signal = whole(spec.signal, 9);
          normal = { ...spec, fast, slow, signal };
          label = 'MACD ' + fast + ' ' + slow + ' ' + signal;
        } else if (spec.type === 'rsi') {
          const period = whole(spec.period, 14);
          normal = { ...spec, period };
          label = 'RSI ' + period;
        } else {
          const period = Math.round(spec.period);
          normal = { ...spec, period };
          label = (spec.type === 'bollinger' ? 'BB' : spec.type.toUpperCase()) + ' ' + period;
        }
        return {
          spec: normal,
          label,
          color: spec.color ?? INDICATOR_COLORS[i % INDICATOR_COLORS.length],
          lines: [] as Float64Array[],
          version: -1,
          source: null,
          pane: spec.type === 'rsi' || spec.type === 'macd',
        };
      });
    // The price plot just changed height: keep the view attached and redraw everything.
    this.setViewport(this.vp);
    this.invalidate();
  }

  getIndicators(): IndicatorInfo[] {
    this.computeIndicators();
    const range = visibleRange(this.vp, this.layout().plotWidth, this.data.size);
    const at = range ? range.to : -1;
    return this.indicators.map((ind) => ({ label: ind.label, color: ind.color, values: ind.lines.map((l) => (at >= 0 ? l[at] : NaN)) }));
  }

  /**
   * Recompute overlays whose input changed. They read `data`, the store being displayed, so during a
   * replay they are computed from the revealed bars only — an average can never see the future.
   */
  private computeIndicators(): void {
    const data = this.data;
    for (const ind of this.indicators) {
      if (ind.version === data.version && ind.source === data) continue;
      const s = ind.spec;
      if (s.type === 'bollinger') {
        const bands = bollinger(data, s.period, s.multiplier ?? 2, ind.lines.length === 3 ? { middle: ind.lines[0], upper: ind.lines[1], lower: ind.lines[2] } : undefined);
        ind.lines = [bands.middle, bands.upper, bands.lower];
      } else if (s.type === 'rsi') {
        ind.lines = [rsi(data, s.period ?? 14, ind.lines[0])];
      } else if (s.type === 'macd') {
        const m = macd(data, s.fast ?? 12, s.slow ?? 26, s.signal ?? 9, ind.lines.length === 3 ? { macd: ind.lines[0], signal: ind.lines[1], histogram: ind.lines[2] } : undefined);
        ind.lines = [m.macd, m.signal, m.histogram];
      } else {
        ind.lines = [s.type === 'sma' ? sma(data, s.period, ind.lines[0]) : ema(data, s.period, ind.lines[0])];
      }
      ind.version = data.version;
      ind.source = data;
    }
  }

  private drawIndicators(b: SceneBuilder, range: IndexRange, plotWidth: number, plotHeight: number): void {
    if (!this.indicators.length) return;
    this.computeIndicators();
    const pr = this.priceRange;
    for (const ind of this.indicators) {
      if (ind.pane) continue; // oscillators are drawn by drawPanes()
      ind.lines.forEach((values, n) => {
        // Bollinger: a solid middle, thinner outer bands
        const line = b.lines(ind.color, n === 0 ? 1.4 : 1);
        let px = NaN;
        let py = NaN;
        for (let i = range.from; i <= range.to; i++) {
          const v = values[i];
          if (v !== v) {
            px = NaN;
            continue;
          }
          const x = indexToX(this.vp, plotWidth, i);
          const y = priceToY(pr, plotHeight, v);
          if (px === px) line.push(px, py, x, y);
          px = x;
          py = y;
        }
      });
    }
  }

  /** Indicators that own a pane, in pane order, limited to the panes the layout could fit. */
  private paneIndicators(count: number): typeof this.indicators {
    const out: typeof this.indicators = [];
    for (const ind of this.indicators) if (ind.pane && out.length < count) out.push(ind);
    return out;
  }

  /** Map a value to a y inside a pane (6 px of breathing room top and bottom). */
  private paneY(pane: { top: number; height: number }, range: PriceRange, value: number): number {
    const inner = Math.max(1, pane.height - 12);
    return pane.top + 6 + (1 - (value - range.min) / (range.max - range.min)) * inner;
  }

  /**
   * Indicator panes: each has its own value scale, all share the time axis and the viewport of the
   * price plot, so a bar is at the same x everywhere. Only the visible range is scanned and drawn.
   */
  private drawPanes(b: SceneBuilder, range: IndexRange, L: Layout): void {
    this.paneRanges = [];
    if (!L.panes.length) return;
    this.computeIndicators();
    const th = this.theme;
    const px = 1 / this.pixelRatio;
    const plotWidth = L.plotWidth;
    const list = this.paneIndicators(L.panes.length);
    list.forEach((ind, k) => {
      const pane = L.panes[k];
      // --- scale: RSI is 0…100 by definition; MACD fits what is on screen and always includes zero
      let scale: PriceRange = { min: 0, max: 100 };
      if (ind.spec.type === 'macd') {
        let min = 0;
        let max = 0;
        for (const values of ind.lines) {
          for (let i = range.from; i <= range.to; i++) {
            const v = values[i];
            if (v !== v) continue;
            if (v < min) min = v;
            if (v > max) max = v;
          }
        }
        scale = padRange({ min, max }, 0.08);
      }
      this.paneRanges[k] = scale;

      // --- frame and guides
      const top = this.snap(pane.top);
      b.lines(th.axisLine, px).push(0, top, L.width, top);
      const guides = b.lines(th.axisLine, px, 3);
      const levels = ind.spec.type === 'rsi' ? [70, 30] : [0];
      for (const level of levels) {
        const y = this.snap(this.paneY(pane, scale, level));
        guides.push(0, y, plotWidth, y);
        b.text(String(level), plotWidth + 8, y, th.textMuted, { size: 10 });
      }

      // --- series
      b.clip(0, pane.top, plotWidth, pane.height);
      if (ind.spec.type === 'macd') {
        const hist = ind.lines[2];
        const upBars = b.rects('rgba(' + th.heatUp + ',0.55)');
        const downBars = b.rects('rgba(' + th.heatDown + ',0.55)');
        const zeroY = this.paneY(pane, scale, 0);
        const w = Math.max(1, Math.floor(this.vp.spacing * 0.7));
        for (let i = range.from; i <= range.to; i++) {
          const v = hist[i];
          if (v !== v) continue;
          const y = this.paneY(pane, scale, v);
          const x = indexToX(this.vp, plotWidth, i);
          (v >= 0 ? upBars : downBars).push(x - w / 2, Math.min(y, zeroY), w, Math.max(1, Math.abs(y - zeroY)));
        }
      }
      const lineCount = ind.spec.type === 'macd' ? 2 : 1; // macd + signal, or the RSI line
      for (let n = 0; n < lineCount; n++) {
        const values = ind.lines[n];
        const line = b.lines(n === 0 ? ind.color : th.warning, 1.4);
        let lx = NaN;
        let ly = NaN;
        for (let i = range.from; i <= range.to; i++) {
          const v = values[i];
          if (v !== v) {
            lx = NaN;
            continue;
          }
          const x = indexToX(this.vp, plotWidth, i);
          const y = this.paneY(pane, scale, v);
          if (lx === lx) line.push(lx, ly, x, y);
          lx = x;
          ly = y;
        }
      }
      b.unclip();

      // --- last value on the pane's axis
      const lastValue = ind.lines[0][range.to];
      if (lastValue === lastValue) {
        b.text(formatIndicator(lastValue), plotWidth + 8, this.paneY(pane, scale, lastValue), '#0e1116', {
          background: ind.color,
          padX: 5,
          padY: 3,
          bold: true,
          size: 10,
        });
      }
    });
  }

  // ------------------------------------------------------------- drawings

  /** Add a horizontal price level at pixel y (a click with the level tool). */
  addLevelAt(y: number): Drawing | null {
    const p = this.pointAt(0, y);
    if (!p) return null;
    const d: Drawing = { id: this.nextDrawingId++, type: 'level', fromTime: p.time, fromPrice: p.price, toTime: p.time, toPrice: p.price };
    this.drawings.push(d);
    this.invalidate();
    return { ...d };
  }

  /** Start dragging out a trend line or a zone. */
  beginDrawing(type: DrawTool, x: number, y: number): boolean {
    const p = this.pointAt(x, y);
    if (!p || (type !== 'trend' && type !== 'zone')) return false;
    this.drawDraft = { id: 0, type, fromTime: p.time, fromPrice: p.price, toTime: p.time, toPrice: p.price };
    this.overlayDirty = true;
    return true;
  }

  moveDrawing(x: number, y: number): void {
    const p = this.pointAt(x, y);
    if (!this.drawDraft || !p) return;
    this.drawDraft.toTime = p.time;
    this.drawDraft.toPrice = p.price;
    this.overlayDirty = true;
  }

  endDrawing(): Drawing | null {
    const d = this.drawDraft;
    this.drawDraft = null;
    this.overlayDirty = true;
    if (!d || (d.fromTime === d.toTime && d.fromPrice === d.toPrice)) return null;
    d.id = this.nextDrawingId++;
    this.drawings.push(d);
    this.invalidate();
    return { ...d };
  }

  cancelDrawing(): void {
    if (!this.drawDraft) return;
    this.drawDraft = null;
    this.overlayDirty = true;
  }

  /** Move a level to the price at pixel y (dragging it). */
  moveLevelTo(id: number, y: number): void {
    const d = this.drawings.find((x) => x.id === id && x.type === 'level');
    const p = this.pointAt(0, y);
    if (!d || !p || d.fromPrice === p.price) return;
    d.fromPrice = d.toPrice = p.price;
    this.invalidate();
  }

  removeDrawing(id: number): boolean {
    const i = this.drawings.findIndex((d) => d.id === id);
    if (i < 0) return false;
    this.drawings.splice(i, 1);
    this.invalidate();
    return true;
  }

  clearDrawings(): void {
    if (!this.drawings.length) return;
    this.drawings = [];
    this.invalidate();
  }

  getDrawings(): Drawing[] {
    return this.drawings.map((d) => ({ ...d }));
  }

  /** The drawing under a pointer position, topmost first. `slop` is the grab distance in px. */
  drawingAt(x: number, y: number, slop = 6): Drawing | null {
    if (y < 0 || y > this.layout().plotHeight) return null; // drawings live in the price plot only
    for (let i = this.drawings.length - 1; i >= 0; i--) {
      const d = this.drawings[i];
      const g = this.drawingGeometry(d);
      if (!g) continue;
      let hit = false;
      // a level scrolled off the scale is not drawn, so it must not be grabbable either
      if (d.type === 'level') hit = g.y1 >= 0 && g.y1 <= this.layout().plotHeight && Math.abs(y - g.y1) <= slop;
      else if (d.type === 'zone') {
        hit = x >= Math.min(g.x1, g.x2) - slop && x <= Math.max(g.x1, g.x2) + slop && y >= Math.min(g.y1, g.y2) - slop && y <= Math.max(g.y1, g.y2) + slop;
      } else {
        // distance from the point to the segment
        const dx = g.x2 - g.x1;
        const dy = g.y2 - g.y1;
        const len2 = dx * dx + dy * dy;
        const t = len2 > 0 ? clamp(((x - g.x1) * dx + (y - g.y1) * dy) / len2, 0, 1) : 0;
        hit = Math.hypot(x - (g.x1 + t * dx), y - (g.y1 + t * dy)) <= slop;
      }
      if (hit) return { ...d };
    }
    return null;
  }

  private drawingGeometry(d: Drawing): { x1: number; y1: number; x2: number; y2: number } | null {
    const data = this.data;
    if (!data.size) return null;
    const { plotWidth, plotHeight } = this.layout();
    const last = data.size - 1;
    return {
      x1: indexToX(this.vp, plotWidth, Math.min(last, data.lowerBound(d.fromTime))),
      y1: priceToY(this.priceRange, plotHeight, d.fromPrice),
      x2: indexToX(this.vp, plotWidth, Math.min(last, data.lowerBound(d.toTime))),
      y2: priceToY(this.priceRange, plotHeight, d.toPrice),
    };
  }

  private drawOneDrawing(b: SceneBuilder, d: Drawing, plotWidth: number, plotHeight: number): void {
    const g = this.drawingGeometry(d);
    if (!g) return;
    const th = this.theme;
    const color = th.provisional;
    if (d.type === 'level') {
      if (g.y1 < 0 || g.y1 > plotHeight) return;
      const y = this.snap(g.y1);
      b.lines(color, 1.2).push(0, y, plotWidth, y);
      // The level does not move; only this number does: how far the last price is from it.
      const data = this.data;
      const lastClose = data.close(data.size - 1);
      if (d.fromPrice !== 0) {
        const pct = ((lastClose - d.fromPrice) / d.fromPrice) * 100;
        b.text('price is ' + (pct >= 0 ? '+' : '') + pct.toFixed(2) + '% from this level', 8, y - 8, color, { size: 10, bold: true });
      }
    } else if (d.type === 'trend') {
      b.lines(color, 1.6).push(g.x1, g.y1, g.x2, g.y2);
      const ends = b.rects(color);
      ends.push(g.x1 - 3, g.y1 - 3, 6, 6);
      ends.push(g.x2 - 3, g.y2 - 3, 6, 6);
    } else {
      const left = Math.min(g.x1, g.x2);
      const top = Math.min(g.y1, g.y2);
      const w = Math.max(1, Math.abs(g.x2 - g.x1));
      const h = Math.max(1, Math.abs(g.y2 - g.y1));
      b.rects('rgba(88,166,255,0.12)').push(left, top, w, h);
      const edge = b.lines(color, 1 / this.pixelRatio);
      edge.push(left, this.snap(top), left + w, this.snap(top));
      edge.push(left, this.snap(top + h), left + w, this.snap(top + h));
      edge.push(this.snap(left), top, this.snap(left), top + h);
      edge.push(this.snap(left + w), top, this.snap(left + w), top + h);
    }
  }

  // --------------------------------------------------------- measurements

  private pointAt(x: number, y: number): { time: UTCSeconds; price: number } | null {
    const data = this.data;
    if (!data.size) return null;
    const { plotWidth, plotHeight } = this.layout();
    const index = clamp(Math.round(xToIndex(this.vp, plotWidth, x)), 0, data.size - 1);
    return { time: data.time(index), price: yToPrice(this.priceRange, plotHeight, clamp(y, 0, plotHeight)) };
  }

  /** Start dragging out a measurement at a pointer position (chart CSS px). */
  beginMeasure(x: number, y: number): boolean {
    const p = this.pointAt(x, y);
    if (!p) return false;
    this.draft = { id: 0, fromTime: p.time, fromPrice: p.price, toTime: p.time, toPrice: p.price, live: false };
    this.overlayDirty = true;
    return true;
  }

  moveMeasure(x: number, y: number): void {
    const p = this.pointAt(x, y);
    if (!this.draft || !p) return;
    this.draft.toTime = p.time;
    this.draft.toPrice = p.price;
    this.overlayDirty = true;
  }

  /** Pin the measurement being dragged, exactly where it was released. */
  endMeasure(): Measurement | null {
    const draft = this.draft;
    this.draft = null;
    this.overlayDirty = true;
    if (!draft || (draft.fromTime === draft.toTime && draft.fromPrice === draft.toPrice)) return null;
    draft.id = this.nextMeasureId++;
    // A measurement keeps exactly the two points the user chose. An earlier version made it follow
    // the live price when it ended on the newest bar; users read that as the drawing "resetting",
    // so nothing is implicit any more.
    draft.live = false;
    this.measures.push(draft);
    this.invalidate();
    return draft;
  }

  cancelMeasure(): void {
    if (!this.draft) return;
    this.draft = null;
    this.overlayDirty = true;
  }

  removeMeasure(id: number): boolean {
    const i = this.measures.findIndex((m) => m.id === id);
    if (i < 0) return false;
    this.measures.splice(i, 1);
    this.invalidate();
    return true;
  }

  clearMeasures(): void {
    if (!this.measures.length) return;
    this.measures = [];
    this.invalidate();
  }

  getMeasures(): Measurement[] {
    return this.measures.map((m) => ({ ...m }));
  }

  /** The pinned measurement under a pointer position, if any (topmost first). */
  measureAt(x: number, y: number): Measurement | null {
    if (y < 0 || y > this.layout().plotHeight) return null; // measurements live in the price plot only
    for (let i = this.measures.length - 1; i >= 0; i--) {
      const g = this.measureGeometry(this.measures[i]);
      if (g && x >= Math.min(g.x1, g.x2) - 4 && x <= Math.max(g.x1, g.x2) + 4 && y >= Math.min(g.y1, g.y2) - 4 && y <= Math.max(g.y1, g.y2) + 4) {
        return { ...this.measures[i] };
      }
    }
    return null;
  }

  measureStats(m: Measurement): MeasurementStats | null {
    const g = this.measureGeometry(m);
    if (!g) return null;
    const change = g.toPrice - m.fromPrice;
    return {
      change,
      changePct: m.fromPrice !== 0 ? (change / m.fromPrice) * 100 : 0,
      bars: Math.abs(g.i2 - g.i1),
      seconds: Math.abs(this.data.time(g.i2) - this.data.time(g.i1)),
    };
  }

  private measureGeometry(m: Measurement): { x1: number; y1: number; x2: number; y2: number; i1: number; i2: number; toPrice: number } | null {
    const data = this.data;
    if (!data.size) return null;
    const { plotWidth, plotHeight } = this.layout();
    const last = data.size - 1;
    const i1 = Math.min(last, data.lowerBound(m.fromTime));
    const i2 = m.live ? last : Math.min(last, data.lowerBound(m.toTime));
    const toPrice = m.live ? data.close(last) : m.toPrice;
    return {
      x1: indexToX(this.vp, plotWidth, i1),
      y1: priceToY(this.priceRange, plotHeight, m.fromPrice),
      x2: indexToX(this.vp, plotWidth, i2),
      y2: priceToY(this.priceRange, plotHeight, toPrice),
      i1,
      i2,
      toPrice,
    };
  }

  private drawMeasure(b: SceneBuilder, m: Measurement, plotWidth: number, plotHeight: number): void {
    const g = this.measureGeometry(m);
    const stats = this.measureStats(m);
    if (!g || !stats) return;
    const th = this.theme;
    const up = stats.change >= 0;
    const rgb = up ? th.heatUp : th.heatDown;
    const solid = up ? th.up : th.down;
    const left = Math.min(g.x1, g.x2);
    const top = Math.min(g.y1, g.y2);
    const w = Math.abs(g.x2 - g.x1);
    const h = Math.abs(g.y2 - g.y1);
    if (left > plotWidth || left + w < 0) return;
    b.rects('rgba(' + rgb + ',0.13)').push(left, top, Math.max(1, w), Math.max(1, h));
    const px = 1 / this.pixelRatio;
    const edge = b.lines(solid, px);
    const y1 = this.snap(g.y1);
    const y2 = this.snap(g.y2);
    edge.push(left, y1, left + w, y1);
    edge.push(left, y2, left + w, y2);
    // the diagonal shows direction at a glance
    b.lines(solid, 1.5).push(g.x1, g.y1, g.x2, g.y2);
    const decimals = this.decimals();
    const text =
      (up ? '+' : '') + stats.changePct.toFixed(2) + '%   ' +
      (up ? '+' : '−') + formatPrice(Math.abs(stats.change), decimals) + '   ' +
      stats.bars + (stats.bars === 1 ? ' bar' : ' bars') + '   ' + formatDuration(stats.seconds) + (m.live ? '   LIVE' : '');
    const lx = clamp(left + w / 2, 110, Math.max(110, plotWidth - 110));
    const ly = clamp(up ? top - 13 : top + h + 13, 12, plotHeight - 12);
    b.text(text, lx, ly, '#ffffff', { align: 'center', bold: true, background: solid, padX: 7, padY: 4 });
  }

  // --------------------------------------------------------------- export

  private exportBounds(range: 'visible' | 'all'): IndexRange | null {
    if (!this.data.size) return null;
    if (range === 'all') return { from: 0, to: this.data.size - 1 };
    return visibleRange(this.vp, this.layout().plotWidth, this.data.size);
  }

  /** Per-bar rows with the chosen fields, for the visible bars or everything loaded. Respects replay (no look-ahead). */
  rows(options: { range?: 'visible' | 'all'; fields?: readonly ExportField[] } = {}): ExportRow[] {
    const bounds = this.exportBounds(options.range ?? 'visible');
    if (!bounds) return [];
    return exportRows(this.data, bounds.from, bounds.to, this.barSeconds, options.fields ?? DEFAULT_EXPORT_FIELDS);
  }

  /** The same rows serialised as CSV (RFC 4180) or pretty-printed JSON. */
  exportData(options: { range?: 'visible' | 'all'; fields?: readonly ExportField[]; format?: 'csv' | 'json' } = {}): string {
    const fields = options.fields ?? DEFAULT_EXPORT_FIELDS;
    const rows = this.rows({ range: options.range, fields });
    return options.format === 'json' ? JSON.stringify(rows, null, 2) : toCSV(rows, fields);
  }

  /** A compact, machine-readable summary of what is on screen — for an AI agent, a log or a screen reader. */
  describe(range: 'visible' | 'all' = 'visible'): ChartDescription | null {
    const bounds = this.exportBounds(range);
    if (!bounds) return null;
    const summary = summarizeRange(this.data, bounds.from, bounds.to, this.barSeconds, this.sessionGap);
    if (!summary) return null;
    const out: ChartDescription = {
      symbol: this.title,
      timeframe: this.timeframe,
      mode: this.replay ? 'replay' : this.isAtLiveEdge() ? 'live' : 'history',
      ...summary,
    };
    if (this.heat.length && this.heatLabel) {
      const sums = { up: 0, down: 0, other: 0 };
      for (let i = bounds.from; i <= bounds.to; i++) {
        const s = this.heatAt(i);
        sums.up += s.up;
        sums.down += s.down;
        sums.other += s.other;
      }
      const round = (v: number): number => Number(v.toFixed(6));
      out.heat = { label: this.heatLabel, unit: this.heatUnit, up: round(sums.up), down: round(sums.down), other: round(sums.other) };
    }
    return out;
  }

  // --------------------------------------------------------------- replay

  /**
   * Enter replay: hide everything from `cutoff` on and reveal it step by step.
   * `fineBars` (e.g. 1-minute bars) make the candle in progress form the way it did live.
   */
  startReplay(cutoff: UTCSeconds, options: ReplayOptions = {}): void {
    if (!this.store.size) return;
    const first = this.store.time(Math.min(1, this.store.size - 1));
    this.replay = new Replay(this.store, Math.max(cutoff, first), this.barSeconds, options);
    const { plotWidth } = this.layout();
    const room = Math.max(this.rightMargin, (plotWidth / this.vp.spacing) * 0.3);
    this.setViewport({ spacing: this.vp.spacing, right: this.data.size - 1 + room });
    this.invalidate();
  }

  /** Give a running replay finer bars for candle formation (see Replay.setFineBars). No-op when not replaying. */
  setReplayFineBars(bars: readonly Bar[], fineSeconds = 60): void {
    if (!this.replay) return;
    this.replay.setFineBars(bars, fineSeconds);
    this.overlayDirty = true;
  }

  /** Reveal `count` more units. Returns false when the replay has caught up with the present. */
  stepReplay(count = 1): boolean {
    const replay = this.replay;
    if (!replay) return false;
    let moved = false;
    this.mutate(() => {
      for (let i = 0; i < count; i++) {
        if (!replay.advance()) break;
        moved = true;
      }
    }, replay.out);
    if (moved) this.invalidate();
    return moved;
  }

  /** Leave replay and return to the full, live series. */
  stopReplay(): void {
    if (!this.replay) return;
    this.replay = null;
    this.setViewport({ spacing: this.vp.spacing, right: this.liveRight() });
    this.invalidate();
  }

  /** Null when not replaying. `time` is the moment up to which the market has been revealed. */
  replayInfo(): { time: UTCSeconds; done: boolean; fine: boolean } | null {
    return this.replay ? { time: this.replay.time, done: this.replay.done, fine: this.replay.usingFine } : null;
  }

  // ---------------------------------------------------------- price scale

  /** True when the price axis fits the visible bars automatically. */
  get autoScale(): boolean {
    return this.manualRange === null;
  }

  /**
   * Stretch (factor > 1) or compress the price scale around the price at pixel `anchorY`.
   * Switches the axis to manual: from now on it stays where the user put it.
   */
  scalePriceBy(factor: number, anchorY?: number): void {
    if (!(factor > 0) || !Number.isFinite(factor) || !this.data.size) return;
    const { plotHeight } = this.layout();
    if (plotHeight <= 0) return;
    const r = this.manualRange ?? this.priceRange;
    const anchor = yToPrice(r, plotHeight, anchorY === undefined ? plotHeight / 2 : clamp(anchorY, 0, plotHeight));
    const span = r.max - r.min;
    // Keep the span sane: never collapse to nothing, never blow up beyond float precision.
    const next = clamp(span * factor, Math.abs(anchor) * 1e-7 + 1e-12, Math.abs(anchor) * 1e4 + 1e6);
    const k = next / span;
    this.manualRange = { min: anchor - (anchor - r.min) * k, max: anchor + (r.max - anchor) * k };
    this.invalidate();
  }

  /** Move the price scale by a pixel delta (manual mode only; in auto mode there is nothing to pan). */
  panPriceBy(dyPixels: number): void {
    const r = this.manualRange;
    const { plotHeight } = this.layout();
    if (!r || plotHeight <= 0 || !dyPixels) return;
    const shift = (dyPixels / plotHeight) * (r.max - r.min);
    this.manualRange = { min: r.min + shift, max: r.max + shift };
    this.invalidate();
  }

  /** Back to auto-fit. */
  resetPriceScale(): void {
    if (!this.manualRange) return;
    this.manualRange = null;
    this.invalidate();
  }

  // ----------------------------------------------------------- navigation

  panBy(dxPixels: number): void {
    this.setViewport(panBy(this.vp, dxPixels));
  }

  /** Zoom around pixel x (plot coordinates). factor > 1 zooms in. */
  zoomAt(x: number, factor: number): void {
    const { plotWidth } = this.layout();
    // At the live edge, anchor zoom to the newest bar so it does not drift off-screen.
    const anchorX = clamp(x, 0, plotWidth);
    this.setViewport(zoomAt(this.vp, plotWidth, anchorX, factor));
  }

  /** Jump back to the newest bar with the default right margin. */
  scrollToLive(): void {
    this.setViewport({ spacing: this.vp.spacing, right: this.liveRight() });
  }

  /** Default zoom, newest bar in view. */
  resetView(): void {
    this.setViewport({ spacing: this.initialSpacing, right: this.data.size - 1 + this.rightMargin });
  }

  /** Show the whole series. */
  fitContent(): void {
    const { plotWidth } = this.layout();
    const n = Math.max(1, this.data.size + this.rightMargin);
    this.setViewport({ spacing: plotWidth / n, right: this.data.size - 1 + this.rightMargin });
  }

  isAtLiveEdge(): boolean {
    return this.data.size === 0 || this.vp.right >= this.data.size - 1;
  }

  getViewport(): Viewport {
    return { spacing: this.vp.spacing, right: this.vp.right };
  }

  setViewport(vp: Viewport): void {
    // One NaN here would poison every later frame; refuse it at the door.
    if (!vp || !Number.isFinite(vp.spacing) || !Number.isFinite(vp.right)) return;
    const { plotWidth } = this.layout();
    const next = clampViewport(vp, plotWidth, this.data.size);
    if (next.spacing === this.vp.spacing && next.right === this.vp.right && !this.mainDirty) {
      return;
    }
    this.vp = next;
    this.invalidate();
  }

  visibleRangeInfo(): VisibleRangeInfo | null {
    const { plotWidth } = this.layout();
    const range = visibleRange(this.vp, plotWidth, this.data.size);
    if (!range) return null;
    return {
      fromIndex: range.from,
      toIndex: range.to,
      from: this.data.time(range.from),
      to: this.data.time(range.to),
      barsBefore: range.from,
      atLiveEdge: this.isAtLiveEdge(),
    };
  }

  private liveRight(): number {
    return this.data.size - 1 + this.rightMargin;
  }

  private timeAtX(x: number): UTCSeconds | undefined {
    if (!this.data.size) return undefined;
    const { plotWidth } = this.layout();
    const i = clamp(Math.round(xToIndex(this.vp, plotWidth, x)), 0, this.data.size - 1);
    return this.data.time(i);
  }

  // ------------------------------------------------------------ crosshair

  /** Pointer position in chart (CSS px) coordinates, or null to hide. */
  setCrosshair(point: { x: number; y: number } | null): void {
    const prev = this.crosshair;
    if (prev === point) return;
    if (prev && point && prev.x === point.x && prev.y === point.y) return;
    this.crosshair = point;
    this.overlayDirty = true;
  }

  /**
   * Where the pointer is in the chart as a whole: the snapped bar, and which pane it is in
   * (−1 = the price plot). Null when hidden or outside the plot and panes.
   */
  private hoverPoint(L: Layout): { index: number; x: number; y: number; pane: number } | null {
    const point = this.crosshair;
    const data = this.data;
    if (!point || !data.size) return null;
    if (point.x < 0 || point.x > L.plotWidth || point.y < 0 || point.y > L.chartBottom) return null;
    const index = clamp(Math.round(xToIndex(this.vp, L.plotWidth, point.x)), 0, data.size - 1);
    let pane = -1;
    for (let k = 0; k < L.panes.length; k++) if (point.y >= L.panes[k].top) pane = k;
    return { index, x: indexToX(this.vp, L.plotWidth, index), y: point.y, pane };
  }

  /** What is under the crosshair: snapped bar + price at the pointer. Null when hidden or off the plot. */
  crosshairInfo(): CrosshairInfo | null {
    const point = this.crosshair;
    if (!point || !this.data.size) return null;
    const { plotWidth, plotHeight } = this.layout();
    if (point.x < 0 || point.x > plotWidth || point.y < 0 || point.y > plotHeight) return null;
    const index = clamp(Math.round(xToIndex(this.vp, plotWidth, point.x)), 0, this.data.size - 1);
    const bar = this.data.bar(index);
    if (!bar) return null;
    return {
      index,
      time: bar.time,
      price: yToPrice(this.priceRange, plotHeight, point.y),
      bar,
      x: indexToX(this.vp, plotWidth, index),
      y: point.y,
    };
  }

  // -------------------------------------------------------------- options

  setTheme(theme: Partial<Theme>): void {
    this.theme = { ...this.theme, ...theme };
    this.invalidate();
  }

  setTitle(title: string): void {
    this.title = title;
    this.overlayDirty = true;
  }

  invalidate(): void {
    this.mainDirty = true;
    this.overlayDirty = true;
  }

  // --------------------------------------------------------------- scenes

  private decimals(): number {
    if (this.precision !== undefined) return this.precision;
    const n = this.data.size;
    return autoDecimals(n ? this.data.close(n - 1) : 1);
  }

  /** Snap a CSS-pixel coordinate to the device pixel grid so 1px lines stay crisp on any DPR. */
  private snap(v: number): number {
    return Math.round(v * this.pixelRatio) / this.pixelRatio;
  }

  buildMainScene(): Scene {
    const b = this.mainBuilder;
    const th = this.theme;
    const store = this.data;
    const L = this.layout();
    const { plotWidth, plotHeight } = L;
    b.begin(L.width, L.height);
    this.mainDirty = false;

    b.rects(th.background).push(0, 0, L.width, L.height);
    const range = visibleRange(this.vp, plotWidth, store.size);
    if (!range || plotWidth <= 0 || plotHeight <= 0) {
      b.text(store.size ? '' : 'No data', L.width / 2, L.height / 2, th.textMuted, { align: 'center' });
      return b.end();
    }

    // Auto-scale: the price axis always fits exactly what is on screen.
    const raw = store.priceRange(range.from, range.to) ?? { min: 0, max: 1 };
    const extra = this.prepareCompare(range);
    if (extra) {
      raw.min = Math.min(raw.min, extra.min);
      raw.max = Math.max(raw.max, extra.max);
    }
    this.priceRange = this.manualRange ?? padRange(raw, 0.08);
    const pr = this.priceRange;
    const decimals = this.decimals();
    const px = 1 / this.pixelRatio;

    // The axis only ever grows while a dataset is shown: a longer label must not shift the plot back and forth.
    const widest = Math.max(formatPrice(pr.max, decimals).length, formatPrice(pr.min, decimals).length);
    const wanted = Math.ceil(widest * th.fontSize * 0.62) + 18;
    if (wanted > this.axisWidth) {
      this.axisWidth = wanted;
      this.mainDirty = true; // geometry changed: the host draws one more frame with the new layout
    }

    // --- grid
    const pTicks = priceTicks(pr, plotHeight);
    const tTicks = timeTicks(store, this.vp, plotWidth, range, this.barSeconds, this.tzOffset);
    const grid = b.lines(th.grid, px);
    for (const v of pTicks.values) {
      const y = this.snap(priceToY(pr, plotHeight, v));
      grid.push(0, y, plotWidth, y);
    }
    for (const t of tTicks) {
      const x = this.snap(indexToX(this.vp, plotWidth, t.index));
      if (x >= 0 && x <= plotWidth) grid.push(x, 0, x, L.chartBottom); // through the indicator panes too
    }

    // --- candles
    b.clip(0, 0, plotWidth, plotHeight);
    this.drawProfile(b, range, plotWidth, plotHeight);
    this.drawGaps(b, range, plotWidth, plotHeight);
    if (this.seriesKind === 'candles') this.drawCandles(b, range, plotWidth, plotHeight);
    else this.drawLineSeries(b, range, plotWidth, plotHeight);
    this.drawIndicators(b, range, plotWidth, plotHeight);
    this.drawCompare(b, range, plotWidth, plotHeight);
    this.drawMarkers(b, range, plotWidth, plotHeight);
    this.drawHeat(b, range, plotWidth, plotHeight);
    for (const d of this.drawings) this.drawOneDrawing(b, d, plotWidth, plotHeight);
    for (const m of this.measures) this.drawMeasure(b, m, plotWidth, plotHeight);
    b.unclip();
    // price levels: their exact price on the axis
    for (const d of this.drawings) {
      if (d.type !== 'level') continue;
      const y = priceToY(pr, plotHeight, d.fromPrice);
      if (y < 0 || y > plotHeight) continue;
      b.text(formatPrice(d.fromPrice, decimals), plotWidth + 8, y, '#0e1116', { background: th.provisional, padX: 5, padY: 3, bold: true });
    }
    if (this.profile && this.profileOn) {
      const pocPrice = this.profile.min + ((this.profile.poc + 0.5) / this.profile.count) * (this.profile.max - this.profile.min);
      b.text('POC ' + formatPrice(pocPrice, decimals), 6, priceToY(pr, plotHeight, pocPrice) - 8, th.poc, { size: 10, bold: true });
    }

    // --- axes
    this.drawPanes(b, range, L);
    // Panes that did not fit are not dropped silently: say how many are waiting for more height.
    let panesWanted = 0;
    for (const ind of this.indicators) if (ind.pane) panesWanted++;
    const panesHidden = Math.min(panesWanted, MAX_PANES) - L.panes.length;
    if (panesHidden > 0) {
      b.text(panesHidden + (panesHidden === 1 ? ' indicator pane' : ' indicator panes') + ' hidden — not enough height', 8, plotHeight - 10, th.warning, { size: 10, bold: true });
    }
    const axis = b.lines(th.axisLine, px);
    axis.push(this.snap(plotWidth), 0, this.snap(plotWidth), L.height);
    axis.push(0, this.snap(L.chartBottom), L.width, this.snap(L.chartBottom));

    if (this.manualRange) {
      // The axis is no longer fitting the data: say so, and offer the way back (the host maps a click here to reset).
      b.text('AUTO', plotWidth + L.axisWidth / 2, L.chartBottom + L.axisHeight / 2, th.background, {
        align: 'center',
        bold: true,
        size: 10,
        background: th.warning,
        padX: 6,
        padY: 3,
      });
    }

    const labelDecimals = Math.max(Math.min(decimals, pTicks.decimals), 0);
    // A tick label that would peek out from under the last-price badge is dropped: two prices on top
    // of each other are unreadable, and the badge is the one that matters.
    const badgeY = store.size ? priceToY(pr, plotHeight, store.close(store.size - 1)) : NaN;
    for (const v of pTicks.values) {
      const y = priceToY(pr, plotHeight, v);
      if (y < 8 || y > plotHeight - 6) continue;
      if (Math.abs(y - badgeY) < th.fontSize + 4) continue;
      b.text(formatPrice(v, Math.max(labelDecimals, pTicks.decimals)), plotWidth + 8, y, th.textMuted);
    }
    for (const t of tTicks) {
      const x = indexToX(this.vp, plotWidth, t.index);
      if (x < 24 || x > plotWidth - 24) continue;
      const label =
        t.unit === 'clock'
          ? formatClock(t.time, this.tzOffset)
          : t.unit === 'day'
            ? formatDay(t.time, this.tzOffset)
            : formatMonth(t.time, this.tzOffset);
      b.text(label, x, L.chartBottom + L.axisHeight / 2, t.major ? th.text : th.textMuted, {
        align: 'center',
        bold: t.major,
      });
    }

    // --- comparison lines: % since the anchor, on the axis at each line's last point
    for (const s of this.compare) {
      if (s.pct === null) continue;
      let v = NaN;
      for (let i = this.compareCount - 1; i >= 0 && v !== v; i--) v = s.y[i];
      const y = priceToY(pr, plotHeight, v);
      if (!(y >= 0 && y <= plotHeight)) continue;
      b.text((s.pct >= 0 ? '+' : '') + s.pct.toFixed(2) + '%', plotWidth + 8, y, '#0e1116', {
        background: s.color,
        padX: 5,
        padY: 3,
        bold: true,
      });
    }

    // --- last price line + label
    const last = store.size - 1;
    const lastClose = store.close(last);
    const lastUp = lastClose >= store.open(last);
    const ly = priceToY(pr, plotHeight, lastClose);
    if (ly >= 0 && ly <= plotHeight) {
      const color = lastUp ? th.up : th.down;
      b.lines(color, px, 3).push(0, this.snap(ly), plotWidth, this.snap(ly));
      b.text(formatPrice(lastClose, decimals), plotWidth + 8, ly, '#ffffff', {
        background: color,
        padX: 5,
        padY: 3,
        bold: true,
      });
    }
    return b.end();
  }

  private drawCandles(b: SceneBuilder, range: IndexRange, plotWidth: number, plotHeight: number): void {
    const store = this.data;
    const th = this.theme;
    const dpr = this.pixelRatio;
    const pr = this.priceRange;
    const spacing = this.vp.spacing;

    // Body width in whole device pixels, odd so the wick is centred exactly.
    let bodyDev = Math.floor(spacing * 0.72 * dpr);
    if (bodyDev % 2 === 0) bodyDev -= 1;
    const drawBodies = bodyDev >= 3;
    const wickDev = Math.max(1, Math.round(dpr));
    const half = Math.floor(bodyDev / 2);

    const upWicks = b.rects(th.up);
    const downWicks = b.rects(th.down);
    const upBodies = drawBodies ? b.rects(th.up) : upWicks;
    const downBodies = drawBodies ? b.rects(th.down) : downWicks;
    // Bars built locally from ticks are not yet confirmed by history: mark them instead of pretending.
    const unconfirmed = drawBodies ? b.rects(th.provisional) : null;
    const dot = Math.max(2, Math.round(2 * dpr));

    for (let i = range.from; i <= range.to; i++) {
      const o = store.open(i);
      const c = store.close(i);
      const up = c >= o;
      const centreDev = Math.round(indexToX(this.vp, plotWidth, i) * dpr);
      const yHigh = Math.round(priceToY(pr, plotHeight, store.high(i)) * dpr);
      const yLow = Math.round(priceToY(pr, plotHeight, store.low(i)) * dpr);
      (up ? upWicks : downWicks).push(
        (centreDev - Math.floor(wickDev / 2)) / dpr,
        yHigh / dpr,
        wickDev / dpr,
        Math.max(1, yLow - yHigh) / dpr,
      );
      if (drawBodies) {
        const yOpen = Math.round(priceToY(pr, plotHeight, o) * dpr);
        const yClose = Math.round(priceToY(pr, plotHeight, c) * dpr);
        const top = Math.min(yOpen, yClose);
        (up ? upBodies : downBodies).push(
          (centreDev - half) / dpr,
          top / dpr,
          bodyDev / dpr,
          Math.max(1, Math.abs(yClose - yOpen)) / dpr,
        );
        if (unconfirmed && store.source(i) === 'live') {
          unconfirmed.push((centreDev - Math.floor(dot / 2)) / dpr, (yLow + dot * 2) / dpr, dot / dpr, dot / dpr);
        }
      }
    }
  }

  /**
   * Time-at-price profile of the visible bars, drawn from the left edge behind the candles.
   * Recomputed per frame from the visible range only: cost is O(visible bars × rows a bar spans).
   */
  private drawProfile(b: SceneBuilder, range: IndexRange, plotWidth: number, plotHeight: number): void {
    this.profile = null;
    if (!this.profileOn) return;
    const rowPx = 4;
    const rows = Math.max(8, Math.floor(plotHeight / rowPx));
    if (this.profileBins.length < rows) this.profileBins = new Float64Array(rows * 2);
    const pr = this.priceRange;
    const profile = timeAtPrice(this.data, range.from, range.to, pr.min, pr.max, rows, this.profileBins);
    if (!profile) return;
    this.profile = profile;
    const th = this.theme;
    const maxWidth = plotWidth * 0.24;
    const h = plotHeight / rows;
    const outside = b.rects(th.profile);
    const inside = b.rects(th.profileValue);
    for (let k = 0; k < rows; k++) {
      const w = (profile.bins[k] / profile.peak) * maxWidth;
      if (w < 0.5) continue;
      const y = plotHeight - (k + 1) * h;
      (k >= profile.valueLow && k <= profile.valueHigh ? inside : outside).push(0, y, w, Math.max(1, h - 0.5));
    }
    const pocY = this.snap(plotHeight - (profile.poc + 0.5) * h);
    b.lines(th.poc, 1 / this.pixelRatio, 2).push(0, pocY, plotWidth, pocY);
  }

  /** Heat layer: bin points into (bar, price row) cells and draw four intensity steps per side. */
  private drawHeat(b: SceneBuilder, range: IndexRange, plotWidth: number, plotHeight: number): void {
    const heat = this.heat;
    if (!heat.length) return;
    const data = this.data;
    const step = this.barSeconds;
    const fromTime = data.time(range.from);
    const toTime = Math.min(data.time(range.to) + step, this.replay ? this.replay.time : Infinity);
    // first point at or after the left edge (binary search)
    let lo = 0;
    let hi = heat.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (heat[mid].time < fromTime) lo = mid + 1;
      else hi = mid;
    }
    const rowPx = 6;
    const rows = Math.max(1, Math.ceil(plotHeight / rowPx));
    const cells = this.heatCells;
    cells.clear();
    const pr = this.priceRange;
    let peak = 0;
    for (let i = lo; i < heat.length && heat[i].time < toTime; i++) {
      const p = heat[i];
      const y = priceToY(pr, plotHeight, p.price);
      if (y < 0 || y >= plotHeight) continue;
      let index = data.lowerBound(Math.floor(p.time / step) * step);
      if (index >= data.size || data.time(index) > p.time) index--; // falls into a gap: attach to the bar before
      if (index < range.from || index > range.to) continue;
      const side = p.side === 'up' ? 1 : p.side === 'down' ? 2 : 0;
      const key = ((index - range.from) * rows + Math.floor(y / rowPx)) * 3 + side;
      const sum = (cells.get(key) ?? 0) + Math.abs(p.value);
      cells.set(key, sum);
      if (sum > peak) peak = sum;
    }
    if (!(peak > 0)) return;
    const th = this.theme;
    const rgb = [th.heatNeutral, th.heatUp, th.heatDown];
    const alphas = [0.42, 0.6, 0.8, 1];
    const batches = rgb.map((c) => alphas.map((a) => b.rects('rgba(' + c + ',' + a + ')')));
    const w = clamp(this.vp.spacing, 5, 18);
    cells.forEach((sum, key) => {
      const side = key % 3;
      const cell = (key - side) / 3;
      const row = cell % rows;
      const index = range.from + (cell - row) / rows;
      // sqrt keeps small events visible next to a cascade
      const level = Math.min(3, Math.floor(Math.sqrt(sum / peak) * 4));
      const x = indexToX(this.vp, plotWidth, index);
      batches[side][level].push(this.snap(x - w / 2), row * rowPx, w, rowPx - 1);
    });
  }

  /** Summed heat values for one bar (used by the legend and exposed for tooltips). */
  heatAt(index: number): { up: number; down: number; other: number } {
    const out = { up: 0, down: 0, other: 0 };
    const data = this.data;
    if (index < 0 || index >= data.size || !this.heat.length) return out;
    const from = data.time(index);
    const to = index + 1 < data.size ? data.time(index + 1) : from + this.barSeconds;
    const limit = this.replay ? Math.min(to, this.replay.time) : to;
    const heat = this.heat;
    let lo = 0;
    let hi = heat.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (heat[mid].time < from) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < heat.length && heat[i].time < limit; i++) {
      const v = Math.abs(heat[i].value);
      if (heat[i].side === 'up') out.up += v;
      else if (heat[i].side === 'down') out.down += v;
      else out.other += v;
    }
    return out;
  }

  /** Missing intervals are drawn, not hidden: a dashed marker between the two bars around the hole. */
  private drawGaps(b: SceneBuilder, range: IndexRange, plotWidth: number, plotHeight: number): void {
    const gaps = this.visibleGaps(range);
    if (!gaps.length) return;
    const th = this.theme;
    const data = this.data;
    const step = this.barSeconds;
    const lastTime = data.time(data.size - 1);
    const missing = b.lines(th.warning, 1 / this.pixelRatio, 4);
    const pending = b.lines(th.textMuted, 1 / this.pixelRatio, 2);
    for (const gap of gaps) {
      // Two different situations look the same in the data:
      //  - a hole right behind the bar being built from ticks, a few bars old at most: the vendor's
      //    history simply has not published those bars yet. Expected; it closes on the next sync.
      //  - any other hole: bars that should exist and do not.
      // Only the second deserves a warning colour.
      const awaitingHistory =
        !this.replay && data.source(gap.afterIndex + 1) === 'live' && lastTime - gap.from <= step * 4;
      const x = this.snap(indexToX(this.vp, plotWidth, gap.afterIndex + 0.5));
      (awaitingHistory ? pending : missing).push(x, 0, x, plotHeight);
      if (this.vp.spacing >= 3) {
        b.text(
          awaitingHistory ? gap.missing + ' pending' : gap.missing + ' missing',
          x + 4,
          10,
          awaitingHistory ? th.textMuted : th.warning,
          { size: 10 },
        );
      }
    }
  }

  visibleGaps(range?: IndexRange | null): Gap[] {
    const r = range ?? visibleRange(this.vp, this.layout().plotWidth, this.data.size);
    if (!r) return [];
    return findGaps(this.data, this.barSeconds, Math.max(0, r.from - 1), r.to, this.sessionGap);
  }

  buildOverlayScene(): Scene {
    const b = this.overlayBuilder;
    const th = this.theme;
    const store = this.data;
    const L = this.layout();
    const { plotWidth, plotHeight } = L;
    b.begin(L.width, L.height);
    this.overlayDirty = false;
    if (!store.size || plotWidth <= 0 || plotHeight <= 0) return b.end();

    const decimals = this.decimals();
    const info = this.crosshairInfo();
    const px = 1 / this.pixelRatio;

    if (this.draft || this.drawDraft) {
      b.clip(0, 0, plotWidth, plotHeight);
      if (this.draft) this.drawMeasure(b, this.draft, plotWidth, plotHeight);
      if (this.drawDraft) this.drawOneDrawing(b, this.drawDraft, plotWidth, plotHeight);
      b.unclip();
    }

    // The crosshair's vertical line and time label belong to the whole chart: price plot and panes alike.
    const hover = this.hoverPoint(L);
    if (hover) {
      const x = this.snap(hover.x);
      const y = this.snap(hover.y);
      const cross = b.lines(th.crosshair, px, 4);
      if (x >= 0 && x <= plotWidth) cross.push(x, 0, x, L.chartBottom);
      cross.push(0, y, plotWidth, y);
      if (info) {
        b.text(formatPrice(info.price, decimals), plotWidth + 8, y, th.labelText, {
          background: th.labelBackground,
          padX: 5,
          padY: 3,
        });
      } else if (hover.pane >= 0 && this.paneRanges[hover.pane]) {
        // inside a pane the horizontal line reads that pane's own scale
        const pane = L.panes[hover.pane];
        const scale = this.paneRanges[hover.pane];
        const inner = Math.max(1, pane.height - 12);
        const value = scale.min + (1 - (hover.y - pane.top - 6) / inner) * (scale.max - scale.min);
        b.text(formatIndicator(value), plotWidth + 8, y, th.labelText, { background: th.labelBackground, padX: 5, padY: 3, size: 10 });
      }
      const withClock = this.barSeconds < 86400;
      b.text(
        formatFull(store.time(hover.index), this.tzOffset, withClock),
        clamp(x, 60, Math.max(60, plotWidth - 60)),
        L.chartBottom + L.axisHeight / 2,
        th.labelText,
        { align: 'center', background: th.labelBackground, padX: 6, padY: 3 },
      );
    }

    // Pane titles with the values at the hovered bar (or the newest one).
    if (L.panes.length) {
      this.computeIndicators();
      const at = clamp(hover ? hover.index : store.size - 1, 0, store.size - 1);
      this.paneIndicators(L.panes.length).forEach((ind, k) => {
        const v = (n: number): string => {
          const value = ind.lines[n]?.[at];
          return value === value && value !== undefined ? formatIndicator(value) : '—';
        };
        const text = ind.spec.type === 'macd' ? ind.label + '   ' + v(0) + '   signal ' + v(1) + '   hist ' + v(2) : ind.label + '   ' + v(0);
        b.text(text, 8, L.panes[k].top + 12, ind.color, { size: 10, bold: true });
      });
    }

    if (this.replay) {
      // On a narrow chart the badge would sit on top of the legend: shorten it and drop it one row.
      const narrow = plotWidth <= 420;
      b.text(narrow ? 'REPLAY ' + formatClock(this.replay.time, this.tzOffset) : 'REPLAY  ' + formatFull(this.replay.time, this.tzOffset, true), plotWidth - 12, narrow ? 32 : 14, '#0e1116', {
        align: 'right',
        bold: true,
        background: th.warning,
        padX: 7,
        padY: 4,
      });
    }

    // Legend: the hovered bar, or the newest one when nothing is hovered.
    const index = hover ? hover.index : store.size - 1;
    const o = store.open(index);
    const c = store.close(index);
    const prev = index > 0 ? store.close(index - 1) : o;
    const change = prev !== 0 ? ((c - prev) / prev) * 100 : 0;
    const color = c >= o ? th.up : th.down;
    const parts = [
      'O ' + formatPrice(o, decimals),
      'H ' + formatPrice(store.high(index), decimals),
      'L ' + formatPrice(store.low(index), decimals),
      'C ' + formatPrice(c, decimals),
      (change >= 0 ? '+' : '') + change.toFixed(2) + '%',
    ];
    let x = 10;
    const y = 14;
    const charW = th.fontSize * 0.62;
    if (this.title) {
      const head = this.title + ' · ' + this.timeframe;
      b.text(head, x, y, th.text, { bold: true, size: th.fontSize + 1 });
      x += head.length * (th.fontSize + 1) * 0.62 + 14;
    }
    if (plotWidth > 420) {
      for (const part of parts) {
        b.text(part, x, y, color);
        x += part.length * charW + 12;
      }
    } else {
      b.text(parts[3] + '  ' + parts[4], x, y, color);
    }
    if (store.source(index) === 'live' && plotWidth > 420) {
      b.text(this.replay ? '● forming' : '● live candle', x, y, th.provisional, { size: 10 });
    }
    if (this.indicators.length && plotWidth > 300) {
      this.computeIndicators();
      const row = 32 + (this.heat.length && this.heatLabel ? 16 : 0) + (this.compare.length && this.compareCount ? 16 : 0);
      let lx = 10;
      for (const ind of this.indicators) {
        if (ind.pane) continue; // shown in its own pane's title
        const v = ind.lines[0]?.[clamp(index, 0, store.size - 1)];
        const text = ind.label + ' ' + (v === v && v !== undefined ? formatPrice(v, decimals) : '—');
        b.text(text, lx, row, ind.color, { size: 10, bold: true });
        lx += text.length * 10 * 0.62 + 12;
        if (lx > plotWidth - 80) break;
      }
    }
    if (info) {
      // Marker tooltips for the bar under the crosshair, next to the crosshair line.
      const notes = this.markersAt(info.index).filter((m) => m.tooltip || m.text);
      const left = info.x < plotWidth - 240;
      for (let k = 0; k < notes.length && k < 4; k++) {
        b.text(notes[k].tooltip ?? notes[k].text ?? '', left ? info.x + 10 : info.x - 10, 66 + k * 19, th.labelText, {
          size: 10,
          align: left ? 'left' : 'right',
          background: th.labelBackground,
          padX: 6,
          padY: 4,
        });
      }
    }
    if (this.compare.length && this.compareCount) {
      // "Since the anchor" for the hovered bar (or the newest one on screen).
      const at = clamp(index - this.compareFrom, 0, this.compareCount - 1);
      const anchorIndex = this.anchorTime === null ? 0 : Math.min(store.size - 1, store.lowerBound(this.anchorTime));
      const base = store.close(anchorIndex);
      const pctText = (p: number): string => (p >= 0 ? '+' : '') + p.toFixed(2) + '%';
      const ly = this.heat.length && this.heatLabel ? 48 : 32;
      let lx = 10;
      const put = (text: string, colour: string, bold = true): void => {
        b.text(text, lx, ly, colour, { size: 10, bold });
        lx += text.length * 10 * 0.62 + 12;
      };
      put('since anchor', th.textMuted, false);
      if (base !== 0) put((this.title || 'main') + ' ' + pctText((store.close(clamp(index, 0, store.size - 1)) / base - 1) * 100), th.text);
      for (const s of this.compare) {
        const v = s.y[at];
        put(s.label + ' ' + (v === v && base !== 0 ? pctText((v / base - 1) * 100) : '—'), s.color);
      }
    }
    if (this.heat.length && this.heatLabel) {
      const sums = this.heatAt(index);
      const fmt = (v: number): string => (v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toFixed(4));
      const unit = this.heatUnit ? ' ' + this.heatUnit : '';
      let lx = 10;
      b.text(this.heatLabel, lx, 32, th.textMuted, { size: 10 });
      lx += this.heatLabel.length * 10 * 0.6 + 10;
      if (sums.down > 0) {
        const t = 'long ' + fmt(sums.down) + unit;
        b.text(t, lx, 32, th.down, { size: 10, bold: true });
        lx += t.length * 10 * 0.62 + 10;
      }
      if (sums.up > 0) {
        const t = 'short ' + fmt(sums.up) + unit;
        b.text(t, lx, 32, th.up, { size: 10, bold: true });
        lx += t.length * 10 * 0.62 + 10;
      }
      if (sums.other > 0) b.text(fmt(sums.other) + unit, lx, 32, th.warning, { size: 10, bold: true });
      if (!sums.up && !sums.down && !sums.other) b.text('none in this bar', lx, 32, th.textMuted, { size: 10 });
    }
    return b.end();
  }
}

/** 8100 → "2h 15m". */
function formatDuration(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return d + 'd' + (h ? ' ' + h + 'h' : '');
  if (h > 0) return h + 'h' + (m ? ' ' + m + 'm' : '');
  return m + 'm';
}

/** Oscillator values have no instrument precision: two decimals, or more for very small numbers. */
function formatIndicator(value: number): string {
  const a = Math.abs(value);
  return value.toFixed(a >= 100 ? 1 : a >= 1 ? 2 : a >= 0.01 ? 4 : 6);
}

function isSeriesType(t: unknown): t is SeriesType {
  return t === 'candles' || t === 'line' || t === 'area';
}

function isMarker(m: Marker | null | undefined): m is Marker {
  return !!m && Number.isFinite(m.time) && (m.position !== 'price' || Number.isFinite(m.price));
}

function isHeatPoint(p: HeatPoint | null | undefined): p is HeatPoint {
  return !!p && Number.isFinite(p.time) && Number.isFinite(p.price) && Number.isFinite(p.value);
}

function isTimeframe(tf: unknown): tf is Timeframe {
  return typeof tf === 'string' && Object.prototype.hasOwnProperty.call(TIMEFRAMES, tf);
}
