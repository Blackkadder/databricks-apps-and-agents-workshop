import { describe, expect, it } from 'vitest';
import {
  BASELINE_SPLIT,
  NO_PAUSES,
  addDays,
  effectiveRecommendation,
  isDue,
  pauseOffer,
  pausedOffersLabel,
  planTransition,
  rankOffers,
  rescaleWithoutPaused,
  resumeOffer,
  splitTotal,
  splitViolations,
  todayIn,
  validateDecisionRequest,
  type DecisionRequest,
  type LatestRecommendation,
  type LiveState,
  type Split,
} from './offers';

const TODAY = '2026-12-08';
const RUN_TS = '2026-12-08T02:00:00.000Z';
const latest: LatestRecommendation = { runTs: RUN_TS, raw: { a: 22, b: 12, c: 66 } };
const fresh: LiveState = { split: { ...BASELINE_SPLIT }, paused: { ...NO_PAUSES } };

function valid(body: unknown): DecisionRequest {
  const result = validateDecisionRequest(body, TODAY);
  if (!result.ok) throw new Error(result.errors.join('; '));
  return result.value;
}

describe('pauseOffer', () => {
  it('moves a paused offer share to the others in proportion (spec example 34/33/33 -> 51/0/49)', () => {
    expect(pauseOffer({ a: 34, b: 33, c: 33 }, 'B')).toEqual({ a: 51, b: 0, c: 49 });
  });

  it('pausing C mirrors pausing B', () => {
    expect(pauseOffer({ a: 34, b: 33, c: 33 }, 'C')).toEqual({ a: 51, b: 49, c: 0 });
  });

  it('puts the rounding fix on Offer A so the total is exactly 100', () => {
    // 10/20/70 pausing B rounds to 13 + 0 + 88 = 101; A absorbs the -1.
    expect(pauseOffer({ a: 10, b: 20, c: 70 }, 'B')).toEqual({ a: 12, b: 0, c: 88 });
    expect(pauseOffer({ a: 12, b: 68, c: 20 }, 'B')).toEqual({ a: 37, b: 0, c: 63 });
  });

  it('sends everything to A when the other pausable offer is already paused', () => {
    expect(pauseOffer({ a: 51, b: 0, c: 49 }, 'C')).toEqual({ a: 100, b: 0, c: 0 });
  });

  it('always totals 100 and keeps every active offer at 10% or more', () => {
    for (let a = 10; a <= 80; a++) {
      for (let b = 10; b <= 80; b++) {
        const c = 100 - a - b;
        if (c < 10) continue;
        for (const offer of ['B', 'C'] as const) {
          const next = pauseOffer({ a, b, c }, offer);
          expect(splitTotal(next)).toBe(100);
          const paused = { b: offer === 'B', c: offer === 'C' };
          expect(splitViolations(next, paused)).toEqual([]);
        }
      }
    }
  });
});

describe('rescaleWithoutPaused / effectiveRecommendation', () => {
  it('removes a paused offer from the recommendation and rescales the rest to 100', () => {
    expect(rescaleWithoutPaused({ a: 22, b: 12, c: 66 }, { b: true, c: false })).toEqual({ a: 25, b: 0, c: 75 });
  });

  it('rounds to exactly 100 with the fix on A', () => {
    // 11/60/29 without B: 27.5 -> 28, 72.5 -> 73 = 101, so A becomes 27.
    expect(rescaleWithoutPaused({ a: 11, b: 60, c: 29 }, { b: true, c: false })).toEqual({ a: 27, b: 0, c: 73 });
  });

  it('leaves the recommendation untouched when nothing is paused', () => {
    expect(effectiveRecommendation({ a: 22, b: 12, c: 66 }, NO_PAUSES)).toEqual({ a: 22, b: 12, c: 66 });
  });

  it('gives A 100% when both B and C are paused', () => {
    expect(rescaleWithoutPaused({ a: 22, b: 12, c: 66 }, { b: true, c: true })).toEqual({ a: 100, b: 0, c: 0 });
  });

  it('returns null without a bandit run', () => {
    expect(effectiveRecommendation(null, NO_PAUSES)).toBeNull();
  });

  it('never brings back a paused offer and always totals 100', () => {
    for (let a = 10; a <= 80; a++) {
      for (let b = 10; b <= 80; b++) {
        const c = 100 - a - b;
        if (c < 10) continue;
        for (const paused of [
          { b: true, c: false },
          { b: false, c: true },
        ]) {
          const rec = rescaleWithoutPaused({ a, b, c }, paused);
          expect(splitTotal(rec)).toBe(100);
          expect(splitViolations(rec, paused)).toEqual([]);
        }
      }
    }
  });
});

