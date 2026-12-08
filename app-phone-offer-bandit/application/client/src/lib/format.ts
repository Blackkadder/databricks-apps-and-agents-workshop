import { COUNTRIES, formatMoney, type CountryCode } from '../../../shared/states';

const pct1 = new Intl.NumberFormat('en-US', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 });
const pct0 = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 0 });
const int = new Intl.NumberFormat('en-US');
const dateTimeByZone = new Map<string, Intl.DateTimeFormat>();
function dateTimeIn(timeZone: string): Intl.DateTimeFormat {
  let f = dateTimeByZone.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    dateTimeByZone.set(timeZone, f);
  }
  return f;
}
const dateOnly = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });

const valid = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n);

export const fmtPct = (n: number | null | undefined) => (valid(n) ? pct1.format(n) : '-');
export const fmtProb = (n: number | null | undefined) => (valid(n) ? pct0.format(n) : '-');
/** Money in the country's currency (MX$ / US$). */
export const fmtMoney = (n: number | null | undefined, country: CountryCode) => formatMoney(n, country);
export const fmtInt = (n: number | null | undefined) => (valid(n) ? int.format(n) : '-');

/** Timestamps are shown in the country's business time zone (Mexico City or New York). */
export const fmtDateTime = (iso: string | null | undefined, country: CountryCode) =>
  iso ? dateTimeIn(COUNTRIES[country].timeZone).format(new Date(iso)) : '-';

/** YYYY-MM-DD shown as "5 Jan 2027" without time-zone drift. */
export const fmtDate = (isoDate: string | null | undefined) =>
  isoDate ? dateOnly.format(new Date(`${isoDate}T00:00:00Z`)) : '-';

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}
