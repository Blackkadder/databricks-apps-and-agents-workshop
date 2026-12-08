/**
 * Countries and their states. `(country_code, state_code)` joins the GeoJSON (`properties.state_code`),
 * Delta (`country_code`, `state_code`) and Lakebase (`app.offer_split`).
 *
 * - MX: the 32 federal entities, ISO 3166-2:MX codes without the `MX-` prefix.
 * - US: the 50 states plus DC, USPS 2-letter codes.
 */
export const MX_STATES = [
  { code: 'AGU', name: 'Aguascalientes' },
  { code: 'BCN', name: 'Baja California' },
  { code: 'BCS', name: 'Baja California Sur' },
  { code: 'CAM', name: 'Campeche' },
  { code: 'CHP', name: 'Chiapas' },
  { code: 'CHH', name: 'Chihuahua' },
  { code: 'CMX', name: 'Ciudad de México' },
  { code: 'COA', name: 'Coahuila' },
  { code: 'COL', name: 'Colima' },
  { code: 'DUR', name: 'Durango' },
  { code: 'GUA', name: 'Guanajuato' },
  { code: 'GRO', name: 'Guerrero' },
  { code: 'HID', name: 'Hidalgo' },
  { code: 'JAL', name: 'Jalisco' },
  { code: 'MEX', name: 'Estado de México' },
  { code: 'MIC', name: 'Michoacán' },
  { code: 'MOR', name: 'Morelos' },
  { code: 'NAY', name: 'Nayarit' },
  { code: 'NLE', name: 'Nuevo León' },
  { code: 'OAX', name: 'Oaxaca' },
  { code: 'PUE', name: 'Puebla' },
  { code: 'QUE', name: 'Querétaro' },
  { code: 'ROO', name: 'Quintana Roo' },
  { code: 'SLP', name: 'San Luis Potosí' },
  { code: 'SIN', name: 'Sinaloa' },
  { code: 'SON', name: 'Sonora' },
  { code: 'TAB', name: 'Tabasco' },
  { code: 'TAM', name: 'Tamaulipas' },
  { code: 'TLA', name: 'Tlaxcala' },
  { code: 'VER', name: 'Veracruz' },
  { code: 'YUC', name: 'Yucatán' },
  { code: 'ZAC', name: 'Zacatecas' },
] as const;

export const US_STATES = [
  { code: 'AL', name: 'Alabama' },
  { code: 'AK', name: 'Alaska' },
  { code: 'AZ', name: 'Arizona' },
  { code: 'AR', name: 'Arkansas' },
  { code: 'CA', name: 'California' },
  { code: 'CO', name: 'Colorado' },
  { code: 'CT', name: 'Connecticut' },
  { code: 'DE', name: 'Delaware' },
  { code: 'DC', name: 'District of Columbia' },
  { code: 'FL', name: 'Florida' },
  { code: 'GA', name: 'Georgia' },
  { code: 'HI', name: 'Hawaii' },
  { code: 'ID', name: 'Idaho' },
  { code: 'IL', name: 'Illinois' },
  { code: 'IN', name: 'Indiana' },
  { code: 'IA', name: 'Iowa' },
  { code: 'KS', name: 'Kansas' },
  { code: 'KY', name: 'Kentucky' },
  { code: 'LA', name: 'Louisiana' },
  { code: 'ME', name: 'Maine' },
  { code: 'MD', name: 'Maryland' },
  { code: 'MA', name: 'Massachusetts' },
  { code: 'MI', name: 'Michigan' },
  { code: 'MN', name: 'Minnesota' },
  { code: 'MS', name: 'Mississippi' },
  { code: 'MO', name: 'Missouri' },
  { code: 'MT', name: 'Montana' },
  { code: 'NE', name: 'Nebraska' },
  { code: 'NV', name: 'Nevada' },
  { code: 'NH', name: 'New Hampshire' },
  { code: 'NJ', name: 'New Jersey' },
  { code: 'NM', name: 'New Mexico' },
  { code: 'NY', name: 'New York' },
  { code: 'NC', name: 'North Carolina' },
  { code: 'ND', name: 'North Dakota' },
  { code: 'OH', name: 'Ohio' },
  { code: 'OK', name: 'Oklahoma' },
  { code: 'OR', name: 'Oregon' },
  { code: 'PA', name: 'Pennsylvania' },
  { code: 'RI', name: 'Rhode Island' },
  { code: 'SC', name: 'South Carolina' },
  { code: 'SD', name: 'South Dakota' },
  { code: 'TN', name: 'Tennessee' },
  { code: 'TX', name: 'Texas' },
  { code: 'UT', name: 'Utah' },
  { code: 'VT', name: 'Vermont' },
  { code: 'VA', name: 'Virginia' },
  { code: 'WA', name: 'Washington' },
  { code: 'WV', name: 'West Virginia' },
  { code: 'WI', name: 'Wisconsin' },
  { code: 'WY', name: 'Wyoming' },
] as const;