describe('resumeOffer', () => {
  it('resets to the latest recommendation when nothing else is paused', () => {
    expect(resumeOffer({ a: 22, b: 12, c: 66 }, 'B', { b: true, c: false })).toEqual({ a: 22, b: 12, c: 66 });
  });

  it('keeps another paused offer out of the reset split', () => {
    expect(resumeOffer({ a: 22, b: 12, c: 66 }, 'B', { b: true, c: true })).toEqual({ a: 65, b: 35, c: 0 });
  });

  it('falls back to the 34/33/33 baseline when there is no bandit run', () => {
    expect(resumeOffer(null, 'C', { b: false, c: true })).toEqual(BASELINE_SPLIT);
  });
});

describe('splitViolations', () => {
  it('accepts the seed split', () => {
    expect(splitViolations(BASELINE_SPLIT, NO_PAUSES)).toEqual([]);
  });

  it('mirrors the Lakebase CHECK constraints', () => {
    expect(splitViolations({ a: 34, b: 33, c: 34 }, NO_PAUSES)).toContain('split must total 100');
    expect(splitViolations({ a: 5, b: 50, c: 45 }, NO_PAUSES)).toContain('Offer A must be between 10 and 100');
    expect(splitViolations({ a: 51, b: 0, c: 49 }, NO_PAUSES)).toContain('active Offer B must be at least 10');
    expect(splitViolations({ a: 41, b: 10, c: 49 }, { b: true, c: false })).toContain('paused Offer B must be 0');
  });
});

