/**
 * Browser host: the only place that touches the DOM.
 *
 * Responsibilities: create canvases, translate pointer/wheel/keyboard input into ChartModel intents,
 * observe container size, run an ON-DEMAND frame loop (no frame is drawn unless something changed),
 * and tear everything down in destroy().
 *
 * Every listener is registered with one AbortController signal, so destroy() cannot miss one.
 */
import { ChartModel } from '../core/chart-model.ts';
import type {
  ChartDescription,
  ChartModelOptions,
  CompareInfo,
  CompareInput,
  CrosshairInfo,
  IndicatorInfo,
  IndicatorSpec,
  Drawing,
  DrawTool,
  Marker,
  Measurement,
  SeriesType,
  VisibleRangeInfo,
} from '../core/chart-model.ts';
import type { ExportField } from '../core/export.ts';
import type { Theme } from '../core/theme.ts';
import type { HeatPoint } from '../core/profile.ts';
import type { ReplayOptions } from '../core/replay.ts';
import type { Bar, BarSource, Tick, Timeframe, UpdateResult, UTCSeconds } from '../core/types.ts';
import { CanvasRenderer } from '../render/canvas-renderer.ts';

export interface ChartOptions extends ChartModelOptions {
  /** CSS font-family for all chart text. */
  fontFamily?: string;
  /** Set to false to manage size yourself via chart.resize(w, h). Default: follow the container. */
  autoResize?: boolean;
  /**
   * For charts embedded in a scrolling page. When true, a vertical swipe and a plain mouse wheel scroll
   * the PAGE (the chart keeps horizontal drag, pinch, and Ctrl/⌘+wheel zoom), so the user never gets
   * stuck on the chart. Default false: the chart owns every gesture, which is right for a full-screen view.
   */
  pageScroll?: boolean;
}

export interface ChartEvents {
  /** Fired when the crosshair moves to another bar/price or hides (null). */
  crosshair: CrosshairInfo | null;
  /** Fired when the visible bars change (pan, zoom, resize, new data). */
  visibleRange: VisibleRangeInfo | null;
  /** A click / tap on the plot that was not a drag: the bar and price under the pointer. */
  click: CrosshairInfo;
  /** Replay started, advanced, paused/resumed or stopped (null). */
  replay: ReplayState | null;
  /** The set of pinned measurements changed. */
  measure: Measurement[];
  /** The set of drawings (levels, trend lines, zones) changed. */
  drawing: Drawing[];
}

export interface ReplayState {
  /** The moment up to which the market has been revealed. */
  time: UTCSeconds;
  playing: boolean;
  /** Steps per second while playing. */
  speed: number;
  /** True when the replay has caught up with the newest data. */
  done: boolean;
  /** True while the candle in progress forms from finer bars; false = stepping by whole bars here. */
  fine: boolean;
}

export interface ReplayControls {
  /** Hide everything from `time` on. `fineBars` (e.g. 1m bars) let the candle in progress form honestly. */
  start(time: UTCSeconds, options?: ReplayOptions): void;
  /**
   * Supply finer bars to a replay that is already running, e.g. fetched in the background so that
   * starting the replay never waits for the network. `fineSeconds` is the length of one such bar.
   */
  setFineBars(bars: readonly Bar[], fineSeconds?: number): void;
  /** Reveal `count` more steps. Returns false at the end. */
  step(count?: number): boolean;
  /** Auto-advance at `stepsPerSecond` (default: the last used speed, initially 2). */
  play(stepsPerSecond?: number): void;
  pause(): void;
  /** Leave replay and go back to the live series. */
  stop(): void;
  getState(): ReplayState | null;
}

