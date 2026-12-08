import type { DecisionAction, OfferCode, Split } from './offers';
import type { CountryCode } from './states';

/** A row of Lakebase `app.offer_split`, as returned by `GET /api/split/:country[/:state]`. */
export interface OfferSplitRow {
  country_code: CountryCode;
  state_code: string;
  pct_a: number;
  pct_b: number;
  pct_c: number;
  paused_b: boolean;
  paused_c: boolean;
  split_set_by: string;
  split_set_at: string;
  last_action: 'none' | DecisionAction;
  last_action_by: string | null;
  last_action_at: string | null;
  /** YYYY-MM-DD, set by defer and cleared by any other action. */
  revisit_on: string | null;
}

export interface SplitListResponse {
  country_code: CountryCode;
  states: OfferSplitRow[];
  /** Today's date in the country's business time zone, so badges agree with server validation. */
  today: string;
}

/** `GET /api/bandit/:country/winners` - one row per state of the country from the latest (global) bandit run. */
export interface WinnerRow {
  state_code: string;
  winning_offer: OfferCode;
  p_best: number;
}

export interface WinnersResponse {
  country_code: CountryCode;
  runTs: string | null;
  winners: WinnerRow[];
}

/** `GET /api/bandit/:country/states/:state` - offer metrics for one state from the latest (global) run. */
export interface OfferMetricRow {
  offer: OfferCode;
  n_apps: number;
  take_rate: number;
  fpd15_rate: number;
  vgm_per_app: number;
  p_best: number;
  recommended_pct: number;
  is_winner: boolean;
}

export interface StateMetricsResponse {
  country_code: CountryCode;
  state_code: string;
  runTs: string | null;
  metrics: OfferMetricRow[];
  /** Raw bandit split (ignores pauses). The UI removes paused offers with `effectiveRecommendation`. */
  rawRecommendation: Split | null;
}

/** `GET /api/split/:country/:state/decisions` - last 5 rows of Delta `decision_log`. */
export interface DecisionLogRow {
  decision_id: string;
  decided_at: string;
  decided_by: string;
  action: DecisionAction;
  offer: OfferCode | null;
  pct_a: number | null;
  pct_b: number | null;
  pct_c: number | null;
  revisit_on: string | null;
  reason: string | null;
}

export interface DecisionsResponse {
  decisions: DecisionLogRow[];
}

/** 200 (both writes ok) or 207 (Lakebase ok, Delta audit insert failed). */
export interface DecisionResponse {
  ok: true;
  decisionId: string;
  state: OfferSplitRow;
  lakebase: 'ok';
  delta: 'ok' | 'failed';
}

export interface ApiErrorBody {
  error: string;
  code: string;
  details?: string[];
}
