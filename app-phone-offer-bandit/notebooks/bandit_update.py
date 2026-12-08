# Databricks notebook source
# MAGIC %md
# MAGIC # Phone Offer Bandit - bandit update (job notebook)
# MAGIC
# MAGIC Implements spec section 7 for MX and US. For each country, state and offer it computes the posterior of mean VGM per application (declined = 0), runs 10,000 Thompson draws, and appends one row per country, state and offer to `bandit_recommendations` with a single `run_ts` (microsecond precision). The weak prior is pooled to the national mean of each offer **within each country**, never across countries. VGM is in local currency. Serverless. Parameters: `catalog`, `schema`, `lookback_days` (default 90). The job does not read Lakebase and ignores pauses; the app handles those.

# COMMAND ----------

# === PURE: begin (no Spark in this block; tests/test_offer_bandit.py executes it) ===
import math
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd

SEED = 42
OFFERS = ["A", "B", "C"]
N_DRAWS = 10_000
PRIOR_N = 50.0  # pseudo-applications of weak prior, pooled to the national mean of each offer within a country
MIN_PCT = 10
RANGE_PCT = 70

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def run_micros(run_ts: datetime) -> int:
    """Exact microseconds since the Unix epoch. Integer arithmetic, so no float rounding."""
    if run_ts.tzinfo is None:
        raise ValueError("run_ts must be timezone-aware (UTC)")
    delta = run_ts - _EPOCH
    return (delta.days * 86_400 + delta.seconds) * 1_000_000 + delta.microseconds


def stats_sql(applications: str, loan_outcomes: str, cutoff: str) -> str:
    """Per country, state and offer aggregates over applications from `cutoff` (inclusive). Plain SQL, runs on Spark and DuckDB."""
    return f"""
WITH base AS (
  SELECT a.country_code, a.state_code, a.offer, a.accepted,
         CASE WHEN a.accepted AND l.fpd15 THEN 1 ELSE 0 END AS is_fpd,
         COALESCE(CAST(l.vgm_lc AS DOUBLE), 0.0) AS reward
  FROM {applications} a
  LEFT JOIN {loan_outcomes} l ON l.app_id = a.app_id
  WHERE a.app_date >= DATE '{cutoff}'
)
SELECT country_code, state_code, offer,
       COUNT(*) AS n_apps,
       SUM(CASE WHEN accepted THEN 1 ELSE 0 END) AS n_accepted,
       SUM(is_fpd) AS n_fpd,
       SUM(reward) AS sum_reward,
       SUM(reward * reward) AS sum_sq_reward
FROM base
GROUP BY country_code, state_code, offer
ORDER BY country_code, state_code, offer
"""


def recommended_split(p) -> list:
    """10 + 70 x p_best per offer, rounded so the three values sum to exactly 100 (largest remainder)."""
    raw = [MIN_PCT + RANGE_PCT * float(x) for x in p]
    base = [math.floor(r + 1e-9) for r in raw]
    short = 100 - sum(base)
    order = sorted(range(len(raw)), key=lambda i: raw[i] - base[i], reverse=True)
    for i in order[:short]:
        base[i] += 1
    if sum(base) != 100 or any(b < MIN_PCT or b > MIN_PCT + RANGE_PCT for b in base):
        raise ValueError(f"invalid split {base} from p={list(p)}")
    return base


def _check_offers(stats: pd.DataFrame) -> None:
    per_state = stats.groupby(["country_code", "state_code"])["offer"].agg(lambda x: tuple(sorted(x)))
    if not per_state.map(lambda offers: offers == tuple(OFFERS)).all():
        raise ValueError("every country and state must have exactly offers A, B and C")


def national_prior(stats: pd.DataFrame) -> pd.DataFrame:
    """Mean and sd of reward per offer, pooled over all states of the SAME country. Never pooled across countries."""
    s = stats.assign(n=stats["n_apps"].astype(float))
    nat = s.groupby(["country_code", "offer"])[["n", "sum_reward", "sum_sq_reward"]].sum()
    nat_mean = nat["sum_reward"] / nat["n"]
    nat_var = (nat["sum_sq_reward"] - nat["n"] * nat_mean ** 2) / (nat["n"] - 1)
    out = pd.DataFrame({"prior_mean": nat_mean, "prior_sd": np.sqrt(nat_var.clip(lower=0))})
    return out.reset_index()


def posterior(stats: pd.DataFrame, prior_n: float = PRIOR_N) -> pd.DataFrame:
    """Spec section 7, steps 1-2: descriptive metrics and the Normal posterior of mean reward per state and offer.

    Pure per-row math except for the national prior, which only uses rows of the same country.
    """
    _check_offers(stats)
    s = stats.copy()
    s["n"] = s["n_apps"].astype(float)
    s = s.merge(national_prior(stats), on=["country_code", "offer"], how="left")

    # Step 1: descriptive metrics.
    s["take_rate"] = s["n_accepted"] / s["n"]
    accepted_nonzero = s["n_accepted"].where(s["n_accepted"] > 0)
    s["fpd15_rate"] = s["n_fpd"] / accepted_nonzero
    s["vgm_per_app"] = s["sum_reward"] / s["n"]

    # Step 2: Normal posterior, mu ~ N(post_mean, post_sd^2).
    # Sample sd of the per-application reward (declined = 0), falling back to the national sd for n < 2.
    denom = np.maximum(s["n"] - 1, 1.0)
    sample_var = (s["sum_sq_reward"] - s["n"] * s["vgm_per_app"] ** 2) / denom
    sample_sd = np.sqrt(sample_var.clip(lower=0))
    s["sd"] = np.where(s["n"] > 1, sample_sd, s["prior_sd"])
    s["post_mean"] = (prior_n * s["prior_mean"] + s["n"] * s["vgm_per_app"]) / (prior_n + s["n"])
    s["post_sd"] = s["sd"] / np.sqrt(prior_n + s["n"])
    return s


