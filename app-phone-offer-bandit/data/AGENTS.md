# Agent instructions: recreate the Phone Offer Bandit tables

These instructions are for an AI coding agent (or a person) recreating the
demo's Unity Catalog tables in a Databricks workspace. All of the data is synthetic.

## What you are recreating

Five Delta tables in one schema, `<catalog>.<schema>` (the schema defaults to `offer_bandit`):

| Table | Written by | Rows (full data) |
|---|---|---|
| `states` | `generate_data` | 83 (32 MX + 51 US) |
| `applications` | `generate_data` | 350,000 (MX 200,000, US 150,000) |
| `loan_outcomes` | `generate_data` | 180,260 (one per accepted application) |
| `bandit_recommendations` | `bandit_update` (appends 249 rows per run) | 249 per run |
| `decision_log` | the app (append-only audit) | starts empty |

- **Source of truth for schemas:** the DDL in [`../notebooks/generate_data.py`](../notebooks/generate_data.py). It has the column types and the table and column COMMENTs, which Genie relies on. The app depends on these exact column names and types, so don't invent or reorder columns.
- **Not part of this task:** the app's Lakebase table `app.offer_split`. The app creates and seeds it on startup (83 rows at 34/33/33).

## Choose a path

| | Path A: regenerate (recommended) | Path B: load the CSVs in this folder |
|---|---|---|
| Data | Full 350k-application dataset | 500-application sample + full `states` + one bandit run |
| Bandit results | Real, with the planted story (see Validate) | Copied from one past run; the sample alone can't reproduce them |
| Use for | Demos, Genie, the nightly job | Inspecting the schema or a quick app smoke test |

If the user hasn't said which, use **Path A**.

## Before you start (both paths)

1. Ask the user for the **CLI profile**, the **catalog** and the **SQL warehouse ID**. Never guess workspace values.
   - Confirm the profile works with `databricks current-user me -p <profile>`.
   - Find a warehouse with `databricks warehouses list -p <profile>`.
2. Check whether `<catalog>.<schema>` already exists.
   - If it has these tables, **stop and confirm with the user before overwriting**.
   - `generate_data` replaces `states`, `applications` and `loan_outcomes`. It never drops `decision_log`, which may hold real demo decisions.
3. Create the schema if needed: `CREATE SCHEMA IF NOT EXISTS <catalog>.<schema>`.
4. Run SQL through the warehouse with the Statement Execution API (`databricks api post /api/2.0/sql/statements -p <profile> --json '{"warehouse_id":"<warehouse-id>","statement":"...","wait_timeout":"50s"}'`), or in the SQL editor.

## Path A: regenerate with the notebooks

1. **Upload the notebooks** (run from `app-phone-offer-bandit/`):
   ```bash
   databricks workspace import-dir notebooks /Workspace/Users/<you>/phone-offer-bandit/notebooks --overwrite -p <profile>
   ```
2. **Run `generate_data` once on serverless.** Save as `/tmp/generate.json` and run `databricks jobs submit --json @/tmp/generate.json -p <profile>`:
   ```json
   {
     "run_name": "phone-offer-bandit-generate-data",
     "tasks": [{
       "task_key": "generate_data",
       "environment_key": "default",
       "notebook_task": {
         "notebook_path": "/Workspace/Users/<you>/phone-offer-bandit/notebooks/generate_data",
         "base_parameters": {"catalog": "<catalog>", "schema": "<schema>"},
         "source": "WORKSPACE"
       }
     }],
     "environments": [{"environment_key": "default", "spec": {"client": "2"}}]
   }
   ```
   - The command waits for the run. Check the run result is `SUCCESS` before continuing.
   - The run creates or migrates all five tables, so you don't need separate DDL.
