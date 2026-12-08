# Databricks notebook source
# MAGIC %md
# MAGIC # Phone Offer Bandit - generate synthetic data
# MAGIC
# MAGIC Run this first, on serverless compute. It rebuilds the synthetic source tables `states`, `applications` and `loan_outcomes` in `${catalog}.${schema}` for two countries, MX and US. It then creates `decision_log` and `bandit_recommendations` if they are missing, and migrates them in place if they still have the single-country (MX-only) layout. All data is synthetic. Seed 42.

# COMMAND ----------

# === PURE: begin (no Spark in this block; tests/test_offer_bandit.py executes it) ===
import numpy as np
import pandas as pd
from datetime import date

SEED = 42
N_APPS_MX = 200_000
N_APPS_US = 150_000
DAYS = 90
CHANNELS = ["Store", "Kiosk", "E-commerce"]
OFFERS = ["A", "B", "C"]
OFFER_P = [0.34, 0.33, 0.33]

# Per-offer effects shared by both countries (spec section 12).
TAKE_UPLIFT_PP = {"A": 0.0, "B": 7.0, "C": 4.0}
C_GOOD_LOAN_VGM_UPLIFT = 0.15
# Planted story: Offer B on Kiosk has FPD15 +10 pp in the planted states of each country.
PLANTED_KIOSK_B_FPD_PP = 10.0

# code, name, centroid lat/lon (from client/public/mx_states.geojson), population in thousands
# (INEGI 2020, used only as a volume weight), and the TOTAL FPD15 change vs Offer A in percentage
# points for B and C.
# Defaults are B +4 and C +1 (spec 12). Southern states: B's penalty is small, so B wins.
# A few high-default states: both upsells add risk, so A wins. Everything else: C wins.
STATES_MX = [
    ("AGU", "Aguascalientes", 22.02, -102.36, 1426, 9.0, 12.0),
    ("BCN", "Baja California", 30.58, -115.11, 3769, 4.0, 1.0),
    ("BCS", "Baja California Sur", 25.94, -112.06, 798, 4.0, 1.0),
    ("CAM", "Campeche", 18.84, -90.29, 928, 4.0, 1.0),
    ("CHP", "Chiapas", 16.50, -92.47, 5543, 0.5, 8.0),
    ("CHH", "Chihuahua", 28.82, -106.46, 3742, 4.0, 1.0),
    ("CMX", "Ciudad de México", 19.27, -99.13, 9210, 4.0, 1.0),
    ("COA", "Coahuila", 27.31, -102.04, 3147, 4.0, 1.0),
    ("COL", "Colima", 19.14, -103.92, 731, 4.0, 1.0),
    ("DUR", "Durango", 24.93, -104.92, 1833, 9.0, 12.0),
    ("GUA", "Guanajuato", 20.89, -101.03, 6167, 4.0, 1.0),
    ("GRO", "Guerrero", 17.67, -99.90, 3541, 0.5, 8.0),
    ("HID", "Hidalgo", 20.48, -98.87, 3083, 4.0, 1.0),
    ("JAL", "Jalisco", 20.60, -103.62, 8348, 4.0, 1.0),
    ("MEX", "Estado de México", 19.37, -99.64, 16992, 4.0, 1.0),
    ("MIC", "Michoacán", 19.21, -101.89, 4749, 4.0, 1.0),
    ("MOR", "Morelos", 18.75, -99.07, 1972, 9.0, 12.0),
    ("NAY", "Nayarit", 21.85, -104.89, 1235, 9.0, 12.0),
    ("NLE", "Nuevo León", 25.57, -99.96, 5784, 4.0, 1.0),
    ("OAX", "Oaxaca", 16.96, -96.43, 4132, 0.5, 8.0),
    ("PUE", "Puebla", 19.01, -97.88, 6583, 4.0, 1.0),
    ("QUE", "Querétaro", 20.83, -99.86, 2368, 9.0, 12.0),
    ("ROO", "Quintana Roo", 19.68, -88.12, 1858, 4.0, 1.0),
    ("SIN", "Sinaloa", 25.02, -107.48, 3027, 4.0, 1.0),
    ("SLP", "San Luis Potosí", 22.60, -100.43, 2822, 9.0, 12.0),
    ("SON", "Sonora", 29.70, -110.81, 2945, 4.0, 1.0),
    ("TAB", "Tabasco", 17.95, -92.58, 2403, 0.5, 8.0),
    ("TAM", "Tamaulipas", 24.30, -98.62, 3528, 4.0, 1.0),
    ("TLA", "Tlaxcala", 19.42, -98.16, 1343, 9.0, 12.0),
    ("VER", "Veracruz", 19.37, -96.39, 8063, 4.0, 1.0),
    ("YUC", "Yucatán", 20.79, -88.93, 2321, 9.0, 12.0),
    ("ZAC", "Zacatecas", 23.31, -102.70, 1622, 9.0, 12.0),
]

