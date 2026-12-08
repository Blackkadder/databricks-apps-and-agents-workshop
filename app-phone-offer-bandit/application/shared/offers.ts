/**
 * Pure offer-split logic shared by the server (authoritative) and the client (previews only).
 *
 * Nothing in this module does I/O. The server never trusts split values sent by the browser:
 * it recomputes every split with these functions from Lakebase + the latest bandit run.
 */

export type OfferKey = 'a' | 'b' | 'c';
export type OfferCode = 'A' | 'B' | 'C';
export type PausableOffer = 'B' | 'C';

/** Traffic split in whole percent. Always sums to 100 once it leaves this module. */
export interface Split {
  a: number;
  b: number;
  c: number;
}

export interface PausedSet {
  b: boolean;
  c: boolean;
}

export interface OfferInfo {
  key: OfferKey;
  code: OfferCode;
  name: string;
  change: string;
  pausable: boolean;
  color: string;
}

/** One palette, used everywhere A/B/C appear (map fills, table dots, split bars). */
export const OFFERS: readonly OfferInfo[] = [
  { key: 'a', code: 'A', name: 'Standard', change: 'Control', pausable: false, color: '#2F6FDE' },
  { key: 'b', code: 'B', name: 'Lower down payment', change: 'DP 10% → 5%', pausable: true, color: '#C2417F' },
  { key: 'c', code: 'C', name: 'Longer term', change: 'Term 8M → 12M', pausable: true, color: '#0E9F8E' },
];

export const OFFER_BY_CODE: Record<OfferCode, OfferInfo> = {
  A: OFFERS[0],
  B: OFFERS[1],
  C: OFFERS[2],
};

export const OFFER_KEYS: readonly OfferKey[] = ['a', 'b', 'c'];

export const BASELINE_SPLIT: Split = { a: 34, b: 33, c: 33 };
export const NO_PAUSES: PausedSet = { b: false, c: false };

/** Every active offer keeps at least this share so testing continues (mirrors the Lakebase CHECKs). */
export const MIN_ACTIVE_PCT = 10;

export const DECISION_ACTIONS = ['approved', 'rejected', 'deferred', 'paused', 'resumed'] as const;
export type DecisionAction = (typeof DECISION_ACTIONS)[number];
export type ReviewAction = Extract<DecisionAction, 'approved' | 'rejected' | 'deferred'>;
export type ToggleAction = Extract<DecisionAction, 'paused' | 'resumed'>;

export const MAX_REASON_LENGTH = 1000;

export function toKey(offer: OfferCode): OfferKey {
  return offer.toLowerCase() as OfferKey;
}

export function splitTotal(split: Split): number {
  return split.a + split.b + split.c;
}

export function splitsEqual(x: Split, y: Split): boolean {
  return x.a === y.a && x.b === y.b && x.c === y.c;
}

export function formatSplit(split: Split): string {
  return `${split.a} / ${split.b} / ${split.c}`;
}

export function pausedOffers(paused: PausedSet): PausableOffer[] {
  const list: PausableOffer[] = [];
  if (paused.b) list.push('B');
  if (paused.c) list.push('C');
  return list;
}

/** `B`, `B,C` or null - the `paused_offers` column of `decision_log`. */
export function pausedOffersLabel(paused: PausedSet): string | null {
  const list = pausedOffers(paused);
  return list.length ? list.join(',') : null;
}

/** Push any rounding drift onto Offer A (the control), so the total is exactly 100. */
export function fixRoundingOnControl(split: Split): Split {
  return { ...split, a: split.a + (100 - splitTotal(split)) };
}

/**
 * Pause an offer: its share goes to 0 and moves to the other active offers in proportion to their
 * current shares. Rounding is fixed on A. Example: 34/33/33 pausing B -> 51/0/49.
 */
export function pauseOffer(split: Split, offer: PausableOffer): Split {
  const key = toKey(offer);
  const freed = split[key];
  const active = OFFER_KEYS.filter((k) => k !== key && split[k] > 0);
  const total = active.reduce((sum, k) => sum + split[k], 0);
  const next: Split = { ...split, [key]: 0 };
  if (total === 0) return { a: 100, b: 0, c: 0 };
  for (const k of active) next[k] = split[k] + Math.round((freed * split[k]) / total);
  return fixRoundingOnControl(next);
}

/**
 * Remove paused offers from a split and rescale the rest to 100 (rounding fixed on A).
 * Used to turn a bandit recommendation into one that never brings back a paused offer.
 */
export function rescaleWithoutPaused(split: Split, paused: PausedSet): Split {
  const masked: Split = { a: split.a, b: paused.b ? 0 : split.b, c: paused.c ? 0 : split.c };
  const total = splitTotal(masked);
  if (total <= 0) return { a: 100, b: 0, c: 0 };
  if (total === 100) return masked;
  return fixRoundingOnControl({
    a: Math.round((masked.a * 100) / total),
    b: Math.round((masked.b * 100) / total),
    c: Math.round((masked.c * 100) / total),
  });
}

