/**
 * Calendar math and label formatting without Date/Intl, so it behaves identically in a browser,
 * in Node and in a Dart port. All inputs are UNIX seconds; `offsetMinutes` shifts UTC to a display zone.
 */
import type { UTCSeconds } from './types.ts';

export interface CivilTime {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Days-to-civil conversion (Howard Hinnant's algorithm), valid for the whole proleptic Gregorian calendar. */
export function civilFromUnix(time: UTCSeconds, offsetMinutes = 0): CivilTime {
  const s = Math.floor(time) + offsetMinutes * 60;
  const days = Math.floor(s / 86400);
  const rem = s - days * 86400;
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  return {
    year,
    month,
    day,
    hour: Math.floor(rem / 3600),
    minute: Math.floor((rem % 3600) / 60),
    second: rem % 60,
    weekday: (((days % 7) + 7 + 4) % 7), // 1970-01-01 was a Thursday
  };
}

const pad2 = (n: number): string => (n < 10 ? '0' + n : '' + n);

/** "14:05" */
export function formatClock(time: UTCSeconds, offsetMinutes = 0): string {
  const c = civilFromUnix(time, offsetMinutes);
  return pad2(c.hour) + ':' + pad2(c.minute);
}

/** "13 Dec" */
export function formatDay(time: UTCSeconds, offsetMinutes = 0): string {
  const c = civilFromUnix(time, offsetMinutes);
  return c.day + ' ' + MONTHS[c.month - 1];
}

/** "Dec 2026" */
export function formatMonth(time: UTCSeconds, offsetMinutes = 0): string {
  const c = civilFromUnix(time, offsetMinutes);
  return MONTHS[c.month - 1] + ' ' + c.year;
}

/** "13 Dec 2026 14:05" — used by the crosshair label and tooltips. Daily bars omit the clock. */
export function formatFull(time: UTCSeconds, offsetMinutes = 0, withClock = true): string {
  const c = civilFromUnix(time, offsetMinutes);
  const date = c.day + ' ' + MONTHS[c.month - 1] + ' ' + c.year;
  return withClock ? date + ' ' + pad2(c.hour) + ':' + pad2(c.minute) : date;
}

/** Fixed decimals with thousands separators: 48400.5 → "48,400.50". */
export function formatPrice(value: number, decimals: number): string {
  if (!Number.isFinite(value)) return '—';
  const fixed = Math.abs(value).toFixed(decimals);
  const dot = fixed.indexOf('.');
  const int = dot < 0 ? fixed : fixed.slice(0, dot);
  const frac = dot < 0 ? '' : fixed.slice(dot);
  let out = '';
  for (let i = 0; i < int.length; i++) {
    if (i > 0 && (int.length - i) % 3 === 0) out += ',';
    out += int[i];
  }
  return (value < 0 ? '-' : '') + out + frac;
}

/** Sensible default precision for a price level when the user did not set one. */
export function autoDecimals(price: number): number {
  const p = Math.abs(price);
  if (p >= 100) return 2;
  if (p >= 1) return 4;
  if (p >= 0.01) return 5;
  return 8;
}