# US: 50 states + DC (USPS codes). Centroids: largest polygon of Natural Earth 10m admin-1
# (the same data as client/public/us_states.geojson). Population: 2020 Census in thousands, volume weight only.
# Planted story (per spec):
#   TX and FL: Offer B on Kiosk has FPD15 +10 pp (PLANTED_KIOSK_B_FPD_PP), so C wins.
#   Midwest OH, MI, IN, WI: B's penalty is small (0.5 pp) and C's is large, so B wins.
#   Rest: a mix of A and C. Offer B adds risk everywhere in the rest (B +15), so B never wins there.
#         "A" states also add risk to C (C +12), so A wins. "C" states do not (C +1), so C wins.
STATES_US = [
    ("AK", "Alaska", 64.57, -152.73, 733, 15.0, 1.0),
    ("AL", "Alabama", 32.79, -86.83, 5024, 15.0, 12.0),
    ("AR", "Arkansas", 34.90, -92.44, 3011, 15.0, 12.0),
    ("AZ", "Arizona", 34.29, -111.66, 7152, 15.0, 12.0),
    ("CA", "California", 37.25, -119.61, 39538, 15.0, 12.0),
    ("CO", "Colorado", 39.00, -105.55, 5773, 15.0, 12.0),
    ("CT", "Connecticut", 41.62, -72.73, 3605, 15.0, 12.0),
    ("DC", "District of Columbia", 38.91, -77.01, 690, 15.0, 1.0),
    ("DE", "Delaware", 39.00, -75.51, 990, 15.0, 1.0),
    ("FL", "Florida", 28.66, -82.49, 21538, 4.0, 1.0),
    ("GA", "Georgia", 32.66, -83.46, 10711, 15.0, 12.0),
    ("HI", "Hawaii", 19.60, -155.52, 1455, 15.0, 1.0),
    ("IA", "Iowa", 42.08, -93.50, 3190, 15.0, 1.0),
    ("ID", "Idaho", 44.39, -114.65, 1839, 15.0, 1.0),
    ("IL", "Illinois", 40.13, -89.15, 12812, 15.0, 1.0),
    ("IN", "Indiana", 39.92, -86.29, 6785, 0.5, 10.0),
    ("KS", "Kansas", 38.48, -98.38, 2938, 15.0, 1.0),
    ("KY", "Kentucky", 37.53, -85.29, 4506, 15.0, 12.0),
    ("LA", "Louisiana", 31.09, -92.02, 4658, 15.0, 12.0),
    ("MA", "Massachusetts", 42.28, -71.83, 7029, 15.0, 12.0),
    ("MD", "Maryland", 39.06, -76.80, 6177, 15.0, 1.0),
    ("ME", "Maine", 45.40, -69.24, 1362, 15.0, 1.0),
    ("MI", "Michigan", 44.87, -85.74, 10077, 0.5, 10.0),
    ("MN", "Minnesota", 46.34, -94.20, 5706, 15.0, 1.0),
    ("MO", "Missouri", 38.37, -92.48, 6155, 15.0, 1.0),
    ("MS", "Mississippi", 32.76, -89.67, 2961, 15.0, 12.0),
    ("MT", "Montana", 47.03, -109.64, 1084, 15.0, 1.0),
    ("NC", "North Carolina", 35.55, -79.41, 10439, 15.0, 12.0),
    ("ND", "North Dakota", 47.44, -100.47, 779, 15.0, 1.0),
    ("NE", "Nebraska", 41.53, -99.81, 1961, 15.0, 1.0),
    ("NH", "New Hampshire", 43.69, -71.58, 1378, 15.0, 1.0),
    ("NJ", "New Jersey", 40.20, -74.67, 9288, 15.0, 12.0),
    ("NM", "New Mexico", 34.42, -106.11, 2118, 15.0, 1.0),
    ("NV", "Nevada", 39.35, -116.65, 3105, 15.0, 12.0),
    ("NY", "New York", 43.05, -75.76, 20201, 15.0, 12.0),
    ("OH", "Ohio", 40.42, -82.71, 11799, 0.5, 10.0),
    ("OK", "Oklahoma", 35.59, -97.51, 3959, 15.0, 12.0),
    ("OR", "Oregon", 43.94, -120.55, 4237, 15.0, 12.0),
    ("PA", "Pennsylvania", 40.90, -77.84, 13003, 15.0, 12.0),
    ("RI", "Rhode Island", 41.69, -71.59, 1097, 15.0, 1.0),
    ("SC", "South Carolina", 33.92, -80.90, 5118, 15.0, 12.0),
    ("SD", "South Dakota", 44.44, -100.23, 887, 15.0, 1.0),
    ("TN", "Tennessee", 35.85, -86.34, 6911, 15.0, 12.0),
    ("TX", "Texas", 31.51, -99.36, 29145, 4.0, 1.0),
    ("UT", "Utah", 39.33, -111.67, 3272, 15.0, 1.0),
    ("VA", "Virginia", 37.52, -78.89, 8642, 15.0, 1.0),
    ("VT", "Vermont", 44.07, -72.67, 643, 15.0, 1.0),
    ("WA", "Washington", 47.37, -120.42, 7706, 15.0, 12.0),
    ("WI", "Wisconsin", 44.64, -89.74, 5894, 0.5, 10.0),
    ("WV", "West Virginia", 38.65, -80.61, 1794, 15.0, 12.0),
    ("WY", "Wyoming", 43.00, -107.55, 577, 15.0, 1.0),
]

