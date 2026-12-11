# Phone Offer Bandit - data notebooks

Synthetic data and the nightly bandit for the Phone Offer Bandit app, for two countries: **MX** (Mexico, 32 states, MXN) and **US** (50 states plus DC, USD). The scenario is a phone-financing lender that offers three financing options per state.

| File | What it does |
| --- | --- |
| `generate_data.py` | Serverless notebook. Rebuilds `states`, `applications` and `loan_outcomes` for MX and US. Creates `decision_log` and `bandit_recommendations` if missing, and migrates them in place if they have the MX-only layout. Seed 42. |
| `bandit_update.py` | Serverless notebook (job). Normal posterior with a weak prior pooled to the national mean per offer **within each country**, 10,000 Thompson draws, `recommended_pct = 10 + 70 x p_best`, appends 249 rows per run (96 MX + 153 US) with one microsecond-precision `run_ts`. |
| `manage_genie_space.py` | Validates, creates or updates the "Phone Offer Bandit - MX and US" Genie space from `genie_space.json`. Local validation runs without a workspace. |
| `genie_space.json` | Genie space definition: five tables, instructions, sample questions, example SQL, benchmarks. |
| `tests/test_offer_bandit.py` | Local tests (no Spark, no workspace). |

CSV snapshots of the tables (full `states` and the latest bandit run, plus a 500-application sample) are in [`../data/`](../data/README.md).

Both notebooks keep their pure logic between `# === PURE: begin` and `# === PURE: end` markers. The tests execute those blocks, so the tests run the same code the notebooks ship.

## Data model (MX and US)

- Every table that is per state has `country_code` (`MX` or `US`). The logical key of a state is `(country_code, state_code)`. US codes are USPS two-letter codes (`TX`), MX codes are ISO codes (`JAL`).
- Money is in local currency and is **never summed across countries**. `states.currency` is `MXN` or `USD`. `finance_amount_lc`, `vgm_lc` and `vgm_per_app` are in that currency.
- `applications`: `country_code` sits after `app_date`. `bandit_recommendations`: `country_code` sits after `run_ts`. `decision_log`: `country_code` sits after `decided_by`.
- MX rows are generated exactly as before (seed 42, about 200k applications). US rows use their own RNG stream (seed 42, stream 1) and about 150k applications over the same 90 days, with channels Store 55%, Kiosk 20%, E-commerce 25%, finance around USD 450, VGM around 160 for a good loan and around -300 for a default, baseline take rate 45% and FPD15 7%.

### Planted stories

| Country | Planted states | Winner | Why |
| --- | --- | --- | --- |
| MX | JAL, NLE | C | Offer B on Kiosk has FPD15 +10 pp |
| MX | OAX, CHP, GRO, TAB | B | B's FPD15 penalty is small |
| US | TX, FL | C | Offer B on Kiosk has FPD15 +10 pp |
| US | OH, MI, IN, WI | B | B's FPD15 penalty is small (+0.5 pp) and C's is large |
| US | the other 45 states | A or C | Offer B adds +15 pp FPD15 everywhere in the rest, so B never wins there. A states also add +12 pp to C, so A wins. C states do not, so C wins. |

The MX story is unchanged. The US rest-of-country B penalty is +15 pp, not +9, because with +9 a small state (for example SD) could flip to B by sampling noise. Across 30 US seeds, the rest of the states never produced a B winner with +15, but the planted Midwest story still flips in about 4 of 30 seeds, because those states have a small margin by design. The tests check seed 42, the shipped data.

## Migration (MX-only to MX and US)

`generate_data` is idempotent for both layouts:

- `states`, `applications`, `loan_outcomes`: `CREATE OR REPLACE` (source tables, rebuilt on every run). Grants on them are re-applied after each run (see below).
- `decision_log`: missing, then created with the new layout. MX-only layout (no `country_code`), then `ALTER TABLE ... ADD COLUMNS (country_code ... AFTER decided_by)`, which keeps the rows and grants. Rows written before the column existed have `country_code` NULL and are MX.
- `bandit_recommendations`: missing or MX-only layout, then `CREATE OR REPLACE` (derived data). Run `bandit_update` afterwards to refill it.

## Catalog and schema

Both notebooks read `catalog` and `schema` widgets. The defaults are `catalog=main` and `schema=offer_bandit`, which are only placeholders. Set them to your own catalog and schema:

- Interactively: change the widget values at the top of the notebook before running it.
- In a job: set `catalog` and `schema` in the notebook task's `base_parameters` (see the job payload below). Job parameters override the widget defaults, and the app's "Run now" uses the job's parameters.
- For `manage_genie_space.py`: pass `--catalog` and `--schema`, or set `UC_CATALOG` and `UC_SCHEMA`.

Use the same catalog and schema as the app's `uc_catalog` / `uc_schema` bundle variables.

## Run order

1. **`generate_data`** with `catalog=<your-catalog>`, `schema=offer_bandit`. Rebuilds the source tables and migrates the two tables that have the MX-only layout.
2. **`bandit_update`** with the same parameters and `lookback_days=90`. This fills `bandit_recommendations`. The app shows nothing until this has run once.
3. **`manage_genie_space.py --apply`** updates the existing Genie space in place (`--space-id`). It does not create a new one.
4. Deploy the app (see the app README). The app reads the bandit output and writes `decision_log`.

## Bandit job (nightly, also runnable from the app)

- Task: notebook task pointing at `bandit_update.py`, on **serverless** compute.
- Schedule: 02:00 every day, time zone `America/Mexico_City`.
- Default parameters: `catalog=<your-catalog>`, `schema=offer_bandit`, `lookback_days=90`. The app's "Run now" passes no parameters, so these defaults always apply. The parameters did not change with the US extension, so the job needs no update.
- The app reads the job ID from `DATABRICKS_JOB_BANDIT` (bundle variable `bandit_job_id`).

Jobs API 2.2 payload for `databricks jobs create --json @bandit_job.json` (fill in the notebook path, and check the serverless environment version in the UI before creating):

```json
{
  "name": "phone-offer-bandit-nightly",
  "tasks": [
    {
      "task_key": "bandit_update",
      "environment_key": "default",
      "notebook_task": {
        "notebook_path": "/Workspace/Users/<you>/phone-offer-bandit/notebooks/bandit_update",
        "base_parameters": {
          "catalog": "<your-catalog>",
          "schema": "offer_bandit",
          "lookback_days": "90"
        },
        "source": "WORKSPACE"
      }
    }
  ],
  "environments": [
    { "environment_key": "default", "spec": { "client": "2" } }
  ],
  "schedule": {
    "quartz_cron_expression": "0 0 2 * * ?",
    "timezone_id": "America/Mexico_City",
    "pause_status": "UNPAUSED"
  },
  "max_concurrent_runs": 1
}
```

## Unity Catalog grants

`CREATE OR REPLACE` and the migration can drop grants, so after `generate_data` and `bandit_update`, grant the app's service principal (its client ID is shown as `service_principal_client_id` in `databricks apps get <app-name>`) access. Verify with `SHOW GRANTS`:

- `USE CATALOG` on `<your-catalog>`, `USE SCHEMA` on `offer_bandit`
- `SELECT` on `states`, `applications`, `loan_outcomes`, `bandit_recommendations`
- `SELECT` and `MODIFY` on `decision_log`

## Local tests

```bash
cd notebooks
python -m pytest tests -q        # 20 tests: MX and US generator, planted stories, 249 rows per run, pooling within country, SQL vs DuckDB
python -m pytest tests -q -s     # same, and prints the winners per country
python3 manage_genie_space.py    # local Genie definition validation (no workspace call)
```

## GeoJSON for the map

- `application/client/public/mx_states.geojson`: 32 MX states (`state_code`, `state_name`).
- `application/client/public/us_states.geojson`: 51 US features (50 states plus DC), properties `state_code` (USPS) and `state_name` only. Source: Natural Earth 10m admin-1 states and provinces (`ne_10m_admin_1_states_provinces`), filtered to `iso_a2 = US`, simplified with a 0.005 degree tolerance and rounded to 4 decimals. Alaska's Aleutian islands are split at the antimeridian, so each piece stays at its real position and no polygon spans the map. The file is about 460 KB.

## Notes

- All data is synthetic. Nothing here reads real customer data.
- `run_ts` is stored as `timestamp_micros(<exact integer micros>)`. The app reads it with `unix_micros(run_ts)` and writes the same value into `decision_log.source_run_ts`, so the two join exactly.
- The job does not read Lakebase and ignores pauses. The app removes paused offers when it shows a recommendation.
- The Genie instructions require a `country_code` filter in every answer, and money is labelled MXN or USD.