describe('validateDecisionRequest', () => {
  const review = { source_run_ts: RUN_TS, rec: { a: 22, b: 12, c: 66 } };

  it('accepts the spec request examples', () => {
    expect(valid({ action: 'approved', ...review }).action).toBe('approved');
    expect(valid({ action: 'rejected', ...review, reason: 'Holiday volume skews take rate' }).action).toBe('rejected');
    expect(
      valid({ action: 'deferred', ...review, revisit_on: '2027-01-05', reason: 'Wait for post-holiday data' })
    ).toMatchObject({ action: 'deferred', revisitOn: '2027-01-05' });
    expect(valid({ action: 'paused', offer: 'B', reason: 'B FPD15 too high on Kiosk' })).toMatchObject({ offer: 'B' });
    expect(valid({ action: 'resumed', offer: 'B', reason: 'Kiosk KYC fix shipped' }).action).toBe('resumed');
  });

  it('rejects unknown actions and non-object bodies', () => {
    expect(validateDecisionRequest({ action: 'approve' }, TODAY).ok).toBe(false);
    expect(validateDecisionRequest(null, TODAY).ok).toBe(false);
    expect(validateDecisionRequest([], TODAY).ok).toBe(false);
  });

  it('requires a reason for every action except approved', () => {
    for (const body of [
      { action: 'rejected', ...review },
      { action: 'deferred', ...review, revisit_on: '2027-01-05', reason: '   ' },
      { action: 'paused', offer: 'B' },
      { action: 'resumed', offer: 'C', reason: '' },
    ]) {
      const result = validateDecisionRequest(body, TODAY);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors).toContain('reason is required for this action');
    }
    expect(validateDecisionRequest({ action: 'approved', ...review }, TODAY).ok).toBe(true);
  });

  it('requires a future revisit_on for deferred', () => {
    const base = { action: 'deferred', ...review, reason: 'later' };
    expect(validateDecisionRequest(base, TODAY).ok).toBe(false);
    expect(validateDecisionRequest({ ...base, revisit_on: TODAY }, TODAY).ok).toBe(false);
    expect(validateDecisionRequest({ ...base, revisit_on: '2026-12-01' }, TODAY).ok).toBe(false);
    expect(validateDecisionRequest({ ...base, revisit_on: '2026-02-30' }, TODAY).ok).toBe(false);
    expect(validateDecisionRequest({ ...base, revisit_on: '2026-12-09' }, TODAY).ok).toBe(true);
  });

  it('requires offer B or C for paused / resumed, and Offer A can never be paused', () => {
    const noOffer = validateDecisionRequest({ action: 'paused', reason: 'x' }, TODAY);
    expect(noOffer.ok).toBe(false);
    const offerA = validateDecisionRequest({ action: 'paused', offer: 'A', reason: 'x' }, TODAY);
    expect(offerA.ok).toBe(false);
    if (!offerA.ok) expect(offerA.errors[0]).toMatch(/Offer A is the control/);
    expect(validateDecisionRequest({ action: 'resumed', offer: 'A', reason: 'x' }, TODAY).ok).toBe(false);
    expect(validateDecisionRequest({ action: 'paused', offer: 'D', reason: 'x' }, TODAY).ok).toBe(false);
  });

  it('requires source_run_ts and a whole-number rec totalling 100 for review actions', () => {
    expect(validateDecisionRequest({ action: 'approved', rec: review.rec }, TODAY).ok).toBe(false);
    expect(validateDecisionRequest({ action: 'approved', source_run_ts: RUN_TS }, TODAY).ok).toBe(false);
    expect(
      validateDecisionRequest({ action: 'approved', source_run_ts: RUN_TS, rec: { a: 22, b: 12, c: 65 } }, TODAY).ok
    ).toBe(false);
    expect(
      validateDecisionRequest({ action: 'approved', source_run_ts: RUN_TS, rec: { a: 22.5, b: 11.5, c: 66 } }, TODAY).ok
    ).toBe(false);
    expect(validateDecisionRequest({ action: 'approved', source_run_ts: 'yesterday', rec: review.rec }, TODAY).ok).toBe(
      false
    );
  });
});