/** The recommendation as shown to the manager: latest bandit split, paused offers removed. */
export function effectiveRecommendation(raw: Split | null, paused: PausedSet): Split | null {
  return raw ? rescaleWithoutPaused(raw, paused) : null;
}

/**
 * Resume an offer: the split resets to the latest recommendation minus any offer that stays paused.
 * With no bandit run yet, the 34/33/33 baseline stands in for the recommendation.
 */
export function resumeOffer(raw: Split | null, offer: PausableOffer, pausedBefore: PausedSet): Split {
  const pausedAfter: PausedSet = { ...pausedBefore, [toKey(offer)]: false };
  return rescaleWithoutPaused(raw ?? BASELINE_SPLIT, pausedAfter);
}

/** Mirrors the CHECK constraints on `app.offer_split`. Returns human-readable violations. */
export function splitViolations(split: Split, paused: PausedSet): string[] {
  const issues: string[] = [];
  for (const k of OFFER_KEYS) {
    if (!Number.isInteger(split[k])) issues.push(`pct_${k} must be a whole number`);
  }
  if (splitTotal(split) !== 100) issues.push('split must total 100');
  if (split.a < MIN_ACTIVE_PCT || split.a > 100) issues.push('Offer A must be between 10 and 100');
  for (const k of ['b', 'c'] as const) {
    if (split[k] < 0 || split[k] > 90) issues.push(`Offer ${k.toUpperCase()} must be between 0 and 90`);
    if (paused[k] && split[k] !== 0) issues.push(`paused Offer ${k.toUpperCase()} must be 0`);
    if (!paused[k] && split[k] < MIN_ACTIVE_PCT) issues.push(`active Offer ${k.toUpperCase()} must be at least 10`);
  }
  return issues;
}

/** Winner = highest p_best; loser = lowest p_best (used for the suggested Genie question). */
export function rankOffers<T extends { offer: OfferCode; p_best: number }>(rows: readonly T[]) {
  if (!rows.length) return { winner: null, loser: null };
  const sorted = [...rows].sort((x, y) => y.p_best - x.p_best);
  return { winner: sorted[0].offer, loser: sorted[sorted.length - 1].offer };
}

// ---------------------------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------------------------

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Today's date (YYYY-MM-DD) in a given IANA time zone. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** A deferral is "due" on its revisit date or after it. */
export function isDue(revisitOn: string | null | undefined, today: string): boolean {
  return Boolean(revisitOn) && (revisitOn as string) <= today;
}

// ---------------------------------------------------------------------------------------------
// Decision request validation (spec section 10)
// ---------------------------------------------------------------------------------------------

export interface ToggleRequest {
  action: ToggleAction;
  offer: PausableOffer;
  reason: string;
}

export type ReviewRequest =
  | { action: 'approved'; sourceRunTs: string; rec: Split; reason: string | null }
  | { action: 'rejected'; sourceRunTs: string; rec: Split; reason: string }
  | { action: 'deferred'; sourceRunTs: string; rec: Split; reason: string; revisitOn: string };

export type DecisionRequest = ReviewRequest | ToggleRequest;

