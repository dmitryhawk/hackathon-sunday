import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  backoffMs, buildHistoryQuery, clampLimit, formatDatetimeUTC, interpretHistoryResponse, isTimeframe,
  normalizeBars, parseDatetimeUTC, parsePriceEvent, toInterval,
} from '../../server/twelvedata.ts';

test('timeframes map to Twelve Data intervals', () => {
  const expected = { '1m': '1min', '5m': '5min', '15m': '15min', '30m': '30min', '1h': '1h', '4h': '4h', '1d': '1day' } as const;
  for (const [tf, interval] of Object.entries(expected)) assert.equal(toInterval(tf as keyof typeof expected), interval);
  assert.equal(isTimeframe('1m'), true);
  assert.equal(isTimeframe('2m'), false);
  assert.equal(isTimeframe('toString'), false);
  assert.throws(() => toInterval('2m' as never));
});

test('datetime strings are parsed as UTC regardless of the machine time zone', () => {
  assert.equal(parseDatetimeUTC('2026-12-13 08:46:00'), Date.UTC(2026, 11, 13, 8, 46, 0) / 1000);
  assert.equal(parseDatetimeUTC('2026-12-13T08:46:00'), 1797151560);
  assert.equal(parseDatetimeUTC('2026-12-13'), Date.UTC(2026, 11, 13) / 1000);
  assert.equal(parseDatetimeUTC('1970-01-01 00:00:00'), 0);
  for (const bad of ['', 'yesterday', '2026-13-01', '2026-12-13 25:00:00', null, 42]) assert.ok(Number.isNaN(parseDatetimeUTC(bad)));
  assert.equal(formatDatetimeUTC(1797151560), '2026-12-13T08:46:00');
});

test('normalizeBars: desc → asc, strings → numbers, volume only when present', () => {
  const bars = normalizeBars(
    [
      { datetime: '2026-12-13 08:46:00', open: '48449.99', high: '48450', low: '48400', close: '48400' },
      { datetime: '2026-12-13 08:45:00', open: '48435.45', high: '48450', low: '48423.9', close: '48449.99', volume: '12' },
      { datetime: '2026-12-13 08:44:00', open: '48426.55', high: '48435.45', low: '48414.27', close: '48435.44' },
    ],
    '1m',
  );
  assert.deepEqual(bars.map((b) => b.time), [1797151440, 1797151500, 1797151560]);
  assert.deepEqual(bars[2], { time: 1797151560, open: 48449.99, high: 48450, low: 48400, close: 48400 });
  assert.equal(bars[1].volume, 12);
  assert.equal('volume' in bars[0], false);
  for (const b of bars) for (const v of [b.open, b.high, b.low, b.close]) assert.equal(typeof v, 'number');
});

test('normalizeBars: duplicates collapse (later row wins), broken rows are dropped', () => {
  const bars = normalizeBars(
    [
      { datetime: '2026-12-13 08:00:00', open: '1', high: '2', low: '0.5', close: '1.5' },
      { datetime: '2026-12-13 08:00:00', open: '1', high: '3', low: '0.5', close: '2.5' },
      { datetime: 'garbage', open: '1', high: '2', low: '0.5', close: '1.5' },
      { datetime: '2026-12-13 08:01:00', open: null, high: '2', low: '0.5', close: '1.5' },
      { datetime: '2026-12-13 08:02:00', open: '', high: '2', low: '0.5', close: '1.5' },
      null,
      'row',
    ],
    '1m',
  );
  assert.equal(bars.length, 1);
  assert.equal(bars[0].close, 2.5);
  assert.deepEqual(normalizeBars(undefined, '1m'), []);
  assert.deepEqual(normalizeBars({}, '1m'), []);
});