# Per-country settings. MX keeps the original single-country values exactly (the MX rows are
# byte-identical to the pre-US generator). US uses a separate RNG stream (see build_frames).
COUNTRIES = {
    "MX": {
        "currency": "MXN",
        "app_prefix": "APP",
        "channel_p": [0.60, 0.25, 0.15],
        "take_a": 0.50,
        "fpd_a": 0.09,
        "good_vgm": 1600.0,
        "default_vgm": -3000.0,
        "finance_mean": 4500.0,
        "finance_sd": 900.0,
        "finance_clip": (1500.0, 9000.0),
        "planted_kiosk_states": ("JAL", "NLE"),
        "states": STATES_MX,
    },
    "US": {
        "currency": "USD",
        "app_prefix": "APUS",
        "channel_p": [0.55, 0.20, 0.25],
        "take_a": 0.45,
        "fpd_a": 0.07,
        "good_vgm": 160.0,
        "default_vgm": -300.0,
        "finance_mean": 450.0,
        "finance_sd": 90.0,
        "finance_clip": (150.0, 900.0),
        "planted_kiosk_states": ("TX", "FL"),
        "states": STATES_US,
    },
}


def _country_frames(country, rng, anchor, n, days):
    """One country's synthetic states, applications and loan_outcomes. Same logic for MX and US."""
    cfg = COUNTRIES[country]
    states = pd.DataFrame(
        cfg["states"], columns=["state_code", "state_name", "lat", "lon", "pop_k", "b_fpd_pp", "c_fpd_pp"]
    )
    weights = states["pop_k"].to_numpy(dtype=float)
    weights = weights / weights.sum()

    state = states["state_code"].to_numpy()[rng.choice(len(states), size=n, p=weights)]
    channel = rng.choice(CHANNELS, size=n, p=cfg["channel_p"])
    offer = rng.choice(OFFERS, size=n, p=OFFER_P)
    day_offset = rng.integers(0, days, size=n)
    app_date = (np.datetime64(anchor, "D") - day_offset.astype("timedelta64[D]")).astype(str)

    is_b = offer == "B"
    is_c = offer == "C"
    by_state = states.set_index("state_code")
    b_pp = by_state["b_fpd_pp"].reindex(state).to_numpy(dtype=float)
    c_pp = by_state["c_fpd_pp"].reindex(state).to_numpy(dtype=float)

    take_p = cfg["take_a"] + np.select(
        [is_b, is_c], [TAKE_UPLIFT_PP["B"] / 100, TAKE_UPLIFT_PP["C"] / 100], default=0.0
    )
    fpd_pp = np.select([is_b, is_c], [b_pp, c_pp], default=0.0)
    planted = is_b & (channel == "Kiosk") & np.isin(state, cfg["planted_kiosk_states"])
    fpd_p = cfg["fpd_a"] + fpd_pp / 100 + planted * PLANTED_KIOSK_B_FPD_PP / 100

    accepted = rng.random(n) < take_p
    finance = np.round(np.clip(rng.normal(cfg["finance_mean"], cfg["finance_sd"], n), *cfg["finance_clip"]), 2)
    defaulted = accepted & (rng.random(n) < fpd_p)
    noise = 1 + rng.normal(0, 0.10, n)
    good_margin = cfg["good_vgm"] * np.where(is_c, 1 + C_GOOD_LOAN_VGM_UPLIFT, 1.0)
    vgm = np.where(
        defaulted,
        finance * cfg["default_vgm"] / cfg["finance_mean"],
        finance * good_margin / cfg["finance_mean"],
    ) * noise
    vgm = np.round(vgm, 2)

    app_id = np.array([f"{cfg['app_prefix']}{i:07d}" for i in range(1, n + 1)])
    applications = pd.DataFrame(
        {
            "app_id": app_id,
            "app_date": app_date,
            "country_code": country,
            "state_code": state,
            "channel": channel,
            "offer": offer,
            "accepted": accepted,
            "finance_amount_lc": np.where(accepted, finance, np.nan),
        }
    )
    loan_outcomes = pd.DataFrame(
        {
            "app_id": app_id[accepted],
            "fpd15": defaulted[accepted],
            "vgm_lc": vgm[accepted],
        }
    ).reset_index(drop=True)
    states_out = states[["state_code", "state_name", "lat", "lon"]].assign(
        country_code=country, currency=cfg["currency"]
    )[["country_code", "state_code", "state_name", "lat", "lon", "currency"]]
    return {"states": states_out.reset_index(drop=True), "applications": applications, "loan_outcomes": loan_outcomes}