export interface Chart {
  /** Replace the series. Pass `timeframe` when switching timeframes: the view keeps its place in time. */
  setData(bars: readonly Bar[], options?: { timeframe?: Timeframe; keepPosition?: boolean }): void;
  /** Merge extra bars: older history, a backfill after reconnect, corrections. The view does not jump. */
  mergeData(bars: readonly Bar[], source?: BarSource): number;
  /** Push one complete or in-progress bar. */
  update(bar: Bar): UpdateResult;
  /** Push one raw price tick; candles are built by the chart. */
  pushTick(tick: Tick): UpdateResult;
  /** Resize to explicit CSS pixels, or re-measure the container when called without arguments. */
  resize(width?: number, height?: number): void;
  scrollToLive(): void;
  resetView(): void;
  fitContent(): void;
  setTheme(theme: Partial<Theme>): void;
  setTitle(title: string): void;
  /** Show/hide the time-at-price profile (point of control + value area) of the visible range. */
  setProfile(enabled: boolean): void;
  /** Heat layer of (time, price, value) points — liquidations, own fills, signals. Null removes it. */
  setHeat(points: readonly HeatPoint[] | null, options?: { label?: string; unit?: string }): void;
  /** Append live heat points. */
  addHeat(points: readonly HeatPoint[]): void;
  /** Price overlays on the main scale: SMA, EMA, Bollinger Bands. [] removes them. */
  setIndicators(specs: readonly IndicatorSpec[]): void;
  getIndicators(): IndicatorInfo[];
  /**
   * Drawing tools. 'level': a click puts a horizontal price line (drag it to move it; it shows how far
   * the last price is from it). 'trend' / 'zone': a drag draws a segment / a rectangle. Null turns the
   * tool off. Double-click a drawing to remove it.
   */
  setDrawTool(tool: DrawTool | null): void;
  getDrawings(): Drawing[];
  clearDrawings(): void;
  /** Draw the main series as candles, a line through the closes, or a filled area. */
  setSeriesType(type: SeriesType): void;
  /** Marks attached to bars (trades, signals, events). Null removes them. */
  setMarkers(markers: readonly Marker[] | null): void;
  addMarkers(markers: readonly Marker[]): void;
  /**
   * Comparison lines, rebased onto the main price scale at an explicit anchor bar (the 0% point).
   * The anchor is a moment in time: drag its line, or call setCompareAnchor. [] removes the lines.
   */
  setCompare(series: readonly CompareInput[]): void;
  mergeCompare(id: string, bars: readonly Bar[]): void;
  pushCompareTick(id: string, tick: Tick): void;
  setCompareAnchor(time: UTCSeconds): void;
  getCompare(): { anchor: UTCSeconds | null; mainChangePct: number | null; series: CompareInfo[] };
  /**
   * Measure mode: dragging draws a pinned measurement (Δ price, Δ %, bars, time) instead of panning.
   * Shift+drag measures at any time. Double-click a measurement to remove it.
   */
  setMeasureMode(enabled: boolean): void;
  getMeasurements(): Measurement[];
  clearMeasurements(): void;
  /** Bars with derived fields as CSV or JSON — the visible range by default. */
  exportData(options?: { range?: 'visible' | 'all'; fields?: readonly ExportField[]; format?: 'csv' | 'json' }): string;
  /** Machine-readable summary of what is on screen (for AI agents, logs, accessibility). */
  describe(range?: 'visible' | 'all'): ChartDescription | null;
  /** Bar-by-bar replay of history with no look-ahead. */
  readonly replay: ReplayControls;
  on<K extends keyof ChartEvents>(event: K, handler: (payload: ChartEvents[K]) => void): () => void;
  /** Remove every listener, observer, frame request and DOM node created by the chart. Idempotent. */
  destroy(): void;
  /** The platform-independent model, for advanced integrations and tests. */
  readonly model: ChartModel;
}

type Handlers = { [K in keyof ChartEvents]: Set<(payload: ChartEvents[K]) => void> };

