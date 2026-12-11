# Phone Offer Bandit - CSV data

CSV snapshots of the demo's Delta tables. All of the data is synthetic.
The full dataset is too large to commit (350,000 applications), so the two
large tables are sampled. To rebuild the full data, run
[`notebooks/generate_data.py`](../notebooks/generate_data.py). It is
deterministic (seed 42).

| File | Rows | Contents |
|---|---|---|
| `states.csv` | 83 | Full table: 32 MX states and 51 US states (50 + DC), with centroid and currency |
| `bandit_recommendations_latest.csv` | 249 | Full output of the latest bandit run (run_ts 2026-12-11T08:00:27Z): 3 offers × 83 states |
| `applications_sample.csv` | 500 | Sample of the 350,000 applications: 250 per country, picked deterministically by `xxhash64(app_id)` |
| `loan_outcomes_sample.csv` | 270 | Loan outcomes for the accepted applications in the sample (only accepted applications have outcomes) |

To recreate the tables in a workspace, either by regenerating the full data or by loading these CSVs, see [`AGENTS.md`](AGENTS.md).

## Notes
- **The sample won't reproduce the bandit results.** It's for looking at the schema and a few example rows. With about 3 applications per state × offer, its rates are too noisy. Use the full generated tables for analysis.
- **Money is in local currency:** `finance_amount_lc` and `vgm_lc` are MXN for MX rows and USD for US rows (see `states.currency`). Don't sum across countries.
- **`decision_log` isn't exported.** It holds the approvers' email addresses.
- Column definitions are in [`notebooks/README.md`](../notebooks/README.md#data-model-mx-and-us).
- Exported with the SQL Statement Execution API from `<catalog>.offer_bandit`.
