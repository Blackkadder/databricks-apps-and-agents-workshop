import { sql } from '@databricks/appkit';
import type {
  DecisionLogRow,
  OfferMetricRow,
  StateMetricsResponse,
  WinnerRow,
  WinnersResponse,
} from '../../shared/api-types.js';
import type { DecisionAction, LatestRecommendation, OfferCode, Split } from '../../shared/offers.js';
import type { CountryCode } from '../../shared/states.js';
import type { AppConfig } from '../config.js';
import { asText, asTextOrNull } from './values.js';

/**
 * Delta access through the SQL Statement Execution API on the app's warehouse, as the app service
 * principal. `AppKit.analytics.query(statement, params)` wraps `POST /api/2.0/sql/statements` and
 * binds named parameters (`:name`), so request values are never concatenated into SQL text.
 *
 * Statement text here must not contain a colon except for parameter markers.
 *
 * Every read filters by `country_code`. The "latest run" is global: one `run_ts` covers both countries, so
 * `max(run_ts)` is taken over the whole table and the 409 stale check compares against that global run.
 */
export type SqlParam =
  | ReturnType<typeof sql.string>
  | ReturnType<typeof sql.int>
  | ReturnType<typeof sql.bigint>
  | ReturnType<typeof sql.timestamp>;

export interface SqlRunner {
  query(statement: string, parameters?: Record<string, SqlParam>): Promise<unknown>;
}

type Row = Record<string, unknown>;

function rowsOf(result: unknown): Row[] {
  const data = (result as { data?: unknown } | null | undefined)?.data;
  return Array.isArray(data) ? (data as Row[]) : [];
}

const num = (v: unknown): number => (v === null || v === undefined || v === '' ? Number.NaN : Number(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v));
const bool = (v: unknown): boolean => v === true || v === 'true';
const strOrNull = asTextOrNull;

/** Microseconds since epoch (exact `run_ts`) to an ISO string (millisecond precision, for the API). */
export function microsToIso(micros: string): string {
  return new Date(Number(BigInt(micros) / 1000n)).toISOString();
}

export function isMissingTableError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message} ${String((error as { errorCode?: unknown }).errorCode)}` : '';
  return /TABLE_OR_VIEW_NOT_FOUND/i.test(text);
}

export function winnersSql(cfg: AppConfig): string {
  const t = cfg.tables.banditRecommendations;
  return `SELECT state_code, offer AS winning_offer, p_best, CAST(unix_micros(run_ts) AS STRING) AS run_ts_us
FROM ${t}
WHERE is_winner
  AND country_code = :countryCode
  AND run_ts = (SELECT max(run_ts) FROM ${t})`;
}

export function stateMetricsSql(cfg: AppConfig): string {
  const t = cfg.tables.banditRecommendations;
  return `SELECT offer, n_apps, take_rate, fpd15_rate, vgm_per_app, p_best, recommended_pct, is_winner,
  CAST(unix_micros(run_ts) AS STRING) AS run_ts_us
FROM ${t}
WHERE country_code = :countryCode
  AND state_code = :stateCode
  AND run_ts = (SELECT max(run_ts) FROM ${t})
ORDER BY offer`;
}

export function recentDecisionsSql(cfg: AppConfig): string {
  return `SELECT decision_id, CAST(unix_millis(decided_at) AS STRING) AS decided_at_ms, decided_by, action, offer,
  pct_a, pct_b, pct_c, CAST(revisit_on AS STRING) AS revisit_on, reason
FROM ${cfg.tables.decisionLog}
WHERE country_code = :countryCode
  AND state_code = :stateCode
