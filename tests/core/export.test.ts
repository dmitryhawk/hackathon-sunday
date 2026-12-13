import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BarStore } from '../../src/core/bar-store.ts';
import { EXPORT_FIELDS, exportRows, isoUTC, summarizeRange, toCSV } from '../../src/core/export.ts';
import { timeAtPrice } from '../../src/core/profile.ts';

function store(): BarStore {
  const s = new BarStore();
  s.setAll([
    { time: 1797152400, open: 100, high: 110, low: 95, close: 105 },
    { time: 1797152460, open: 105, high: 106, low: 99, close: 100 },
    { time: 1797152700, open: 100, high: 100, low: 100, close: 100 }, // 3 bars missing before this one
  ]);
  return s;
}

test('isoUTC formats without Date', () => {
  assert.equal(isoUTC(0), '1970-01-01T00:00:00Z');
  assert.equal(isoUTC(1797152400), new Date(1797152400 * 1000).toISOString().replace('.000', ''));
});

test('exportRows computes every derived field', () => {
  const rows = exportRows(store(), 0, 99, 60, EXPORT_FIELDS);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    time: 1797152400,
    datetime: isoUTC(1797152400),
    open: 100,
    high: 110,
    low: 95,
    close: 105,
    volume: 0,
    direction: 'bull',
    range: 15,
    body: 5,
    upper_wick: 5,
    lower_wick: 5,
    change: '',
    change_pct: '',
    source: 'history',
    missing_before: 0,
  });
  assert.equal(rows[1].direction, 'bear');
  assert.equal(rows[1].change, -5);
  assert.equal(rows[1].change_pct, -4.7619);
  assert.equal(rows[2].direction, 'doji');
  assert.equal(rows[2].missing_before, 3);
});

test('exportRows honours the field list and its order; toCSV is RFC 4180', () => {
  const fields = ['close', 'datetime', 'direction'] as const;
  const rows = exportRows(store(), 0, 1, 60, fields);
  assert.deepEqual(Object.keys(rows[0]), ['close', 'datetime', 'direction']);
  const csv = toCSV(rows, fields);
  assert.equal(csv, `close,datetime,direction\r\n105,${isoUTC(1797152400)},bull\r\n100,${isoUTC(1797152460)},bear\r\n`);
});

test('toCSV quotes separators and neutralises spreadsheet formulas', () => {
  const csv = toCSV([{ source: '=HYPERLINK("x")' }, { source: 'a,b' }, { source: -5 as unknown as string }], ['source']);
  assert.equal(csv, 'source\r\n"\'=HYPERLINK(""x"")"\r\n"a,b"\r\n-5\r\n');
});

test('summarizeRange describes the range and its data quality', () => {
  const s = store();
  s.applyTick({ time: 1797152765, price: 101 }, 60); // a live, unconfirmed bar
  const sum = summarizeRange(s, 0, s.size - 1, 60)!;
  assert.equal(sum.bars, 4);
  assert.equal(sum.open, 100);
  assert.equal(sum.close, 101);
  assert.equal(sum.changePct, 1);
  assert.deepEqual(sum.high, { price: 110, at: isoUTC(1797152400) });
  assert.deepEqual(sum.low, { price: 95, at: isoUTC(1797152400) });
  assert.equal(sum.bullShare, 0.25);
  assert.deepEqual(sum.missingIntervals, [{ from: isoUTC(1797152520), to: isoUTC(1797152640), bars: 3 }]);
  assert.equal(sum.unconfirmedBars, 1);
  assert.ok(sum.valueArea.low <= sum.pointOfControl && sum.pointOfControl <= sum.valueArea.high);
  assert.equal(summarizeRange(new BarStore(), 0, 10, 60), null);
});

test('timeAtPrice: each bar contributes one unit of time; POC is where bars overlap', () => {
  const s = new BarStore();
  s.setAll([
    { time: 0, open: 10, high: 20, low: 10, close: 20 },
    { time: 60, open: 18, high: 22, low: 18, close: 22 },
    { time: 120, open: 19, high: 21, low: 19, close: 21 },
  ]);
  const p = timeAtPrice(s, 0, 2, 10, 22, 12)!;
  let total = 0;
  for (let i = 0; i < p.count; i++) total += p.bins[i];
  assert.ok(Math.abs(total - 3) < 1e-9, 'three bars → three units of time');
  const pocPrice = 10 + (p.poc + 0.5);
  assert.ok(pocPrice > 18 && pocPrice < 21, 'POC lies where all three bars overlap');
  assert.ok(p.valueLow <= p.poc && p.poc <= p.valueHigh);
  assert.equal(timeAtPrice(s, 0, 2, 5, 5, 10), null);
});
