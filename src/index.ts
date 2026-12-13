/** Public entry point of the library. Everything a consumer may import is re-exported from here. */
export { createChart } from './host/chart.ts';
export type { Chart, ChartOptions, ChartEvents, ReplayControls, ReplayState } from './host/chart.ts';

// Platform-independent core: usable without a browser (tests, server-side analysis, other renderers).
export { ChartModel } from './core/chart-model.ts';
export type {
  ChartModelOptions,
  ChartDescription,
  CompareInfo,
  CompareInput,
  CrosshairInfo,
  IndicatorInfo,
  IndicatorSpec,
  Drawing,
  DrawTool,
  Marker,
  SeriesType,
  VisibleRangeInfo,
  Layout,
  Measurement,
  MeasurementStats,
} from './core/chart-model.ts';
export { EXPORT_FIELDS, DEFAULT_EXPORT_FIELDS, exportRows, summarizeRange, toCSV } from './core/export.ts';
export type { ExportField, ExportRow, RangeSummary } from './core/export.ts';
export { BarStore, findGaps } from './core/bar-store.ts';
export { Replay } from './core/replay.ts';
export { timeAtPrice } from './core/profile.ts';
export { sma, ema, bollinger } from './core/indicators.ts';
export type { Bands } from './core/indicators.ts';
export type { HeatPoint, PriceProfile } from './core/profile.ts';
export type { ReplayOptions } from './core/replay.ts';
export type { Gap } from './core/bar-store.ts';
export { DARK_THEME, LIGHT_THEME } from './core/theme.ts';
export type { Theme } from './core/theme.ts';
export type { Scene, Command } from './core/scene.ts';
export type { Bar, Tick, Timeframe, UTCSeconds, BarSource, UpdateResult } from './core/types.ts';
export { TIMEFRAMES, timeframeSeconds, alignToTimeframe } from './core/types.ts';

// Rendering backend (swap this to port the chart to another platform).
export { CanvasRenderer } from './render/canvas-renderer.ts';
// Headless renderer: the same scene as an SVG string, no DOM needed (snapshots, reports, tests).
export { renderSceneToSVG } from './render/svg-renderer.ts';
export type { SvgRenderOptions } from './render/svg-renderer.ts';

// Feed contract (data adapters live outside the chart).
export type { Feed, FeedHandlers, FeedStatus, FeedState, HistoryRequest } from './feed/types.ts';