ORDER BY decided_at DESC
LIMIT 5`;
}

/** Fixed statement text; optional values are passed as '' and turned into NULL by NULLIF. */
export function insertDecisionSql(cfg: AppConfig): string {
  return `INSERT INTO ${cfg.tables.decisionLog} (
  decision_id, decided_at, decided_by, country_code, state_code, action, offer,
  rec_pct_a, rec_pct_b, rec_pct_c, pct_a, pct_b, pct_c, prev_pct_a, prev_pct_b, prev_pct_c,
  paused_offers, revisit_on, source_run_ts, reason
) VALUES (
  :decision_id, :decided_at, :decided_by, :country_code, :state_code, :action, NULLIF(:offer, ''),
  CAST(NULLIF(:rec_pct_a, '') AS INT), CAST(NULLIF(:rec_pct_b, '') AS INT), CAST(NULLIF(:rec_pct_c, '') AS INT),
  :pct_a, :pct_b, :pct_c, :prev_pct_a, :prev_pct_b, :prev_pct_c,
  NULLIF(:paused_offers, ''), CAST(NULLIF(:revisit_on, '') AS DATE),
  timestamp_micros(CAST(NULLIF(:source_run_us, '') AS BIGINT)), NULLIF(:reason, '')
)`;
}

export async function latestWinners(db: SqlRunner, cfg: AppConfig, country: CountryCode): Promise<WinnersResponse> {
  let rows: Row[];
  try {
    rows = rowsOf(await db.query(winnersSql(cfg), { countryCode: sql.string(country) }));
  } catch (error) {
    if (isMissingTableError(error)) return { country_code: country, runTs: null, winners: [] };
    throw error;
  }
  const winners: WinnerRow[] = rows.map((r) => ({
    state_code: asText(r.state_code),
    winning_offer: asText(r.winning_offer) as OfferCode,
    p_best: num(r.p_best),
  }));
  const runUs = rows.length ? strOrNull(rows[0].run_ts_us) : null;
  return { country_code: country, runTs: runUs ? microsToIso(runUs) : null, winners };
}

export interface StateMetricsInternal extends StateMetricsResponse {
  /** Exact run timestamp in microseconds (for `decision_log.source_run_ts`). */
  runTsMicros: string | null;
}

export async function stateMetrics(
  db: SqlRunner,
  cfg: AppConfig,
  country: CountryCode,
  stateCode: string
): Promise<StateMetricsInternal> {
  let rows: Row[];
  try {
    rows = rowsOf(
      await db.query(stateMetricsSql(cfg), { countryCode: sql.string(country), stateCode: sql.string(stateCode) })
    );
  } catch (error) {
    if (isMissingTableError(error)) rows = [];
    else throw error;
  }
  const metrics: OfferMetricRow[] = rows.map((r) => ({
    offer: asText(r.offer) as OfferCode,
    n_apps: num(r.n_apps),
    take_rate: num(r.take_rate),
    fpd15_rate: num(r.fpd15_rate),
    vgm_per_app: num(r.vgm_per_app),
    p_best: num(r.p_best),
    recommended_pct: num(r.recommended_pct),
    is_winner: bool(r.is_winner),
  }));
  const byOffer = new Map(metrics.map((m) => [m.offer, m.recommended_pct]));
  const raw: Split | null =
    byOffer.has('A') && byOffer.has('B') && byOffer.has('C')
      ? { a: byOffer.get('A') as number, b: byOffer.get('B') as number, c: byOffer.get('C') as number }
      : null;
  const runTsMicros = rows.length ? strOrNull(rows[0].run_ts_us) : null;
  return {
    country_code: country,
    state_code: stateCode,
    runTs: runTsMicros ? microsToIso(runTsMicros) : null,
    runTsMicros,
    metrics,
    rawRecommendation: raw,
  };
}

/** The latest run's raw recommendation for a state, or null if there is no complete run. */
export function toLatestRecommendation(m: StateMetricsInternal): LatestRecommendation | null {
  return m.runTs && m.rawRecommendation ? { runTs: m.runTs, raw: m.rawRecommendation } : null;
}

export async function recentDecisions(
  db: SqlRunner,
  cfg: AppConfig,
  country: CountryCode,
  stateCode: string
): Promise<DecisionLogRow[]> {
  let rows: Row[];
  try {
    rows = rowsOf(
      await db.query(recentDecisionsSql(cfg), { countryCode: sql.string(country), stateCode: sql.string(stateCode) })
    );
  } catch (error) {
    if (isMissingTableError(error)) return [];
    throw error;
  }
  return rows.map((r) => ({
    decision_id: asText(r.decision_id),
    decided_at: new Date(Number(r.decided_at_ms)).toISOString(),
    decided_by: asText(r.decided_by),
    action: asText(r.action) as DecisionAction,
    offer: strOrNull(r.offer) as OfferCode | null,
    pct_a: numOrNull(r.pct_a),
    pct_b: numOrNull(r.pct_b),
    pct_c: numOrNull(r.pct_c),
    revisit_on: strOrNull(r.revisit_on),
    reason: strOrNull(r.reason),
  }));
}

export interface DecisionLogInsert {
  decisionId: string;
  decidedAt: Date;
  decidedBy: string;
  countryCode: CountryCode;
  stateCode: string;
  action: DecisionAction;
  offer: OfferCode | null;
  rec: Split | null;
  next: Split;
  prev: Split;
  pausedOffers: string | null;
  revisitOn: string | null;
  sourceRunMicros: string | null;
  reason: string | null;
}

export function insertDecisionParams(row: DecisionLogInsert): Record<string, SqlParam> {
  const opt = (v: string | number | null) => sql.string(v === null ? '' : String(v));
  return {
    decision_id: sql.string(row.decisionId),
    decided_at: sql.timestamp(row.decidedAt),
    decided_by: sql.string(row.decidedBy),
    country_code: sql.string(row.countryCode),
    state_code: sql.string(row.stateCode),
    action: sql.string(row.action),
    offer: opt(row.offer),
    rec_pct_a: opt(row.rec?.a ?? null),
    rec_pct_b: opt(row.rec?.b ?? null),
    rec_pct_c: opt(row.rec?.c ?? null),
    pct_a: sql.int(row.next.a),
    pct_b: sql.int(row.next.b),
    pct_c: sql.int(row.next.c),
    prev_pct_a: sql.int(row.prev.a),
    prev_pct_b: sql.int(row.prev.b),
    prev_pct_c: sql.int(row.prev.c),
    paused_offers: opt(row.pausedOffers),
    revisit_on: opt(row.revisitOn),
    source_run_us: opt(row.sourceRunMicros),
    reason: opt(row.reason),
  };
}

export async function insertDecision(db: SqlRunner, cfg: AppConfig, row: DecisionLogInsert): Promise<void> {
  await db.query(insertDecisionSql(cfg), insertDecisionParams(row));
}