def build_frames(seed=SEED, anchor=None, n_apps=N_APPS_MX, n_apps_us=N_APPS_US, days=DAYS):
    """Pandas-only generator. Returns {'states', 'applications', 'loan_outcomes'} as DataFrames for MX and US.

    MX uses default_rng(seed), exactly as the single-country generator did, so its rows do not change.
    US uses default_rng([seed, 1]), an independent stream.
    """
    anchor = anchor or date.today()
    mx = _country_frames("MX", np.random.default_rng(seed), anchor, int(n_apps), days)
    us = _country_frames("US", np.random.default_rng([seed, 1]), anchor, int(n_apps_us), days)
    return {key: pd.concat([mx[key], us[key]], ignore_index=True) for key in ("states", "applications", "loan_outcomes")}
# === PURE: end ===

# COMMAND ----------

import re
from pyspark.sql.types import StructType, StructField, StringType, DoubleType, BooleanType

dbutils.widgets.text("catalog", "main", "Catalog")
dbutils.widgets.text("schema", "offer_bandit", "Schema")
CATALOG = dbutils.widgets.get("catalog").strip()
SCHEMA = dbutils.widgets.get("schema").strip()
for _label, _value in (("catalog", CATALOG), ("schema", SCHEMA)):
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,254}", _value):
        raise ValueError(f"{_label} '{_value}' is not a valid identifier")