describe('planTransition', () => {
  const approve = (rec: Split, sourceRunTs = RUN_TS) =>
    planTransition(fresh, valid({ action: 'approved', source_run_ts: sourceRunTs, rec }), latest);

  it('approve sets the live split to the server-recomputed recommendation', () => {
    const result = approve({ a: 22, b: 12, c: 66 });
    expect(result.ok && result.plan).toMatchObject({ next: { a: 22, b: 12, c: 66 }, splitChanged: true });
  });

  it('approve excludes paused offers', () => {
    const state: LiveState = { split: { a: 51, b: 0, c: 49 }, paused: { b: true, c: false } };
    const request = valid({ action: 'approved', source_run_ts: RUN_TS, rec: { a: 25, b: 0, c: 75 } });
    const result = planTransition(state, request, latest);
    expect(result.ok && result.plan.next).toEqual({ a: 25, b: 0, c: 75 });
    expect(result.ok && result.plan.pausedAfter).toEqual({ b: true, c: false });
  });

  it('returns 409 when a newer bandit run exists', () => {
    const result = approve({ a: 22, b: 12, c: 66 }, '2026-12-07T02:00:00.000Z');
    expect(result).toMatchObject({ ok: false, status: 409, code: 'STALE_RECOMMENDATION' });
  });

  it('returns 409 when the browser rec does not match (it never trusts browser split values)', () => {
    expect(approve({ a: 10, b: 10, c: 80 })).toMatchObject({ ok: false, status: 409 });
  });

  it('returns 409 when there is no bandit run', () => {
    const request = valid({ action: 'rejected', source_run_ts: RUN_TS, rec: latest.raw, reason: 'no' });
    expect(planTransition(fresh, request, null)).toMatchObject({ ok: false, status: 409, code: 'NO_RECOMMENDATION' });
  });

  it('reject and defer keep the split and only defer sets revisit_on', () => {
    const reject = planTransition(
      fresh,
      valid({ action: 'rejected', source_run_ts: RUN_TS, rec: latest.raw, reason: 'no' }),
      latest
    );
    expect(reject.ok && reject.plan).toMatchObject({ next: BASELINE_SPLIT, splitChanged: false, revisitOn: null });
    const defer = planTransition(
      fresh,
      valid({ action: 'deferred', source_run_ts: RUN_TS, rec: latest.raw, reason: 'later', revisit_on: '2027-01-05' }),
      latest
    );
    expect(defer.ok && defer.plan).toMatchObject({
      next: BASELINE_SPLIT,
      splitChanged: false,
      revisitOn: '2027-01-05',
    });
  });

  it('pause redistributes and logs the recommendation that was on screen', () => {
    const result = planTransition(fresh, valid({ action: 'paused', offer: 'B', reason: 'FPD15' }), latest);
    expect(result.ok && result.plan).toMatchObject({
      prev: BASELINE_SPLIT,
      next: { a: 51, b: 0, c: 49 },
      pausedAfter: { b: true, c: false },
      recShown: { a: 22, b: 12, c: 66 },
      offer: 'B',
    });
  });

  it('pause works without a bandit run', () => {
    const result = planTransition(fresh, valid({ action: 'paused', offer: 'C', reason: 'x' }), null);
    expect(result.ok && result.plan.next).toEqual({ a: 51, b: 49, c: 0 });
  });

  it('rejects pausing an already paused offer and resuming an active one', () => {
    const paused: LiveState = { split: { a: 51, b: 0, c: 49 }, paused: { b: true, c: false } };
    expect(planTransition(paused, valid({ action: 'paused', offer: 'B', reason: 'x' }), latest)).toMatchObject({
      ok: false,
      code: 'ALREADY_PAUSED',
    });
    expect(planTransition(fresh, valid({ action: 'resumed', offer: 'B', reason: 'x' }), latest)).toMatchObject({
      ok: false,
      code: 'NOT_PAUSED',
    });
  });

  it('resume resets to the latest recommendation', () => {
    const paused: LiveState = { split: { a: 51, b: 0, c: 49 }, paused: { b: true, c: false } };
    const result = planTransition(paused, valid({ action: 'resumed', offer: 'B', reason: 'fixed' }), latest);
    expect(result.ok && result.plan).toMatchObject({ next: { a: 22, b: 12, c: 66 }, pausedAfter: NO_PAUSES });
  });

  it('returns 422 if a bandit split would violate the table constraints', () => {
    const bad: LatestRecommendation = { runTs: RUN_TS, raw: { a: 5, b: 15, c: 80 } };
    const request = valid({ action: 'approved', source_run_ts: RUN_TS, rec: bad.raw });
    expect(planTransition(fresh, request, bad)).toMatchObject({ ok: false, status: 422 });
  });
});

describe('helpers', () => {
  it('labels paused offers for decision_log', () => {
    expect(pausedOffersLabel(NO_PAUSES)).toBeNull();
    expect(pausedOffersLabel({ b: true, c: false })).toBe('B');
    expect(pausedOffersLabel({ b: true, c: true })).toBe('B,C');
  });

  it('finds the winner and loser by p_best', () => {
    expect(
      rankOffers([
        { offer: 'A', p_best: 0.2 },
        { offer: 'B', p_best: 0.05 },
        { offer: 'C', p_best: 0.75 },
      ])
    ).toEqual({ winner: 'C', loser: 'B' });
  });

  it('computes dates in the business time zone', () => {
    // 03:00 UTC on Dec 9 is still Dec 8 in Mexico City (UTC-6).
    expect(todayIn('America/Mexico_City', new Date('2026-12-09T03:00:00Z'))).toBe('2026-12-08');
    expect(addDays('2026-12-25', 14)).toBe('2027-01-08');
    expect(isDue('2026-12-08', '2026-12-08')).toBe(true);
    expect(isDue('2026-12-09', '2026-12-08')).toBe(false);
    expect(isDue(null, '2026-12-08')).toBe(false);
  });
});