export function isToggleRequest(request: DecisionRequest): request is ToggleRequest {
  return request.action === 'paused' || request.action === 'resumed';
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRec(value: unknown, errors: string[]): Split | null {
  if (!isRecord(value)) {
    errors.push('rec is required: { a, b, c }');
    return null;
  }
  const rec = { a: value.a, b: value.b, c: value.c };
  for (const k of OFFER_KEYS) {
    const v = rec[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100) {
      errors.push(`rec.${k} must be a whole number between 0 and 100`);
    }
  }
  if (errors.length) return null;
  const split = rec as Split;
  if (splitTotal(split) !== 100) {
    errors.push('rec must total 100');
    return null;
  }
  return split;
}

/**
 * Validate the body of `POST /api/split/:state/decision`.
 * `today` is the current date (YYYY-MM-DD) in the app's business time zone.
 */
export function validateDecisionRequest(body: unknown, today: string): ValidationResult<DecisionRequest> {
  const errors: string[] = [];
  if (!isRecord(body)) return { ok: false, errors: ['Request body must be a JSON object'] };

  const action = body.action;
  if (typeof action !== 'string' || !(DECISION_ACTIONS as readonly string[]).includes(action)) {
    return { ok: false, errors: [`action must be one of: ${DECISION_ACTIONS.join(', ')}`] };
  }

  let reason: string | null = null;
  if (body.reason !== undefined && body.reason !== null) {
    if (typeof body.reason !== 'string') errors.push('reason must be a string');
    else reason = body.reason.trim() || null;
  }
  if (reason && reason.length > MAX_REASON_LENGTH)
    errors.push(`reason must be at most ${MAX_REASON_LENGTH} characters`);
  if (action !== 'approved' && !reason) errors.push('reason is required for this action');

  if (action === 'paused' || action === 'resumed') {
    const offer = body.offer;
    if (offer === 'A') errors.push('Offer A is the control and cannot be paused or resumed');
    else if (offer !== 'B' && offer !== 'C') errors.push('offer is required and must be B or C');
    if (errors.length) return { ok: false, errors };
    return { ok: true, value: { action, offer: offer as PausableOffer, reason: reason as string } };
  }

  const sourceRunTs = body.source_run_ts;
  if (typeof sourceRunTs !== 'string' || Number.isNaN(Date.parse(sourceRunTs))) {
    errors.push('source_run_ts is required and must be an ISO timestamp');
  }
  const rec = parseRec(body.rec, errors);

  let revisitOn: string | null = null;
  if (action === 'deferred') {
    if (!isIsoDate(body.revisit_on)) errors.push('revisit_on is required for deferred and must be YYYY-MM-DD');
    else if (body.revisit_on <= today) errors.push('revisit_on must be in the future');
    else revisitOn = body.revisit_on;
  }

  if (errors.length || !rec) return { ok: false, errors };
  const base = { sourceRunTs: sourceRunTs as string, rec };
  if (action === 'approved') return { ok: true, value: { action, ...base, reason } };
  if (action === 'rejected') return { ok: true, value: { action, ...base, reason: reason as string } };
  return { ok: true, value: { action: 'deferred', ...base, reason: reason as string, revisitOn: revisitOn as string } };
}

// ---------------------------------------------------------------------------------------------
// Transition planning (spec section 6.4: what each action writes)
// ---------------------------------------------------------------------------------------------

export interface LiveState {
  split: Split;
  paused: PausedSet;
}

export interface LatestRecommendation {
  /** ISO timestamp of the bandit run (millisecond precision). */
  runTs: string;
  /** Raw `recommended_pct` per offer from the bandit (ignores pauses). */
  raw: Split;
}

export interface TransitionPlan {
  action: DecisionAction;
  offer: PausableOffer | null;
  prev: Split;
  next: Split;
  pausedAfter: PausedSet;
  /** Whether `pct_*` / `split_set_*` are written (approve, pause, resume). */
  splitChanged: boolean;
  revisitOn: string | null;
  /** The recommendation the manager saw (paused offers removed), or null with no bandit run. */
  recShown: Split | null;
  reason: string | null;
}

export type PlanResult =
  | { ok: true; plan: TransitionPlan }
  | { ok: false; status: 409 | 422; code: string; message: string };

function sameRun(clientTs: string, serverTs: string): boolean {
  return Date.parse(clientTs) === Date.parse(serverTs);
}

/**
 * Decide the new Lakebase values for an action, given the locked current row and the latest bandit run.
 * Returns a 409 when the client acted on a stale recommendation or a stale pause state.
 */
export function planTransition(
  current: LiveState,
  request: DecisionRequest,
  latest: LatestRecommendation | null
): PlanResult {
  const recBefore = effectiveRecommendation(latest?.raw ?? null, current.paused);
  const base = {
    action: request.action,
    prev: current.split,
    recShown: recBefore,
    reason: request.reason,
  };

  if (isToggleRequest(request)) {
    const key = toKey(request.offer) as 'b' | 'c';
    const isPaused = current.paused[key];
    if (request.action === 'paused' && isPaused) {
      return { ok: false, status: 409, code: 'ALREADY_PAUSED', message: `Offer ${request.offer} is already paused` };
    }
    if (request.action === 'resumed' && !isPaused) {
      return { ok: false, status: 409, code: 'NOT_PAUSED', message: `Offer ${request.offer} is not paused` };
    }
    const pausedAfter: PausedSet = { ...current.paused, [key]: request.action === 'paused' };
    const next =
      request.action === 'paused'
        ? pauseOffer(current.split, request.offer)
        : resumeOffer(latest?.raw ?? null, request.offer, current.paused);
    return finish({ ...base, offer: request.offer, next, pausedAfter, splitChanged: true, revisitOn: null });
  }

  if (!latest || !recBefore) {
    return {
      ok: false,
      status: 409,
      code: 'NO_RECOMMENDATION',
      message: 'No bandit recommendation exists for this state yet. Run the bandit job, then refresh.',
    };
  }
  if (!sameRun(request.sourceRunTs, latest.runTs) || !splitsEqual(request.rec, recBefore)) {
    return {
      ok: false,
      status: 409,
      code: 'STALE_RECOMMENDATION',
      message: 'A newer bandit run or a pause change exists for this state. Refresh and review again.',
    };
  }

  const common = { ...base, offer: null, pausedAfter: current.paused };
  if (request.action === 'approved') {
    return finish({ ...common, next: recBefore, splitChanged: true, revisitOn: null });
  }
  if (request.action === 'rejected') {
    return finish({ ...common, next: current.split, splitChanged: false, revisitOn: null });
  }
  return finish({ ...common, next: current.split, splitChanged: false, revisitOn: request.revisitOn });
}

function finish(plan: TransitionPlan): PlanResult {
  const issues = splitViolations(plan.next, plan.pausedAfter);
  if (issues.length) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_SPLIT',
      message: `Resulting split is invalid: ${issues.join('; ')}`,
    };
  }
  return { ok: true, plan };
}