def tbl(name):
    return f"`{CATALOG}`.`{SCHEMA}`.`{name}`"


def table_columns(name):
    """Column names of an existing table, or None when the table does not exist."""
    full = f"{CATALOG}.{SCHEMA}.{name}"
    if not spark.catalog.tableExists(full):
        return None
    return {field.name for field in spark.table(full).schema.fields}


spark.sql(f"CREATE SCHEMA IF NOT EXISTS `{CATALOG}`.`{SCHEMA}`")

# COMMAND ----------

frames = build_frames(seed=SEED, anchor=date.today())

STATES_SCHEMA = StructType([
    StructField("country_code", StringType()),
    StructField("state_code", StringType()),
    StructField("state_name", StringType()),
    StructField("lat", DoubleType()),
    StructField("lon", DoubleType()),
    StructField("currency", StringType()),
])
APPS_SCHEMA = StructType([
    StructField("app_id", StringType()),
    StructField("app_date", StringType()),
    StructField("country_code", StringType()),
    StructField("state_code", StringType()),
    StructField("channel", StringType()),
    StructField("offer", StringType()),
    StructField("accepted", BooleanType()),
    StructField("finance_amount_lc", DoubleType()),
])
LOANS_SCHEMA = StructType([
    StructField("app_id", StringType()),
    StructField("fpd15", BooleanType()),
    StructField("vgm_lc", DoubleType()),
])


def stage(view_name, pdf, schema):
    """Object-dtype copy so NaN becomes NULL and numpy scalars become Python scalars."""
    clean = pdf.astype(object).where(pdf.notna(), None)
    spark.createDataFrame(clean, schema=schema).createOrReplaceTempView(view_name)


stage("stg_states", frames["states"], STATES_SCHEMA)
stage("stg_applications", frames["applications"], APPS_SCHEMA)
stage("stg_loan_outcomes", frames["loan_outcomes"], LOANS_SCHEMA)

# COMMAND ----------

# Source tables: rebuilt on every run, so the schema and COMMENTs always match this notebook.
# CREATE OR REPLACE drops grants, so re-apply them after each run (see README).
spark.sql(f"""
CREATE OR REPLACE TABLE {tbl('states')} (
  country_code STRING COMMENT 'Country code: MX or US. Part of the logical key with state_code.',
  state_code STRING COMMENT 'State code, unique within country_code. MX: ISO 3166-2 without the MX- prefix, e.g. JAL. US: USPS two-letter code, e.g. TX.',
  state_name STRING COMMENT 'State name, e.g. Jalisco (MX, Spanish) or Texas (US).',
  lat DOUBLE COMMENT 'Approximate centroid latitude (WGS84), used for map labels.',
  lon DOUBLE COMMENT 'Approximate centroid longitude (WGS84), used for map labels.',
  currency STRING COMMENT 'Local currency of the country: MXN (MX) or USD (US). Money columns in other tables are in this currency. Never sum money across currencies.'
)
COMMENT 'Reference data for the Phone Offer Bandit: 32 Mexican states (MX) and 50 US states plus DC (US), keyed by country_code and state_code. Synthetic demo data only.'
""")