test('normalizeBars: daily bars, grid alignment, high/low sanity, before/from/limit', () => {
  const daily = normalizeBars([{ datetime: '2026-12-13', open: '1', high: '2', low: '0.5', close: '1.5' }], '1d');
  assert.equal(daily[0].time, Date.UTC(2026, 11, 13) / 1000);
  const odd = normalizeBars([{ datetime: '2026-12-13 08:07:30', open: '5', high: '4', low: '6', close: '5.5' }], '5m');
  assert.equal(odd[0].time, parseDatetimeUTC('2026-12-13 08:05:00'));
  assert.equal(odd[0].high, 5.5);
  assert.equal(odd[0].low, 5);
  const rows = [0, 1, 2, 3, 4].map((i) => ({ datetime: `2026-12-13 08:0${i}:00`, open: '1', high: '1', low: '1', close: '1' }));
  const t = (s: string) => parseDatetimeUTC(s);
  assert.deepEqual(normalizeBars(rows, '1m', { before: t('2026-12-13 08:03:00') }).map((b) => b.time), [t('2026-12-13 08:00:00'), t('2026-12-13 08:01:00'), t('2026-12-13 08:02:00')]);
  assert.equal(normalizeBars(rows, '1m', { from: t('2026-12-13 08:03:00') }).length, 2);
  assert.deepEqual(normalizeBars(rows, '1m', { limit: 2 }).map((b) => b.time), [t('2026-12-13 08:03:00'), t('2026-12-13 08:04:00')]);
});

test('history query: always asc + UTC, before is exclusive, limit is clamped', () => {
  const q = buildHistoryQuery({ symbol: 'BTC/USD', timeframe: '1m', limit: 99999, before: 1797151560, from: 1797148800 });
  assert.equal(q.get('symbol'), 'BTC/USD');
  assert.equal(q.get('interval'), '1min');
  assert.equal(q.get('order'), 'asc');
  assert.equal(q.get('timezone'), 'UTC');
  assert.equal(q.get('outputsize'), '5000');
  assert.equal(q.get('end_date'), '2026-12-13T08:45:00');
  assert.equal(q.get('start_date'), '2026-12-13T08:00:00');
  assert.equal(q.has('apikey'), false);
  assert.equal(buildHistoryQuery({ symbol: 'BTC/USD', timeframe: '1h' }).get('outputsize'), '500');
  assert.equal(clampLimit(0), 1);
  assert.equal(clampLimit(NaN), 500);
});

test('vendor response: ok, "no data" → [], other errors surface', () => {
  const req = { symbol: 'BTC/USD', timeframe: '1m' as const };
  const ok = interpretHistoryResponse({ status: 'ok', values: [{ datetime: '2026-12-13 08:46:00', open: '1', high: '1', low: '1', close: '1' }] }, req);
  assert.equal(ok.ok && ok.bars.length, 1);
  const empty = interpretHistoryResponse({ code: 400, message: 'No data is available on the specified dates. Try setting different start/end dates.', status: 'error' }, req);
  assert.deepEqual(empty, { ok: true, bars: [] });
  const bad = interpretHistoryResponse({ code: 400, message: 'Invalid **interval** provided', status: 'error' }, req);
  assert.deepEqual(bad, { ok: false, code: 400, message: 'Invalid interval provided' });
  const limit = interpretHistoryResponse({ code: 429, message: 'You have run out of API credits', status: 'error' }, req);
  assert.equal(!limit.ok && limit.code, 429);
  assert.equal(interpretHistoryResponse(null, req).ok, false);
  assert.equal(interpretHistoryResponse({ status: 'ok' }, req).ok, false);
});

test('price events: seconds, milliseconds, junk', () => {
  assert.deepEqual(parsePriceEvent({ event: 'price', symbol: 'BTC/USD', timestamp: 1797151566, price: 48400.5 }), { symbol: 'BTC/USD', time: 1797151566, price: 48400.5 });
  assert.equal(parsePriceEvent({ event: 'price', symbol: 'BTC/USD', timestamp: 1797151566123, price: '48400.5' })?.time, 1797151566.123);
  assert.equal(parsePriceEvent({ event: 'subscribe-status', status: 'ok' }), null);
  assert.equal(parsePriceEvent({ event: 'price', symbol: 'BTC/USD', timestamp: 1, price: 'x' }), null);
  assert.equal(parsePriceEvent('price'), null);
});

test('backoff doubles and is capped', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((n) => backoffMs(n)), [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
});
