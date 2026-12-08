import { describe, expect, it } from 'vitest';
import {
  COUNTRIES,
  COUNTRY_CODES,
  DEFAULT_COUNTRY,
  MX_STATES,
  US_STATES,
  allStateKeys,
  formatMoney,
  isCountryCode,
  isStateCode,
  parseCountry,
  stateCodes,
  stateName,
} from './states';
import { todayIn } from './offers';

describe('countries', () => {
  it('allows exactly US and MX, US first (switcher order) and US by default', () => {
    expect(COUNTRY_CODES).toEqual(['US', 'MX']);
    expect(DEFAULT_COUNTRY).toBe('US');
    expect(isCountryCode('MX')).toBe(true);
    expect(isCountryCode('US')).toBe(true);
    for (const bad of ['mx', 'CA', 'MEX', '', null, undefined, 1]) expect(isCountryCode(bad)).toBe(false);
  });

  it('parses ?country= case-insensitively and falls back to US', () => {
    expect(parseCountry('us')).toBe('US');
    expect(parseCountry(' US ')).toBe('US');
    expect(parseCountry('MX')).toBe('MX');
    expect(parseCountry('mx')).toBe('MX');
    expect(parseCountry('CA')).toBe('US');
    expect(parseCountry(null)).toBe('US');
    expect(parseCountry('')).toBe('US');
    expect(parseCountry('xx', 'MX')).toBe('MX');
  });

  it('has the per-country metadata of the data contract', () => {
    expect(COUNTRIES.MX).toMatchObject({
      currency: 'MXN',
      timeZone: 'America/Mexico_City',
      geojsonPath: '/mx_states.geojson',
      name: 'Mexico',
    });
    expect(COUNTRIES.US).toMatchObject({
      currency: 'USD',
      timeZone: 'America/New_York',
      geojsonPath: '/us_states.geojson',
      name: 'United States',
    });
  });

  it('fits the contiguous 48 for the US, which leaves Alaska and Hawaii outside the initial view', () => {
    const [[south, west], [north, east]] = COUNTRIES.US.fitBounds;
    expect(south).toBeGreaterThan(22); // Hawaii is at ~19-22N
    expect(north).toBeLessThan(51); // Alaska starts at ~51N
    expect(west).toBeGreaterThan(-130);
    expect(east).toBeLessThan(-60);
    expect(COUNTRIES.US.minZoom).toBeLessThanOrEqual(3); // zoom out far enough to pan to AK / HI
  });

  it('computes "today" in each country zone', () => {
    // 05:30 UTC on Dec 9 is still Dec 8 in Mexico City (UTC-6) but already Dec 9 in New York (UTC-5).
    const now = new Date('2026-12-09T05:30:00Z');
    expect(todayIn(COUNTRIES.MX.timeZone, now)).toBe('2026-12-08');
    expect(todayIn(COUNTRIES.US.timeZone, now)).toBe('2026-12-09');
  });
});

describe('states', () => {
  it('lists the 32 MX ISO codes and the 50 US states plus DC (USPS)', () => {
    expect(MX_STATES).toHaveLength(32);
    expect(US_STATES).toHaveLength(51);
    expect(new Set(stateCodes('US')).size).toBe(51);
    expect(stateCodes('US').every((c) => /^[A-Z]{2}$/.test(c))).toBe(true);
    expect(stateCodes('MX').every((c) => /^[A-Z]{3}$/.test(c))).toBe(true);
    expect(stateCodes('US')).toEqual(expect.arrayContaining(['DC', 'AK', 'HI', 'TX', 'CA', 'NY']));
    expect(stateCodes('US')).not.toContain('PR');
  });

  it('validates a state against its own country only', () => {
    expect(isStateCode('US', 'TX')).toBe(true);
    expect(isStateCode('US', 'DC')).toBe(true);
    expect(isStateCode('US', 'JAL')).toBe(false);
    expect(isStateCode('US', 'PR')).toBe(false);
    expect(isStateCode('US', 'tx')).toBe(false);
    expect(isStateCode('MX', 'JAL')).toBe(true);
    expect(isStateCode('MX', 'TX')).toBe(false);
  });

  it('names states per country', () => {
    expect(stateName('US', 'TX')).toBe('Texas');
    expect(stateName('US', 'DC')).toBe('District of Columbia');
    expect(stateName('MX', 'NLE')).toBe('Nuevo León');
    expect(stateName('US', 'ZZ')).toBe('ZZ');
  });

  it('builds 83 unique (country, state) seed keys', () => {
    const keys = allStateKeys();
    expect(keys).toHaveLength(83);
    expect(keys.filter((k) => k.country === 'MX')).toHaveLength(32);
    expect(keys.filter((k) => k.country === 'US')).toHaveLength(51);
    expect(new Set(keys.map((k) => `${k.country}:${k.state}`)).size).toBe(83);
  });
});

describe('formatMoney', () => {
  it('uses MX$ for Mexico and US$ for the United States, whole units', () => {
    expect(formatMoney(812.5, 'MX')).toBe('MX$813');
    expect(formatMoney(1250, 'MX')).toBe('MX$1,250');
    expect(formatMoney(812.5, 'US')).toBe('US$813');
    expect(formatMoney(1250, 'US')).toBe('US$1,250');
    expect(formatMoney(0, 'US')).toBe('US$0');
  });

  it('keeps the sign before the prefix and shows "-" for missing values', () => {
    expect(formatMoney(-12, 'US')).toBe('-US$12');
    expect(formatMoney(-12, 'MX')).toBe('-MX$12');
    expect(formatMoney(null, 'MX')).toBe('-');
    expect(formatMoney(undefined, 'US')).toBe('-');
    expect(formatMoney(Number.NaN, 'US')).toBe('-');
  });
});