export function createChart(container: HTMLElement, options: ChartOptions = {}): Chart {
  if (!container || typeof container.appendChild !== 'function') {
    throw new Error('pulse-chart: createChart(container) needs a DOM element');
  }
  const model = new ChartModel(options);
  const abort = new AbortController();
  const signal = abort.signal;
  let destroyed = false;
  let frame = 0;
  let manualSize = options.autoResize === false;

  // ---------------------------------------------------------------- DOM
  const root = document.createElement('div');
  const pageScroll = options.pageScroll === true;
  const idleTouchAction = pageScroll ? 'pan-y' : 'none';
  root.style.cssText =
    'position:relative;width:100%;height:100%;overflow:hidden;user-select:none;' +
    '-webkit-user-select:none;-webkit-tap-highlight-color:transparent;outline:none;cursor:crosshair;';
  root.style.touchAction = idleTouchAction;
  root.tabIndex = 0;
  // An interactive, keyboard-operable widget — not an image. The label carries a live text summary.
  root.setAttribute('role', 'application');
  root.setAttribute('aria-roledescription', 'interactive price chart');
  root.setAttribute('aria-label', 'Price chart. Arrow keys pan, plus and minus zoom, Home returns to the newest bar.');
  // outline:none above would hide keyboard focus; draw our own ring, only for keyboard focus.
  root.addEventListener(
    'focus',
    () => {
      let keyboard = true;
      try {
        keyboard = root.matches(':focus-visible');
      } catch {
        /* old engines: show the ring */
      }
      if (keyboard) root.style.boxShadow = 'inset 0 0 0 2px #58a6ff';
    },
    { signal },
  );
  root.addEventListener('blur', () => (root.style.boxShadow = ''), { signal });
  const mainCanvas = document.createElement('canvas');
  const overlayCanvas = document.createElement('canvas');
  for (const c of [mainCanvas, overlayCanvas]) {
    c.style.cssText = 'position:absolute;left:0;top:0;display:block;';
    root.appendChild(c);
  }
  overlayCanvas.style.pointerEvents = 'none';
  container.appendChild(root);

  const mainRenderer = new CanvasRenderer(mainCanvas, { fontFamily: options.fontFamily });
  const overlayRenderer = new CanvasRenderer(overlayCanvas, { fontFamily: options.fontFamily });

  // ------------------------------------------------------------- events
  const handlers: Handlers = {
    crosshair: new Set(),
    visibleRange: new Set(),
    click: new Set(),
    replay: new Set(),
    measure: new Set(),
    drawing: new Set(),
  };
  const emitDrawing = (): void => {
    if (!handlers.drawing.size) return;
    const list = model.getDrawings();
    handlers.drawing.forEach((h) => h(list));
  };
  const emitMeasure = (): void => {
    if (!handlers.measure.size) return;
    const list = model.getMeasures();
    handlers.measure.forEach((h) => h(list));
  };
  let lastCrosshairKey = '';
  let lastRangeKey = '';

  function emitChanges(): void {
    if (handlers.crosshair.size) {
      const info = model.crosshairInfo();
      const key = info ? info.index + ':' + info.y : '';
      if (key !== lastCrosshairKey) {
        lastCrosshairKey = key;
        handlers.crosshair.forEach((h) => h(info));
      }
    }
    if (handlers.visibleRange.size) {
      const info = model.visibleRangeInfo();
      const key = info ? info.fromIndex + ':' + info.toIndex + ':' + info.from + ':' + info.to : '';
      if (key !== lastRangeKey) {
        lastRangeKey = key;
        handlers.visibleRange.forEach((h) => h(info));
      }
    }
  }

  // --------------------------------------------------------- frame loop
  function requestFrame(): void {
    if (destroyed || frame) return;
    frame = requestAnimationFrame(draw);
  }

  function draw(): void {
    frame = 0;
    if (destroyed) return;
    syncPixelRatio();
    // buildMainScene may widen the price axis and ask for one more pass; cap the passes.
    for (let pass = 0; pass < 3 && model.mainDirty; pass++) {
      const scene = model.buildMainScene();
      if (!model.mainDirty) mainRenderer.draw(scene, false);
    }
    if (model.overlayDirty) overlayRenderer.draw(model.buildOverlayScene(), true);
    emitChanges();
    refreshLabel();
  }

  /** Keep a text equivalent of the picture for assistive tech; throttled so a live feed does not spam it. */
  let labelAt = 0;
  function refreshLabel(): void {
    const now = Date.now();
    if (now - labelAt < 5000) return;
    labelAt = now;
    const d = model.describe();
    if (!d) return;
    root.setAttribute(
      'aria-label',
      `${d.symbol || 'Price'} ${d.timeframe} chart, ${d.mode}. Last ${d.close}, ${d.changePct >= 0 ? 'up' : 'down'} ${Math.abs(d.changePct)}% over ${d.bars} bars. ` +
        `High ${d.high.price}, low ${d.low.price}. Arrow keys pan, plus and minus zoom, Home returns to the newest bar.`,
    );
  }

  function applySize(width: number, height: number): void {
    const dpr = window.devicePixelRatio || 1;
    mainRenderer.resize(width, height, dpr);
    overlayRenderer.resize(width, height, dpr);
    model.setSize(width, height, dpr);
    model.invalidate();
    // Draw synchronously: resizing a canvas clears it, waiting a frame would flash an empty chart.
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    draw();
  }

  function syncPixelRatio(): void {
    const dpr = window.devicePixelRatio || 1;
    if (dpr !== model.pixelRatio && model.width > 0) {
      mainRenderer.resize(model.width, model.height, dpr);
      overlayRenderer.resize(model.width, model.height, dpr);
      model.setSize(model.width, model.height, dpr);
      model.invalidate();
    }
  }

  function measure(): void {
    const rect = root.getBoundingClientRect();
    applySize(Math.floor(rect.width), Math.floor(rect.height));
  }

  let observer: ResizeObserver | null = null;
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(() => {
      if (!destroyed && !manualSize) measure();
    });
    observer.observe(root);
  } else {
    window.addEventListener('resize', () => !manualSize && measure(), { signal });
  }
  measure();

  // -------------------------------------------------------------- input
  const pointers = new Map<number, { x: number; y: number }>();
  let pinchDistance = 0;
  let pinchCentre = 0;
  let downAt = 0;
  let moved = 0;
  let pinnedByTap = false;
  let measureMode = false;
  let measuring = false;
  let scalingAxis = false;
  let draggingAnchor = false;
  let drawTool: DrawTool | null = null;
  let drawing = false;
  let draggingLevel = 0; // id of the level being dragged, 0 = none
  /** Grab zone of the comparison anchor: generous for a finger, tight for a mouse. */
  const nearAnchor = (p: { x: number; y: number }, touch = false): boolean => {
    const ax = model.compareAnchorX();
    return ax !== null && zone(p) === 'plot' && Math.abs(p.x - ax) <= (touch ? 22 : 8);
  };

  /** Which part of the chart a point is in. */
  function zone(p: { x: number; y: number }): 'plot' | 'pane' | 'priceAxis' | 'paneAxis' | 'corner' | 'timeAxis' {
    const L = model.layout();
    // Indicator panes sit between the price plot and the time axis: they pan and zoom like the plot,
    // but drawing, measuring and price-axis scaling belong to the price plot only.
    if (p.x > L.plotWidth) return p.y > L.chartBottom ? 'corner' : p.y > L.plotHeight ? 'paneAxis' : 'priceAxis';
    return p.y > L.chartBottom ? 'timeAxis' : p.y > L.plotHeight ? 'pane' : 'plot';
  }

  function local(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const rect = root.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  root.addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      root.setPointerCapture?.(e.pointerId);
      const start = local(e);
      pointers.set(e.pointerId, start);
      downAt = e.timeStamp;
      moved = 0;
      const at = zone(start);
      // Dragging the price axis stretches the scale — with a mouse, a pen or a finger alike.
      scalingAxis = pointers.size === 1 && at === 'priceAxis';
      draggingAnchor = pointers.size === 1 && nearAnchor(start, e.pointerType === 'touch');
      const touch = e.pointerType === 'touch';
      if (!draggingAnchor && pointers.size === 1 && at === 'plot' && (drawTool === 'trend' || drawTool === 'zone')) {
        drawing = model.beginDrawing(drawTool, start.x, start.y);
      } else if (!draggingAnchor && pointers.size === 1 && at === 'plot' && !drawTool && !measureMode && !e.shiftKey) {
        const grabbed = model.drawingAt(start.x, start.y, touch ? 14 : 6);
        if (grabbed && grabbed.type === 'level') draggingLevel = grabbed.id;
      }
      if (!drawing && !draggingLevel && !draggingAnchor && pointers.size === 1 && at === 'plot' && !drawTool && (measureMode || e.shiftKey)) {
        measuring = model.beginMeasure(start.x, start.y);
      }
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        pinchDistance = Math.hypot(a.x - b.x, a.y - b.y);
        pinchCentre = (a.x + b.x) / 2;
        model.setCrosshair(null);
        if (measuring) model.cancelMeasure(); // a second finger turns the gesture into a pinch
        measuring = false;
        if (drawing) model.cancelDrawing();
        drawing = false;
        draggingLevel = 0;
        requestFrame();
      }
      if (e.pointerType === 'mouse') root.style.cursor = 'grabbing';
    },
    { signal },
  );

  root.addEventListener(
    'pointermove',
    (e) => {
      const p = local(e);
      const prev = pointers.get(e.pointerId);
      if (!prev) {
        // Hover (mouse / pen without contact): crosshair only.
        if (e.pointerType !== 'touch') {
          model.setCrosshair(p);
          const at = zone(p);
          const overLevel = at === 'plot' && !drawTool && !measureMode && model.drawingAt(p.x, p.y)?.type === 'level';
          root.style.cursor = overLevel
            ? 'ns-resize'
            : nearAnchor(p)
            ? 'ew-resize'
            : at === 'priceAxis'
              ? 'ns-resize'
              : at === 'corner' && !model.autoScale
                ? 'pointer'
                : 'crosshair';
          requestFrame();
        }
        return;
      }
      pointers.set(e.pointerId, p);
      if ((drawing || draggingLevel) && pointers.size === 1) {
        moved += Math.abs(p.x - prev.x) + Math.abs(p.y - prev.y);
        if (drawing) model.moveDrawing(p.x, p.y);
        else model.moveLevelTo(draggingLevel, p.y);
        model.setCrosshair(p);
        requestFrame();
        return;
      }
      if (draggingAnchor && pointers.size === 1) {
        moved += Math.abs(p.x - prev.x);
        model.setCompareAnchorAtX(p.x);
        model.setCrosshair(p);
        requestFrame();
        return;
      }
      if (scalingAxis && pointers.size === 1) {
        // Dragging the price axis stretches the scale around the grabbed price; down = wider range.
        const dy = p.y - prev.y;
        moved += Math.abs(dy);
        if (dy !== 0) model.scalePriceBy(Math.exp(dy * 0.006), p.y);
        requestFrame();
        return;
      }
      if (measuring && pointers.size === 1) {
        moved += Math.abs(p.x - prev.x) + Math.abs(p.y - prev.y);
        model.moveMeasure(p.x, p.y);
        model.setCrosshair(p);
        requestFrame();
        return;
      }
      if (pointers.size === 1) {
        const dx = p.x - prev.x;
        moved += Math.abs(dx) + Math.abs(p.y - prev.y);
        if (dx !== 0) model.panBy(dx);
        // With a manual price scale the chart is a free canvas: vertical drag moves it too.
        if (!model.autoScale && p.y !== prev.y && zone(prev) === 'plot') model.panPriceBy(p.y - prev.y); // not from an indicator pane
        if (e.pointerType === 'touch') {
          if (moved > 6 && !pinnedByTap) model.setCrosshair(null);
        } else {
          model.setCrosshair(p);
        }
        requestFrame();
      } else if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const distance = Math.hypot(a.x - b.x, a.y - b.y);
        const centre = (a.x + b.x) / 2;
        if (pinchDistance > 0 && distance > 0) {
          // Anchor on the PREVIOUS centre, then move it to the new one: the point under the fingers stays under them.
          model.zoomAt(pinchCentre, distance / pinchDistance);
          model.panBy(centre - pinchCentre);
        }
        pinchDistance = distance;
        pinchCentre = centre;
        moved += 10;
        requestFrame();
      }
    },
    { signal },
  );

  const release = (e: PointerEvent): void => {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    root.releasePointerCapture?.(e.pointerId);
    pinchDistance = 0;
    if (e.pointerType === 'mouse') root.style.cursor = 'crosshair';
    if (measuring) {
      measuring = false;
      const pinned = e.type === 'pointerup' && moved > 4 ? model.endMeasure() : (model.cancelMeasure(), null);
      if (e.pointerType === 'touch') model.setCrosshair(null);
      requestFrame();
      if (pinned) emitMeasure();
      return;
    }
    const tap = e.type === 'pointerup' && moved <= 6 && e.timeStamp - downAt < 400;
    if (scalingAxis || draggingAnchor) {
      scalingAxis = false;
      draggingAnchor = false;
      return;
    }
    if (drawing || draggingLevel) {
      const wasDrawing = drawing;
      const movedLevel = draggingLevel !== 0 && moved > 0;
      drawing = false;
      draggingLevel = 0;
      const made = wasDrawing ? (e.type === 'pointerup' && moved > 4 ? model.endDrawing() : (model.cancelDrawing(), null)) : null;
      if (e.pointerType === 'touch') model.setCrosshair(null);
      requestFrame();
      if (made || movedLevel) emitDrawing();
      return;
    }
    if (tap && drawTool === 'level' && zone(local(e)) === 'plot') {
      if (model.addLevelAt(local(e).y)) emitDrawing();
      requestFrame();
      return;
    }
    if (tap && zone(local(e)) === 'corner' && !model.autoScale) {
      model.resetPriceScale(); // the AUTO badge
      requestFrame();
      return;
    }
    // Touch: a tap pins the crosshair on a bar (there is no hover on a phone); a second tap unpins it.
    if (e.pointerType === 'touch' && tap) {
      pinnedByTap = !pinnedByTap;
      model.setCrosshair(pinnedByTap ? local(e) : null);
      requestFrame();
    }
    if (tap && handlers.click.size) {
      const before = model.crosshairInfo();
      model.setCrosshair(local(e));
      const info = model.crosshairInfo();
      if (e.pointerType === 'touch' && !pinnedByTap) model.setCrosshair(null);
      if (info) handlers.click.forEach((h) => h(info));
      else if (before) model.setCrosshair(null);
    }
  };
  root.addEventListener('pointerup', release, { signal });
  root.addEventListener('pointercancel', release, { signal });
  root.addEventListener(
    'pointerleave',
    (e) => {
      if (e.pointerType !== 'touch' && !pointers.size) {
        model.setCrosshair(null);
        requestFrame();
      }
    },
    { signal },
  );

  root.addEventListener(
    'wheel',
    (e) => {
      // Embedded mode: a plain vertical wheel belongs to the page; zoom needs Ctrl/⌘ (or a pinch, which sets ctrlKey).
      if (pageScroll && !e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) return;
      e.preventDefault();
      const p = local(e);
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? model.height : 1;
      const dx = e.deltaX * unit;
      const dy = e.deltaY * unit;
      if (zone(p) === 'priceAxis') {
        model.scalePriceBy(Math.exp(dy * 0.0018), p.y);
        requestFrame();
        return;
      }
      if (e.ctrlKey || e.metaKey || Math.abs(dy) >= Math.abs(dx)) {
        // ctrlKey = trackpad pinch. Exponential mapping keeps zoom speed uniform at any scale.
        const k = e.ctrlKey ? 0.012 : 0.0018;
        model.zoomAt(p.x, Math.exp(-dy * k));
      } else {
        model.panBy(-dx);
      }
      if (!pinnedByTap) model.setCrosshair(p);
      requestFrame();
    },
    { signal, passive: false },
  );

  // Safari on macOS reports a trackpad pinch as non-standard gesture events instead of ctrl+wheel.
  // Without this the pinch zooms the whole page and the chart does nothing.
  type GestureLike = Event & { scale?: number; clientX?: number; clientY?: number };
  let gestureScale = 1;
  const onGesture = (event: Event): void => {
    const e = event as GestureLike;
    event.preventDefault();
    const scale = typeof e.scale === 'number' && e.scale > 0 ? e.scale : 1;
    if (event.type === 'gesturechange' && gestureScale > 0) {
      const p = local({ clientX: e.clientX ?? 0, clientY: e.clientY ?? 0 });
      model.zoomAt(p.x, scale / gestureScale);
      requestFrame();
    }
    gestureScale = event.type === 'gestureend' ? 1 : scale;
  };
  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
    root.addEventListener(type, onGesture, { signal, passive: false });
  }

  root.addEventListener(
    'dblclick',
    (e) => {
      const p = local(e);
      const at = zone(p);
      if (at === 'priceAxis' || at === 'corner') {
        model.resetPriceScale();
        requestFrame();
        return;
      }
      const drawn = model.drawingAt(p.x, p.y);
      if (drawn) {
        model.removeDrawing(drawn.id);
        emitDrawing();
        requestFrame();
        return;
      }
      const hit = model.measureAt(p.x, p.y);
      if (hit) {
        model.removeMeasure(hit.id);
        emitMeasure();
      } else {
        model.resetView();
      }
      requestFrame();
    },
    { signal },
  );

  root.addEventListener(
    'keydown',
    (e) => {
      const step = Math.max(40, model.layout().plotWidth * 0.1);
      switch (e.key) {
        case 'ArrowLeft':
          model.panBy(step);
          break;
        case 'ArrowRight':
          model.panBy(-step);
          break;
        case '+':
        case '=':
          model.zoomAt(model.layout().plotWidth, 1.25);
          break;
        case '-':
        case '_':
          model.zoomAt(model.layout().plotWidth, 0.8);
          break;
        case 'Home':
        case 'End':
          model.scrollToLive();
          break;
        default:
          return;
      }
      e.preventDefault();
      requestFrame();
    },
    { signal },
  );

  // -------------------------------------------------------------- replay
  let replayTimer: ReturnType<typeof setInterval> | null = null;
  let replaySpeed = 2;

  function replayState(): ReplayState | null {
    const info = model.replayInfo();
    return info
      ? { time: info.time, done: info.done, fine: info.fine, playing: replayTimer !== null, speed: replaySpeed }
      : null;
  }

  function emitReplay(): void {
    if (!handlers.replay.size) return;
    const state = replayState();
    handlers.replay.forEach((h) => h(state));
  }

  function pauseReplay(): void {
    if (replayTimer === null) return;
    clearInterval(replayTimer);
    replayTimer = null;
  }

  const replay: ReplayControls = {
    start(time, opts) {
      if (destroyed) return;
      pauseReplay();
      model.startReplay(time, opts);
      requestFrame();
      emitReplay();
    },
    setFineBars(bars, fineSeconds) {
      if (destroyed || !model.replayInfo()) return;
      model.setReplayFineBars(bars, fineSeconds);
      requestFrame();
      emitReplay();
    },
    step(count = 1) {
      if (destroyed) return false;
      const moved = model.stepReplay(count);
      if (moved) requestFrame();
      else pauseReplay();
      emitReplay();
      return moved;
    },
    play(stepsPerSecond) {
      if (destroyed || !model.replayInfo()) return;
      if (stepsPerSecond !== undefined && stepsPerSecond > 0) replaySpeed = stepsPerSecond;
      pauseReplay();
      // Timers cannot fire faster than ~60 Hz reliably: above that, take several steps per tick.
      const interval = Math.max(16, 1000 / replaySpeed);
      const perTick = Math.max(1, Math.round((replaySpeed * interval) / 1000));
      replayTimer = setInterval(() => {
        if (!model.stepReplay(perTick)) pauseReplay();
        requestFrame();
        emitReplay();
      }, interval);
      emitReplay();
    },
    pause() {
      pauseReplay();
      emitReplay();
    },
    stop() {
      pauseReplay();
      if (destroyed) return;
      model.stopReplay();
      requestFrame();
      emitReplay();
    },
    getState: replayState,
  };

  // ---------------------------------------------------------- public API
  const guard = (): boolean => !destroyed;

  const chart: Chart = {
    model,
    replay,
    setData(bars, opts) {
      if (!guard()) return;
      const wasReplaying = model.replayInfo() !== null;
      pauseReplay();
      model.setData(bars, opts);
      requestFrame();
      if (wasReplaying) emitReplay();
    },
    mergeData(bars, source) {
      if (!guard()) return 0;
      const n = model.mergeBars(bars, source);
      requestFrame();
      return n;
    },
    update(bar) {
      if (!guard()) return 'ignored';
      const r = model.applyBar(bar);
      if (r !== 'ignored') requestFrame();
      return r;
    },
    pushTick(tick) {
      if (!guard()) return 'ignored';
      const r = model.applyTick(tick);
      if (r !== 'ignored') requestFrame();
      return r;
    },
    resize(width, height) {
      if (!guard()) return;
      if (width !== undefined && height !== undefined) {
        manualSize = true;
        root.style.width = width + 'px';
        root.style.height = height + 'px';
        applySize(Math.floor(width), Math.floor(height));
      } else {
        measure();
      }
    },
    scrollToLive() {
      if (!guard()) return;
      model.scrollToLive();
      requestFrame();
    },
    resetView() {
      if (!guard()) return;
      model.resetView();
      requestFrame();
    },
    fitContent() {
      if (!guard()) return;
      model.fitContent();
      requestFrame();
    },
    setTheme(theme) {
      if (!guard()) return;
      model.setTheme(theme);
      requestFrame();
    },
    setTitle(title) {
      if (!guard()) return;
      model.setTitle(title);
      requestFrame();
    },
    setProfile(enabled) {
      if (!guard()) return;
      model.setProfile(enabled);
      requestFrame();
    },
    setHeat(points, opts) {
      if (!guard()) return;
      model.setHeat(points, opts);
      requestFrame();
    },
    addHeat(points) {
      if (!guard()) return;
      model.addHeat(points);
      requestFrame();
    },
    setIndicators(specs) {
      if (!guard()) return;
      model.setIndicators(specs);
      requestFrame();
    },
    getIndicators() {
      return guard() ? model.getIndicators() : [];
    },
    setDrawTool(tool) {
      if (!guard()) return;
      drawTool = tool === 'level' || tool === 'trend' || tool === 'zone' ? tool : null;
      if (drawing) {
        drawing = false;
        model.cancelDrawing();
        requestFrame();
      }
      // Drawing needs vertical drags even in an embedded (pageScroll) chart.
      root.style.touchAction = drawTool || measureMode ? 'none' : idleTouchAction;
    },
    getDrawings() {
      return guard() ? model.getDrawings() : [];
    },
    clearDrawings() {
      if (!guard()) return;
      model.clearDrawings();
      requestFrame();
      emitDrawing();
    },
    setSeriesType(type) {
      if (!guard()) return;
      model.setSeriesType(type);
      requestFrame();
    },
    setMarkers(markers) {
      if (!guard()) return;
      model.setMarkers(markers);
      requestFrame();
    },
    addMarkers(markers) {
      if (!guard()) return;
      model.addMarkers(markers);
      requestFrame();
    },
    setCompare(series) {
      if (!guard()) return;
      model.setCompare(series);
      requestFrame();
    },
    mergeCompare(id, bars) {
      if (!guard()) return;
      model.mergeCompare(id, bars);
      requestFrame();
    },
    pushCompareTick(id, tick) {
      if (!guard()) return;
      model.applyCompareTick(id, tick);
      requestFrame();
    },
    setCompareAnchor(time) {
      if (!guard()) return;
      model.setCompareAnchor(time);
      requestFrame();
    },
    getCompare() {
      return model.getCompare();
    },
    setMeasureMode(enabled) {
      if (!guard()) return;
      measureMode = enabled;
      // Measuring needs vertical drags even in an embedded chart.
      root.style.touchAction = enabled || drawTool ? 'none' : idleTouchAction;
      if (!enabled && measuring) {
        measuring = false;
        model.cancelMeasure();
        requestFrame();
      }
    },
    getMeasurements() {
      return guard() ? model.getMeasures() : [];
    },
    clearMeasurements() {
      if (!guard()) return;
      model.clearMeasures();
      requestFrame();
      emitMeasure();
    },
    exportData(opts) {
      return guard() ? model.exportData(opts) : '';
    },
    describe(range) {
      return guard() ? model.describe(range) : null;
    },
    on(event, handler) {
      if (destroyed) return () => {}; // a dead chart must not hold on to callbacks
      const set = handlers[event] as Set<typeof handler>;
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      abort.abort(); // removes every DOM listener registered above
      observer?.disconnect();
      observer = null;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      pauseReplay();
      pointers.clear();
      handlers.crosshair.clear();
      handlers.visibleRange.clear();
      handlers.click.clear();
      handlers.replay.clear();
      handlers.measure.clear();
      handlers.drawing.clear();
      model.stopReplay();
      model.dispose(); // drop every series and layer so a leaked chart reference cannot pin megabytes
      // Release canvas backing stores right away instead of waiting for GC.
      mainCanvas.width = mainCanvas.height = 0;
      overlayCanvas.width = overlayCanvas.height = 0;
      root.remove();
    },
  };
  return chart;
}