spark.sql(f"""
CREATE OR REPLACE TABLE {tbl('applications')} (
  app_id STRING COMMENT 'Primary key. One row per phone financing application.',
  app_date DATE COMMENT 'Application date. Synthetic, last 90 days.',
  country_code STRING COMMENT 'Country code: MX or US. Filter or group by it, because offers and money are not comparable across countries.',
  state_code STRING COMMENT 'State code within the country (see states). Foreign key to states on (country_code, state_code).',
  channel STRING COMMENT 'Sales channel: Store, Kiosk or E-commerce. Used to explain results, not as a bandit segment.',
  offer STRING COMMENT 'Offer shown to the customer: A = Standard (control), B = Lower down payment (DP 5% instead of 10%), C = Longer term (12 months instead of 8).',
  accepted BOOLEAN COMMENT 'True when the customer took the offer. This is the take rate numerator.',
  finance_amount_lc DECIMAL(12,2) COMMENT 'Amount financed in local currency: MXN for MX, USD for US. NULL when the offer was not accepted.'
)
COMMENT 'Phone financing applications with the offer shown and whether it was accepted, for MX and US. Synthetic demo data only.'
""")

spark.sql(f"""
CREATE OR REPLACE TABLE {tbl('loan_outcomes')} (
  app_id STRING COMMENT 'Foreign key to applications.app_id. Only accepted applications have a row here.',
  fpd15 BOOLEAN COMMENT 'First payment default at 15 days. True when the loan defaulted on its first payment. FPD15 rate = fpd15 / accepted loans.',
  vgm_lc DECIMAL(12,2) COMMENT 'Gross margin of the loan in local currency (MXN for MX, USD for US). Positive for a good loan, negative when the loan defaults. Declined applications count as 0 in VGM per app.'
)
COMMENT 'Outcomes for accepted loans: first payment default and gross margin (VGM), in local currency. Synthetic demo data only.'
""")

spark.sql(f"INSERT INTO {tbl('states')} SELECT country_code, state_code, state_name, lat, lon, currency FROM stg_states")
spark.sql(f"""
INSERT INTO {tbl('applications')}
SELECT app_id, CAST(app_date AS DATE), country_code, state_code, channel, offer, accepted, CAST(finance_amount_lc AS DECIMAL(12,2))
FROM stg_applications
""")
spark.sql(f"""
INSERT INTO {tbl('loan_outcomes')}
SELECT app_id, fpd15, CAST(vgm_lc AS DECIMAL(12,2)) FROM stg_loan_outcomes
""")

# COMMAND ----------

# Written by the app (decision_log) and by bandit_update (bandit_recommendations).
# Never dropped here, so decisions survive reruns. Idempotent for both layouts:
#   - missing table: created with the current layout
#   - single-country layout (no country_code): decision_log gets country_code added in place
#     (ALTER keeps its rows and grants); bandit_recommendations is derived data, so it is replaced
#     and bandit_update must run again to refill it
#   - current layout: left alone