/** Allowlist, in switcher order (US first). */
export const COUNTRY_CODES = ['US', 'MX'] as const;
export type CountryCode = (typeof COUNTRY_CODES)[number];
/** Opened when the URL has no (or an invalid) `?country=`. */
export const DEFAULT_COUNTRY: CountryCode = 'US';

/** `[lat, lng]` */
export type LatLng = [number, number];

export interface CountryInfo {
  code: CountryCode;
  /** Display name, also used in the Genie prefill. */
  name: string;
  /** Name inside a sentence ("a state of the United States"). */
  nameInText: string;
  /** Delta `states.currency`. */
  currency: 'MXN' | 'USD';
  /** Number formatting locale for money. */
  locale: string;
  /** Unambiguous money prefix (both currencies use `$`). */
  moneyPrefix: 'MX$' | 'US$';
  /** IANA zone for "today" (defer validation, due badges) and displayed timestamps. */
  timeZone: string;
  /** Path under `client/public`. */
  geojsonPath: string;
  center: LatLng;
  zoom: number;
  minZoom: number;
  /** Initial view. US: the contiguous 48; Alaska and Hawaii stay reachable by panning (no maxBounds). */
  fitBounds: [LatLng, LatLng];
  states: readonly { code: string; name: string }[];
}

export const COUNTRIES: Readonly<Record<CountryCode, CountryInfo>> = {
  MX: {
    code: 'MX',
    name: 'Mexico',
    nameInText: 'Mexico',
    currency: 'MXN',
    locale: 'es-MX',
    moneyPrefix: 'MX$',
    timeZone: 'America/Mexico_City',
    geojsonPath: '/mx_states.geojson',
    center: [23.6, -102.5],
    zoom: 5,
    minZoom: 4,
    fitBounds: [
      [14.5, -118.4],
      [32.7, -86.7],
    ],
    states: MX_STATES,
  },
  US: {
    code: 'US',
    name: 'United States',
    nameInText: 'the United States',
    currency: 'USD',
    locale: 'en-US',
    moneyPrefix: 'US$',
    timeZone: 'America/New_York',
    geojsonPath: '/us_states.geojson',
    center: [39.5, -98.35],
    zoom: 4,
    minZoom: 2,
    fitBounds: [
      [24.4, -124.8],
      [49.4, -66.9],
    ],
    states: US_STATES,
  },
};

export type MxStateCode = (typeof MX_STATES)[number]['code'];
export type UsStateCode = (typeof US_STATES)[number]['code'];
export type StateCode = MxStateCode | UsStateCode;

const NAMES: Record<CountryCode, Map<string, string>> = {
  MX: new Map(MX_STATES.map((s) => [s.code, s.name])),
  US: new Map(US_STATES.map((s) => [s.code, s.name])),
};

export function isCountryCode(value: unknown): value is CountryCode {
  return typeof value === 'string' && (COUNTRY_CODES as readonly string[]).includes(value);
}

/** Case-insensitive parse with a fallback, for URL params (`?country=us`). */
export function parseCountry(value: unknown, fallback: CountryCode = DEFAULT_COUNTRY): CountryCode {
  const upper = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return isCountryCode(upper) ? upper : fallback;
}

export function stateCodes(country: CountryCode): readonly string[] {
  return COUNTRIES[country].states.map((s) => s.code);
}

/** Whether `value` is a state of `country` (MX and US codes are validated separately). */
export function isStateCode(country: CountryCode, value: unknown): value is StateCode {
  return typeof value === 'string' && NAMES[country].has(value);
}

export function stateName(country: CountryCode, code: string): string {
  return NAMES[country].get(code) ?? code;
}

/** Every `(country_code, state_code)` pair, for the Lakebase seed (51 US + 32 MX = 83). */
export function allStateKeys(): { country: CountryCode; state: string }[] {
  return COUNTRY_CODES.flatMap((country) => stateCodes(country).map((state) => ({ country, state })));
}

/** Money in the country's currency: `MX$812`, `US$1,250`, `-US$12`. Whole units. */
export function formatMoney(value: number | null | undefined, country: CountryCode): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '-';
  const info = COUNTRIES[country];
  return new Intl.NumberFormat(info.locale, {
    style: 'currency',
    currency: info.currency,
    currencyDisplay: 'narrowSymbol',
    maximumFractionDigits: 0,
  })
    .formatToParts(value)
    .map((part) => (part.type === 'currency' ? info.moneyPrefix : part.value))
    .join('')
    .replace(/\s/g, '');
}
