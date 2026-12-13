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
import type { ChartModelOptions, CrosshairInfo, VisibleRangeInfo } from '../core/chart-model.ts';
import type { Theme } from '../core/theme.ts';
import type { Bar, BarSource, Tick, Timeframe, UpdateResult } from '../core/types.ts';
import { CanvasRenderer } from '../render/canvas-renderer.ts';

export interface ChartOptions extends ChartModelOptions {
  /** CSS font-family for all chart text. */
  fontFamily?: string;
  /** Set to false to manage size yourself via chart.resize(w, h). Default: follow the container. */
  autoResize?: boolean;
}

export interface ChartEvents {
  /** Fired when the crosshair moves to another bar/price or hides (null). */
  crosshair: CrosshairInfo | null;
  /** Fired when the visible bars change (pan, zoom, resize, new data). */
  visibleRange: VisibleRangeInfo | null;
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
  root.style.cssText =
    'position:relative;width:100%;height:100%;overflow:hidden;touch-action:none;user-select:none;' +
    '-webkit-user-select:none;-webkit-tap-highlight-color:transparent;outline:none;cursor:crosshair;';
  root.tabIndex = 0;
  root.setAttribute('role', 'img');
  root.setAttribute('aria-label', 'Price chart');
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
  const handlers: Handlers = { crosshair: new Set(), visibleRange: new Set() };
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

  function local(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const rect = root.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  root.addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      root.setPointerCapture?.(e.pointerId);
      pointers.set(e.pointerId, local(e));
      downAt = e.timeStamp;
      moved = 0;
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        pinchDistance = Math.hypot(a.x - b.x, a.y - b.y);
        pinchCentre = (a.x + b.x) / 2;
        model.setCrosshair(null);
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
          requestFrame();
        }
        return;
      }
      pointers.set(e.pointerId, p);
      if (pointers.size === 1) {
        const dx = p.x - prev.x;
        moved += Math.abs(dx) + Math.abs(p.y - prev.y);
        if (dx !== 0) model.panBy(dx);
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
          model.zoomAt(centre, distance / pinchDistance);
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
    // Touch: a tap pins the crosshair on a bar (there is no hover on a phone); a second tap unpins it.
    if (e.pointerType === 'touch' && e.type === 'pointerup' && moved <= 6 && e.timeStamp - downAt < 400) {
      pinnedByTap = !pinnedByTap;
      model.setCrosshair(pinnedByTap ? local(e) : null);
      requestFrame();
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
      e.preventDefault();
      const p = local(e);
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? model.height : 1;
      const dx = e.deltaX * unit;
      const dy = e.deltaY * unit;
      if (e.ctrlKey || Math.abs(dy) >= Math.abs(dx)) {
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

  root.addEventListener(
    'dblclick',
    () => {
      model.resetView();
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

  // ---------------------------------------------------------- public API
  const guard = (): boolean => !destroyed;

  const chart: Chart = {
    model,
    setData(bars, opts) {
      if (!guard()) return;
      model.setData(bars, opts);
      requestFrame();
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
    on(event, handler) {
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
      pointers.clear();
      handlers.crosshair.clear();
      handlers.visibleRange.clear();
      model.store.clear(); // drop the series so a leaked chart reference cannot pin megabytes
      // Release canvas backing stores right away instead of waiting for GC.
      mainCanvas.width = mainCanvas.height = 0;
      overlayCanvas.width = overlayCanvas.height = 0;
      root.remove();
    },
  };
  return chart;
}
