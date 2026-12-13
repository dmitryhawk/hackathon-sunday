/** Public entry point of the library. Everything a consumer may import is re-exported from here. */
export type { Bar, Tick, Timeframe, UTCSeconds, BarSource, UpdateResult } from './core/types.ts';
export { TIMEFRAMES, timeframeSeconds, alignToTimeframe } from './core/types.ts';
export type { Feed, FeedHandlers, FeedStatus, FeedState, HistoryRequest } from './feed/types.ts';