def compute_recommendations(stats: pd.DataFrame, n_draws: int = N_DRAWS, prior_n: float = PRIOR_N, seed: int = SEED) -> pd.DataFrame:
    """Spec section 7, steps 1-6, for every country and state. Pure pandas/numpy, no Spark.

    Rows are processed in (country_code, state_code) order, so the MX draws do not depend on US data.
    """
    s = posterior(stats, prior_n=prior_n)

    # Step 3: Thompson sampling, n_draws per state, one draw per offer per iteration.
    rng = np.random.default_rng(seed)
    rows = []
    for (country, state), g in s.groupby(["country_code", "state_code"], sort=True):
        g = g.set_index("offer").loc[OFFERS]
        draws = rng.normal(g["post_mean"].to_numpy(), g["post_sd"].to_numpy(), size=(n_draws, len(OFFERS)))
        p = np.bincount(draws.argmax(axis=1), minlength=len(OFFERS)) / n_draws
        # Step 4: recommended split.
        pct = recommended_split(p)
        # Step 5: is_winner is the offer with the highest p_best.
        winner_idx = int(np.argmax(p))
        for k, offer in enumerate(OFFERS):
            r = g.loc[offer]
            rows.append({
                "country_code": country,
                "state_code": state,
                "offer": offer,
                "n_apps": int(r["n"]),
                "take_rate": float(r["take_rate"]),
                "fpd15_rate": None if pd.isna(r["fpd15_rate"]) else float(r["fpd15_rate"]),
                "vgm_per_app": float(r["vgm_per_app"]),
                "p_best": float(p[k]),
                "recommended_pct": int(pct[k]),
                "is_winner": bool(k == winner_idx),
            })
    return pd.DataFrame(rows)
# === PURE: end ===

# COMMAND ----------

import re
from pyspark.sql.types import StructType, StructField, StringType, LongType, DoubleType, IntegerType, BooleanType

dbutils.widgets.text("catalog", "main", "Catalog")
dbutils.widgets.text("schema", "offer_bandit", "Schema")
dbutils.widgets.text("lookback_days", "90", "Lookback days")
CATALOG = dbutils.widgets.get("catalog").strip()
SCHEMA = dbutils.widgets.get("schema").strip()
LOOKBACK_DAYS = int(dbutils.widgets.get("lookback_days"))
for _label, _value in (("catalog", CATALOG), ("schema", SCHEMA)):
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,254}", _value):
        raise ValueError(f"{_label} '{_value}' is not a valid identifier")
if not 1 <= LOOKBACK_DAYS <= 3650:
    raise ValueError("lookback_days must be between 1 and 3650")


def tbl(name):
    return f"`{CATALOG}`.`{SCHEMA}`.`{name}`"


# COMMAND ----------

cutoff = (date.today() - timedelta(days=LOOKBACK_DAYS - 1)).isoformat()
stats = spark.sql(stats_sql(tbl("applications"), tbl("loan_outcomes"), cutoff)).toPandas()
groups = stats.groupby(["country_code", "state_code"]).ngroups
if len(stats) != 3 * groups:
    raise ValueError(f"expected 3 offers per country and state, got {len(stats)} rows for {groups} states")
print(f"lookback from {cutoff}: {stats['n_apps'].sum():,} applications across {stats['country_code'].nunique()} countries, {groups} states")

recs = compute_recommendations(stats)

# COMMAND ----------

# One run_ts for the whole run (both countries), stored at microsecond precision. The app joins on it via unix_micros().
RUN_US = run_micros(datetime.now(timezone.utc))
REC_SCHEMA = StructType([
    StructField("country_code", StringType()),
    StructField("state_code", StringType()),
    StructField("offer", StringType()),
    StructField("n_apps", LongType()),
    StructField("take_rate", DoubleType()),
    StructField("fpd15_rate", DoubleType()),
    StructField("vgm_per_app", DoubleType()),
    StructField("p_best", DoubleType()),
    StructField("recommended_pct", IntegerType()),
    StructField("is_winner", BooleanType()),
])
staged = recs.astype(object).where(recs.notna(), None)
spark.createDataFrame(staged, schema=REC_SCHEMA).createOrReplaceTempView("stg_bandit")
spark.sql(f"""
INSERT INTO {tbl('bandit_recommendations')}
  (run_ts, country_code, state_code, offer, n_apps, take_rate, fpd15_rate, vgm_per_app, p_best, recommended_pct, is_winner)
SELECT timestamp_micros(CAST({RUN_US} AS BIGINT)), country_code, state_code, offer, n_apps, take_rate, fpd15_rate,
       vgm_per_app, p_best, recommended_pct, is_winner
FROM stg_bandit
""")

# COMMAND ----------

winners = recs[recs["is_winner"]].sort_values(["country_code", "state_code"])
print(f"run_ts (UTC, microseconds) = {RUN_US} us; rows = {len(recs)}")
for country, g in winners.groupby("country_code"):
    print(f"{country} winners by offer: {g['offer'].value_counts().to_dict()}")
print(winners[["country_code", "state_code", "offer", "p_best"]].to_string(index=False))