decision_log_cols = table_columns("decision_log")
if decision_log_cols is None:
    spark.sql(f"""
CREATE TABLE {tbl('decision_log')} (
  decision_id STRING COMMENT 'UUID for this decision.',
  decided_at TIMESTAMP COMMENT 'When the decision was made (UTC).',
  decided_by STRING COMMENT 'Email of the app user who made the decision.',
  country_code STRING COMMENT 'Country code of the state the decision applies to: MX or US. NULL for rows written before this column existed (all MX).',
  state_code STRING COMMENT 'State code within the country the decision applies to.',
  action STRING COMMENT 'One of approved, rejected, deferred, paused, resumed. Append-only audit: one row per action.',
  offer STRING COMMENT 'B or C for paused and resumed. NULL for other actions.',
  rec_pct_a INT COMMENT 'Recommended traffic percent for Offer A shown to the manager (after paused offers were removed).',
  rec_pct_b INT COMMENT 'Recommended traffic percent for Offer B shown to the manager.',
  rec_pct_c INT COMMENT 'Recommended traffic percent for Offer C shown to the manager.',
  pct_a INT COMMENT 'Live traffic percent for Offer A after this action.',
  pct_b INT COMMENT 'Live traffic percent for Offer B after this action.',
  pct_c INT COMMENT 'Live traffic percent for Offer C after this action.',
  prev_pct_a INT COMMENT 'Live traffic percent for Offer A before this action.',
  prev_pct_b INT COMMENT 'Live traffic percent for Offer B before this action.',
  prev_pct_c INT COMMENT 'Live traffic percent for Offer C before this action.',
  paused_offers STRING COMMENT 'Offers paused after this action, e.g. B or B,C. NULL when none are paused.',
  revisit_on DATE COMMENT 'Revisit date. Only set for deferred.',
  source_run_ts TIMESTAMP COMMENT 'run_ts of the bandit_recommendations run that was on screen. Joins exactly to bandit_recommendations.run_ts (microsecond precision).',
  reason STRING COMMENT 'Free-text reason. Required for every action except approved.'
)
COMMENT 'Append-only audit log of every decision a risk manager made in the Phone Offer Bandit app. Source of truth for who changed what and why.'
""")
elif "country_code" not in decision_log_cols:
    spark.sql(f"""
ALTER TABLE {tbl('decision_log')} ADD COLUMNS (
  country_code STRING COMMENT 'Country code of the state the decision applies to: MX or US. NULL for rows written before this column existed (all MX).' AFTER decided_by
)
""")
    print("migrated decision_log: added country_code after decided_by")

bandit_cols = table_columns("bandit_recommendations")
if bandit_cols is None or "country_code" not in bandit_cols:
    if bandit_cols is not None:
        print("bandit_recommendations has the single-country layout: replacing it (derived data, run bandit_update next)")
    spark.sql(f"""
CREATE OR REPLACE TABLE {tbl('bandit_recommendations')} (
  run_ts TIMESTAMP COMMENT 'Bandit job run time (microsecond precision). All rows from one run share this value, for both countries. The latest run is max(run_ts).',
  country_code STRING COMMENT 'Country code: MX or US.',
  state_code STRING COMMENT 'State code within the country.',
  offer STRING COMMENT 'A = Standard, B = Lower down payment, C = Longer term.',
  n_apps BIGINT COMMENT 'Applications for this country, state and offer in the lookback window (90 days by default).',
  take_rate DOUBLE COMMENT 'Accepted / applications for this country, state and offer.',
  fpd15_rate DOUBLE COMMENT 'FPD15 defaults / accepted loans for this country, state and offer. NULL when nothing was accepted.',
  vgm_per_app DOUBLE COMMENT 'Mean gross margin per application in local currency (MXN for MX, USD for US), declined applications count as 0. This is the bandit reward.',
  p_best DOUBLE COMMENT 'Thompson sampling probability that this offer has the highest VGM per app in this state (10,000 draws).',
  recommended_pct INT COMMENT 'Recommended traffic percent = 10 + 70 x p_best, rounded so the three offers sum to 100 per country and state.',
  is_winner BOOLEAN COMMENT 'True for the offer with the highest p_best in the state. Exactly one per country and state per run.'
)
COMMENT 'Output of the bandit_update job: per country, state and offer, the metrics, the posterior chance of being best, and the recommended traffic split. Synthetic demo data only.'
""")

# COMMAND ----------

# Summary, so the job output shows what was written.
for name in ["states", "applications", "loan_outcomes", "decision_log", "bandit_recommendations"]:
    print(f"{CATALOG}.{SCHEMA}.{name}: {spark.table(f'{CATALOG}.{SCHEMA}.{name}').count():,} rows")
