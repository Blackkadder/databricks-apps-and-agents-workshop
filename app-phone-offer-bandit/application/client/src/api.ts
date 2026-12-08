import type { ApiErrorBody, DecisionResponse } from '../../shared/api-types';
import type { PausableOffer, Split } from '../../shared/offers';
import type { CountryCode } from '../../shared/states';

const seg = encodeURIComponent;

/** `/api/split/:country[/:state]` */
export const splitUrl = (country: CountryCode, state?: string) =>
  `/api/split/${seg(country)}${state ? `/${seg(state)}` : ''}`;
export const winnersUrl = (country: CountryCode) => `/api/bandit/${seg(country)}/winners`;
export const stateMetricsUrl = (country: CountryCode, state: string) =>
  `/api/bandit/${seg(country)}/states/${seg(state)}`;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function parseError(res: Response): Promise<ApiError> {
  let body: Partial<ApiErrorBody> = {};
  try {
    body = (await res.json()) as Partial<ApiErrorBody>;
  } catch {
    // Non-JSON error page.
  }
  return new ApiError(res.status, body.code ?? `HTTP_${res.status}`, body.error ?? `Request failed (${res.status})`);
}

export async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as T;
}

export type DecisionBody =
  | { action: 'approved'; source_run_ts: string; rec: Split; reason?: string }
  | { action: 'rejected'; source_run_ts: string; rec: Split; reason: string }
  | { action: 'deferred'; source_run_ts: string; rec: Split; reason: string; revisit_on: string }
  | { action: 'paused' | 'resumed'; offer: PausableOffer; reason: string };

/** Resolves for 200 and 207 (check `delta`); throws ApiError for 4xx/5xx (409 = stale recommendation). */
export async function postDecision(
  country: CountryCode,
  stateCode: string,
  body: DecisionBody
): Promise<DecisionResponse> {
  const res = await fetch(`${splitUrl(country, stateCode)}/decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status !== 200 && res.status !== 207) throw await parseError(res);
  return (await res.json()) as DecisionResponse;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong';
}