3. **Run `bandit_update` once.** Use the same payload with `task_key`/`run_name` changed, `notebook_path` ending in `bandit_update`, and `base_parameters` `{"catalog": "<catalog>", "schema": "<schema>", "lookback_days": "90"}`.
4. **Optional: create the nightly job** from the JSON in [`../notebooks/README.md`](../notebooks/README.md#bandit-job-nightly-also-runnable-from-the-app).
5. Go to **Validate**, then **Grants**.

## Path B: load the CSVs

1. **Create a volume and upload the CSVs** (run from `app-phone-offer-bandit/`):
   ```sql
   CREATE VOLUME IF NOT EXISTS <catalog>.<schema>.seed_csv;
   ```
   ```bash
   for f in data/*.csv; do databricks fs cp "$f" dbfs:/Volumes/<catalog>/<schema>/seed_csv/ --overwrite -p <profile>; done
   ```
2. **Create the five tables.** Copy the `CREATE OR REPLACE TABLE` statements for `states`, `applications`, `loan_outcomes` and `bandit_recommendations`, and the `CREATE TABLE` for `decision_log`, from `notebooks/generate_data.py`. Replace `{tbl('x')}` with `<catalog>.<schema>.x` and run them. Keep every COMMENT.
3. **Load the data.** CSV values arrive as strings, so cast them. An empty field becomes NULL, which `finance_amount_lc` needs for declined applications.
   ```sql
   INSERT INTO <catalog>.<schema>.states
   SELECT country_code, state_code, state_name, CAST(lat AS DOUBLE), CAST(lon AS DOUBLE), currency
   FROM read_files('/Volumes/<catalog>/<schema>/seed_csv/states.csv', format => 'csv', header => true, inferSchema => false);

   INSERT INTO <catalog>.<schema>.applications
   SELECT app_id, CAST(app_date AS DATE), country_code, state_code, channel, offer,
          CAST(accepted AS BOOLEAN), CAST(finance_amount_lc AS DECIMAL(12,2))
   FROM read_files('/Volumes/<catalog>/<schema>/seed_csv/applications_sample.csv', format => 'csv', header => true, inferSchema => false);

   INSERT INTO <catalog>.<schema>.loan_outcomes
   SELECT app_id, CAST(fpd15 AS BOOLEAN), CAST(vgm_lc AS DECIMAL(12,2))
   FROM read_files('/Volumes/<catalog>/<schema>/seed_csv/loan_outcomes_sample.csv', format => 'csv', header => true, inferSchema => false);

   INSERT INTO <catalog>.<schema>.bandit_recommendations
   SELECT CAST(run_ts AS TIMESTAMP), country_code, state_code, offer, CAST(n_apps AS BIGINT),
          CAST(take_rate AS DOUBLE), CAST(fpd15_rate AS DOUBLE), CAST(vgm_per_app AS DOUBLE),
          CAST(p_best AS DOUBLE), CAST(recommended_pct AS INT), CAST(is_winner AS BOOLEAN)
   FROM read_files('/Volumes/<catalog>/<schema>/seed_csv/bandit_recommendations_latest.csv', format => 'csv', header => true, inferSchema => false);
   ```
   - `decision_log` stays empty.
4. **Don't run `bandit_update` (or the nightly job) on the CSV sample.** It would append a new run computed from about 3 applications per state and offer. That run becomes the "latest" one the app shows, and its results are noise. If a nightly job already points at this schema, pause it, or tell the user.
5. Go to **Validate**, then **Grants**.

## Validate

Run these and compare with the expected values. Report any mismatch to the user; don't patch the data by hand.

```sql
-- Row counts
SELECT 'states' t, count(*) n FROM <catalog>.<schema>.states
UNION ALL SELECT 'applications', count(*) FROM <catalog>.<schema>.applications
UNION ALL SELECT 'loan_outcomes', count(*) FROM <catalog>.<schema>.loan_outcomes
UNION ALL SELECT 'bandit_rows_latest', count(*) FROM <catalog>.<schema>.bandit_recommendations
  WHERE run_ts = (SELECT max(run_ts) FROM <catalog>.<schema>.bandit_recommendations)
UNION ALL SELECT 'decision_log', count(*) FROM <catalog>.<schema>.decision_log;
```
- Path A: 83 / 350,000 / 180,260 / 249 / 0
- Path B: 83 / 500 / 270 / 249 / 0

```sql
-- Every state's recommended split sums to 100 with exactly one winner (expect 0 rows)
SELECT country_code, state_code, sum(recommended_pct) s, sum(CAST(is_winner AS INT)) w
FROM <catalog>.<schema>.bandit_recommendations
WHERE run_ts = (SELECT max(run_ts) FROM <catalog>.<schema>.bandit_recommendations)
GROUP BY 1, 2 HAVING s <> 100 OR w <> 1;

-- Planted story (latest run)
SELECT country_code, state_code, offer AS winner
FROM <catalog>.<schema>.bandit_recommendations
WHERE is_winner AND run_ts = (SELECT max(run_ts) FROM <catalog>.<schema>.bandit_recommendations)
  AND ((country_code = 'MX' AND state_code IN ('JAL','NLE','OAX','CHP','GRO','TAB'))
    OR (country_code = 'US' AND state_code IN ('TX','FL','OH','IN','MI','WI')))
ORDER BY 1, 2;
```
- **Expected winners:**
  - C: MX JAL and NLE; US TX and FL
  - B: MX OAX, CHP, GRO and TAB; US OH, IN, MI and WI
- **Winner counts for the full data (Path A, seed 42):** MX A 9, B 5, C 18; US A 23, B 4, C 24.

## Grants

The app's service principal needs access to the tables. Find its client ID as `service_principal_client_id` in `databricks apps get <app-name> -p <profile>`.

```sql
GRANT USE CATALOG ON CATALOG <catalog> TO `<sp-client-id>`;
GRANT USE SCHEMA ON SCHEMA <catalog>.<schema> TO `<sp-client-id>`;
GRANT SELECT ON TABLE <catalog>.<schema>.states TO `<sp-client-id>`;
GRANT SELECT ON TABLE <catalog>.<schema>.applications TO `<sp-client-id>`;
GRANT SELECT ON TABLE <catalog>.<schema>.loan_outcomes TO `<sp-client-id>`;
GRANT SELECT ON TABLE <catalog>.<schema>.bandit_recommendations TO `<sp-client-id>`;
GRANT SELECT, MODIFY ON TABLE <catalog>.<schema>.decision_log TO `<sp-client-id>`;
```
- `CREATE OR REPLACE TABLE` can drop table grants. Re-run these after every `generate_data` run, then check with `SHOW GRANTS ON TABLE ...`.
- The Genie space (`../notebooks/manage_genie_space.py`) and the app's bundle variables (`../application/README.md`) are set up separately.

## Rules

- **This repo is public.** Never commit workspace hosts, warehouse, job or Genie IDs, catalog names, service principal IDs, emails or tokens. Keep them in the user's local, gitignored config (e.g. `application/.databricks/bundle/<target>/variable-overrides.json`).
- **Never print access tokens.**
- **Never drop or truncate `decision_log`** without explicit user approval. It's the audit record of real demo decisions.
- **Change data only through the notebooks or the steps above.** Don't edit rows by hand to make validation pass.
- **Regenerating CSVs:** if the tables change and the CSVs in this folder need updating, keep the same files and sampling rules. Those are 250 applications per country, ordered by `xxhash64(app_id)`; their loan outcomes; full `states`; and only the latest bandit run. Then update the counts in [`README.md`](README.md).
