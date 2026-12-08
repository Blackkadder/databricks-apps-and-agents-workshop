import { randomUUID } from 'node:crypto';
import type {
  ApiErrorBody,
  DecisionResponse,
  DecisionsResponse,
  OfferSplitRow,
  SplitListResponse,
  StateMetricsResponse,
  WinnersResponse,
} from '../../shared/api-types.js';
import {
  pausedOffersLabel,
  planTransition,
  todayIn,
  validateDecisionRequest,
  type LiveState,
  type TransitionPlan,
} from '../../shared/offers.js';
import { COUNTRIES, COUNTRY_CODES, isCountryCode, isStateCode, type CountryCode } from '../../shared/states.js';
import type { AppConfig } from '../config.js';
import {
  insertDecision,
  latestWinners,
  recentDecisions,
  stateMetrics,
  toLatestRecommendation,
  type SqlRunner,
  type StateMetricsInternal,
} from './delta.js';
import { applyPlan, ensureSchema, getSplit, listSplits, lockSplit, type PgPool } from './lakebase.js';

export interface Logger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export interface SplitServiceDeps {
  pool: PgPool;
  sql: SqlRunner;
  config: AppConfig;
  now?: () => Date;
  newId?: () => string;
  logger?: Logger;
}

export type ServiceResult<T> = { status: 200 | 207; body: T } | { status: number; body: ApiErrorBody };

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: string[]
  ) {
    super(message);
  }
  toBody(): ApiErrorBody {
    return { error: this.message, code: this.code, ...(this.details ? { details: this.details } : {}) };
  }
}

function toLive(row: OfferSplitRow): LiveState {
  return {
    split: { a: row.pct_a, b: row.pct_b, c: row.pct_c },
    paused: { b: row.paused_b, c: row.paused_c },
  };
}

/** Allowlist check for the `:country` route segment. */
export function assertCountry(code: string): CountryCode {
  if (!isCountryCode(code)) {
    throw new HttpError(404, 'UNKNOWN_COUNTRY', `Unknown country "${code}". Use one of: ${COUNTRY_CODES.join(', ')}`);
  }
  return code;
}

/** The state must belong to that country's list (MX ISO codes, US USPS codes). */
function assertState(country: CountryCode, code: string): void {
  if (!isStateCode(country, code)) {
    throw new HttpError(404, 'UNKNOWN_STATE', `Unknown state code "${code}" for ${country}`);
  }
}

/** Postgres CHECK violation: the table constraints are the final safety net. */
function isCheckViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === '23514';
}

export class SplitService {
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly log: Logger;

  constructor(private readonly deps: SplitServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
    this.log = deps.logger ?? console;
  }

  /** Today's date in the country's business time zone (MX America/Mexico_City, US America/New_York). */
  today(country: CountryCode): string {
    return todayIn(COUNTRIES[country].timeZone, this.now());
  }

  async init(): Promise<void> {
    await ensureSchema(this.deps.pool);
  }

  async list(countryCode: string): Promise<SplitListResponse> {
    const country = assertCountry(countryCode);
    return { country_code: country, states: await listSplits(this.deps.pool, country), today: this.today(country) };
  }

  async get(countryCode: string, stateCode: string): Promise<OfferSplitRow> {
    const country = assertCountry(countryCode);
    assertState(country, stateCode);
    const row = await getSplit(this.deps.pool, country, stateCode);
    if (!row) throw new HttpError(404, 'NOT_FOUND', `No split row for ${country}/${stateCode}`);
    return row;
  }

  async winners(countryCode: string): Promise<WinnersResponse> {
    return latestWinners(this.deps.sql, this.deps.config, assertCountry(countryCode));
  }

  async metrics(countryCode: string, stateCode: string): Promise<StateMetricsResponse> {
    const country = assertCountry(countryCode);
    assertState(country, stateCode);
    const { runTsMicros: _micros, ...publicFields } = await stateMetrics(
      this.deps.sql,
      this.deps.config,
      country,
      stateCode
    );
    return publicFields;
  }

  async decisions(countryCode: string, stateCode: string): Promise<DecisionsResponse> {
    const country = assertCountry(countryCode);
    assertState(country, stateCode);
    return { decisions: await recentDecisions(this.deps.sql, this.deps.config, country, stateCode) };
  }

  /**
   * `POST /api/split/:country/:state/decision`.
   * 1. validate, 2. read the latest (global) bandit run for the state (Delta), 3. one Lakebase transaction with
   * SELECT ... FOR UPDATE + UPDATE, 4. append to Delta decision_log (207 if only that fails).
   */
  async decide(
    countryCode: string,
    stateCode: string,
    body: unknown,
    user: string
  ): Promise<ServiceResult<DecisionResponse>> {
    const country = assertCountry(countryCode);
    assertState(country, stateCode);
    const parsed = validateDecisionRequest(body, this.today(country));
    if (!parsed.ok) throw new HttpError(400, 'INVALID_REQUEST', parsed.errors.join('; '), parsed.errors);
    const request = parsed.value;

    // Read Delta before taking the row lock so the lock is never held across a warehouse call.
    let metrics: StateMetricsInternal | null = null;
    try {
      metrics = await stateMetrics(this.deps.sql, this.deps.config, country, stateCode);
    } catch (error) {
      if (request.action !== 'paused') {
        this.log.error('Could not read bandit_recommendations for %s/%s: %O', country, stateCode, error);
        throw new HttpError(503, 'RECOMMENDATION_UNAVAILABLE', 'Could not read the latest bandit run. Try again.');
      }
      // Pausing never depends on the recommendation; it is only logged for context.
      this.log.warn('Pausing %s/%s without recommendation context: %O', country, stateCode, error);
    }
    const latest = metrics ? toLatestRecommendation(metrics) : null;

    const decidedAt = this.now();
    const client = await this.deps.pool.connect();
    let committed: { row: OfferSplitRow; plan: TransitionPlan };
    try {
      await client.query('BEGIN');
      const current = await lockSplit(client, country, stateCode);
      if (!current) throw new HttpError(404, 'NOT_FOUND', `No split row for ${country}/${stateCode}`);
      const result = planTransition(toLive(current), request, latest);
      if (!result.ok) throw new HttpError(result.status, result.code, result.message);
      const row = await applyPlan(client, country, stateCode, result.plan, user, decidedAt);
      await client.query('COMMIT');
      committed = { row, plan: result.plan };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (isCheckViolation(error)) {
        throw new HttpError(422, 'CONSTRAINT_VIOLATION', 'The resulting split violates the offer_split constraints');
      }
      throw error;
    } finally {
      client.release();
    }

    const decisionId = this.newId();
    const { row, plan } = committed;
    try {
      await insertDecision(this.deps.sql, this.deps.config, {
        decisionId,
        decidedAt,
        decidedBy: user,
        countryCode: country,
        stateCode,
        action: plan.action,
        offer: plan.offer,
        rec: plan.recShown,
        next: plan.next,
        prev: plan.prev,
        pausedOffers: pausedOffersLabel(plan.pausedAfter),
        revisitOn: plan.revisitOn,
        sourceRunMicros: metrics?.runTsMicros ?? null,
        reason: plan.reason,
      });
    } catch (error) {
      // Demo trade-off (spec section 10): production would use a Lakebase outbox + retry.
      this.log.error('decision_log insert failed for %s/%s (decision %s): %O', country, stateCode, decisionId, error);
      return { status: 207, body: { ok: true, decisionId, state: row, lakebase: 'ok', delta: 'failed' } };
    }
    return { status: 200, body: { ok: true, decisionId, state: row, lakebase: 'ok', delta: 'ok' } };
  }
}
