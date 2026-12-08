# Phone Offer Bandit

A Databricks App (AppKit 0.84, Node/TS + React) for the credit and risk team of a phone-financing lender. For each state of two countries, Mexico (MX, 32 states) and the United States (US, 50 states + DC), a bandit job recommends a traffic split across three phone financing offers:

- A Standard
- B Lower down payment
- C Longer term

A risk manager picks a country with the US / MX switcher in the header (the app opens on US), then reviews the recommendation on a Leaflet map. They can approve, reject or defer it, or pause or resume Offer B or C. Each decision is written to two places:

- the live split, in Lakebase `app.offer_split`
- an append-only audit row, in Delta `decision_log`

Genie is docked at the bottom of the screen; one Genie space serves both countries. Once a conversation exists, the dock shows an "Open in Genie ↗" link to the same conversation in the Genie UI (see [Genie link](#genie-link)). All data is synthetic.

Screenshots (local mock server, synthetic data):

| US, Texas selected                                 | MX, Jalisco selected                              | Genie answer with "Open in Genie ↗"             |
| -------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------ |
| ![US overview, Texas](../screenshots/us-texas.png) | ![Mexico, Jalisco](../screenshots/mx-jalisco.png) | ![Genie answer](../screenshots/genie-answer.png) |

## Countries

The app opens on US when the URL has no (or an invalid) `?country=`; MX is one click away. The selected country is kept in the URL (`?country=MX`), so a refresh or a shared link keeps it, and Back / Forward switch between countries. Switching swaps the GeoJSON, recenters the map, closes the state panel and clears the Genie prefill. Per-country metadata lives in `shared/states.ts` (`COUNTRIES`):

| Country | States                          | Currency, money | "Today" time zone     | GeoJSON                           | Initial view                                      |
| ------- | ------------------------------- | --------------- | --------------------- | --------------------------------- | ------------------------------------------------- |
| `MX`    | 32, ISO 3166-2:MX codes (`JAL`) | MXN, `MX$812`   | `America/Mexico_City` | `client/public/mx_states.geojson` | Mexico                                            |
| `US`    | 51, USPS codes (`TX`, `DC`)     | USD, `US$812`   | `America/New_York`    | `client/public/us_states.geojson` | Contiguous 48; Alaska and Hawaii reachable by pan |

The time zone sets "today" for defer validation and the amber "due" badge, and is used to show timestamps. It replaces the old single `APP_TIMEZONE` setting. The Genie prefill is "Why is Offer {loser} losing in {state name}, {country}?", for example "Why is Offer B losing in Texas, United States?".

## Layout

```
server/server.ts              createApp: analytics, lakebase, genie, jobs(bandit), split, bandit, server
server/integration.ts         custom plugins (routes under /api/split and /api/bandit), startup migration
server/config.ts              UC_CATALOG / UC_SCHEMA, identifier validation
server/split/lakebase.ts      app.offer_split DDL, MX-only -> (country, state) migration, seed, SELECT ... FOR UPDATE, UPDATE
server/split/delta.ts         Delta reads and the decision_log INSERT (Statement Execution API, named params)
server/split/service.ts       decision flow: validate country + state -> latest run -> Lakebase txn -> Delta audit (207 on failure)
server/split/router.ts        Express routes, X-Forwarded-Email identity
shared/genie.ts               DATABRICKS_HOST normalization and the Genie conversation URL builder
shared/offers.ts              pure split logic + validation (pause, resume, rescale, rounding, 409 checks)
shared/states.ts              MX (32) and US (51) state lists, per-country metadata, money formatting
shared/geo.ts                 GeoJSON helpers
client/src/                   App (country switcher), StateMap (Leaflet), StatePanel, GeniePanel, RunBanditButton
client/public/{mx,us}_states.geojson   written by the notebooks workstream (properties.state_code / state_name)
tests/fixtures/               tiny MX and US GeoJSON fixtures for unit tests and the mock
tests/mock-server.ts          local mock API (incl. app-config and Genie SSE) + built client, for UI smoke tests (not deployed)
```

## API

`:country` is `MX` or `US` (case-insensitive). AppKit mounts each plugin at `/api/<plugin name>`, so the country is the first segment after `/api/split` and `/api/bandit`.

| Method | Route                                  | Source                                                                                  |
| ------ | -------------------------------------- | --------------------------------------------------------------------------------------- |
| GET    | `/api/split/:country`                  | Lakebase: the country's splits, pauses and review status, plus `today` in its time zone |
| GET    | `/api/split/:country/:state`           | Lakebase: one row                                                                       |
| POST   | `/api/split/:country/:state/decision`  | Lakebase + Delta: `approved`, `rejected`, `deferred`, `paused`, `resumed`               |
| GET    | `/api/split/:country/:state/decisions` | Delta: last 5 `decision_log` rows                                                       |
| GET    | `/api/bandit/:country/winners`         | Delta: winning offer and p_best per state, latest run                                   |
| GET    | `/api/bandit/:country/states/:state`   | Delta: offer metrics and raw recommendation, latest run                                 |
| POST   | `/api/jobs/bandit/run?stream=true`     | jobs plugin (SSE status)                                                                |
| GET    | `/api/app-config`                      | Env: `{ workspaceHost, genieSpaceId }` for the "Open in Genie" link                     |
| \*     | `/api/genie/default/...`               | genie plugin                                                                            |

The country is checked against the `MX` / `US` allowlist and the state against that country's list (`404 UNKNOWN_COUNTRY` / `404 UNKNOWN_STATE`; `/api/split/US/JAL` is a 404). Every Delta query and Lakebase statement filters by `country_code`. The "latest run" is global: one `run_ts` covers both countries, so `max(run_ts)` is taken over the whole `bandit_recommendations` table and the 409 stale check compares against it.

Decision responses:

- `200`: both writes succeeded.
- `207`: the Lakebase write committed but the Delta insert failed (`{ lakebase: "ok", delta: "failed" }`).
- `409`: stale recommendation, newer bandit run, or a pause conflict.
- `400`: validation error.
- `422`: the resulting split would violate the table constraints.

The server recomputes every split itself and never trusts split values sent by the browser.

All Delta access goes through server routes using `AppKit.analytics.query()`. That runs the SQL Statement Execution API on the app's warehouse, as the app service principal, with named parameters. Catalog and schema come from env vars, are validated, and are backtick-quoted. AppKit file-based queries can only template identifiers through client-supplied parameters, so they aren't used here.

## Genie link

The dock's "Open in Genie ↗" link (new tab, `rel="noopener noreferrer"`) points to:

```
https://<workspace-host>/genie/rooms/<space_id>/chats/<conversation_id>
```

- `conversation_id` comes from AppKit's `useGenieChat`, which returns `conversationId`. The genie plugin's SSE `message_start` event sets it on the first question, and a reload restores it from `?conversationId=`. "New conversation" calls `reset()`, which clears it, so the link disappears.
- The link is hidden until a conversation exists, and also when the host or space id is missing.
- The host and space id come from `GET /api/app-config` (the `appConfig` plugin). It reads `DATABRICKS_HOST`, which Databricks Apps inject without a scheme, normalizes it to `https://<host>` with no trailing slash, and reads `DATABRICKS_GENIE_SPACE_ID`. It's a route rather than AppKit `clientConfig()`, because `clientConfig()` redacts any value that matches a non-`PUBLIC_APPKIT_` env var.
- The conversation is created by the genie plugin on behalf of the signed-in user (`user_api_scopes: genie`), so the user can open it in the workspace.
- Answers render through AppKit's `GenieChatMessageList`: the text, a collapsible SQL section and a chart or table of the query result. The `genie` scope is enough for the query results; no `sql` scope is needed.
- The dock never shows an endless spinner. An SSE `error` event or a failed connection shows a red message (with the Genie link) and opens the thread. After 60 s of streaming (`GENIE_SLOW_MS`), an amber note says "Genie is taking longer than expected - open in Genie ↗". Typical answers take 20-35 s; AppKit's server timeout is 120 s.

## Environment variables

The runtime command and env are set in `databricks.yml` under the app's `config`. A bundle deploy passes them to the app deployment, where they override `app.yaml`. That is how `UC_CATALOG` comes from a bundle variable instead of a literal in a committed file. `app.yaml` keeps the same command and env (without `UC_CATALOG`) for AppKit tooling and non-bundle deploys; keep the two lists in sync. Without `UC_CATALOG` the server falls back to `main`.

| Variable                    | Source                      | Purpose                                                                                               |
| --------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------- |
| `DATABRICKS_WAREHOUSE_ID`   | `sql-warehouse`             | Delta reads and the `decision_log` INSERT                                                             |
| `LAKEBASE_ENDPOINT`         | `postgres`                  | Lakebase plugin. The platform also injects `PGHOST`, `PGDATABASE`, `PGUSER`, `PGPORT` and `PGSSLMODE` |
| `DATABRICKS_GENIE_SPACE_ID` | `genie-space`               | Genie `default` alias, and the space in the "Open in Genie" link                                      |
| `DATABRICKS_HOST`           | injected by Databricks Apps | Workspace host for the "Open in Genie" link (normalized to `https://<host>`)                          |
| `DATABRICKS_JOB_BANDIT`     | `job-bandit`                | jobs plugin, key `bandit`                                                                             |
| `DATABRICKS_JOB_ID`         | `job-bandit`                | Required by AppKit 0.84's jobs manifest validator even for named jobs. Bind it to the same job        |
| `UC_CATALOG`                | `${var.uc_catalog}`         | Delta catalog                                                                                         |
| `UC_SCHEMA`                 | `${var.uc_schema}`          | Delta schema (default `offer_bandit`)                                                                 |

App resources in `databricks.yml`:

| Resource        | Permission               |
| --------------- | ------------------------ |
| `sql-warehouse` | `CAN_USE`                |
| `postgres`      | `CAN_CONNECT_AND_CREATE` |
| `genie-space`   | `CAN_RUN`                |
| `job-bandit`    | `CAN_MANAGE_RUN`         |

Bundle variables (see [Deploy](#deploy) for where to set them):

| Variable            | Default              | Example                                                                     |
| ------------------- | -------------------- | --------------------------------------------------------------------------- |
| `app_name`          | `phone-offer-bandit` | `phone-offer-bandit`                                                        |
| `sql_warehouse_id`  | none                 | `<warehouse-id>`                                                            |
| `lakebase_branch`   | none                 | `projects/<lakebase-project>/branches/production`                           |
| `lakebase_database` | none                 | `projects/<lakebase-project>/branches/production/databases/<database-name>` |
| `genie_space_id`    | none                 | `<genie-space-id>`                                                          |
| `bandit_job_id`     | none                 | `<bandit-job-id>`                                                           |
| `uc_catalog`        | none                 | `<your-catalog>`                                                            |
| `uc_schema`         | `offer_bandit`       | `offer_bandit`                                                              |

`databricks.yml` lists `client/src/lib/**` under `sync.include`, because the repository root `.gitignore` ignores Python `lib/` folders and the bundle would otherwise skip that TypeScript source.

UC grants for the app service principal:

- `USE CATALOG` and `USE SCHEMA`
- `SELECT` on all tables
- `MODIFY` on `decision_log`

## Data contract

The app reads these Delta tables, which the notebooks create:

- `bandit_recommendations`: has `country_code` after `run_ts`. One `run_ts` covers both countries (249 rows per run).
- `decision_log`: has `country_code STRING` right after `decided_by`. The app's INSERT names the column explicitly.

`states` (key `(country_code, state_code)`, with `currency`) and `applications` also carry `country_code`; the app doesn't read them.

### Lakebase `app.offer_split` and the startup migration

The key is `(country_code, state_code)`. On startup the app runs an idempotent migration (`ensureSchema` in `server/split/lakebase.ts`):

1. `CREATE SCHEMA IF NOT EXISTS app` and `CREATE TABLE IF NOT EXISTS app.offer_split (...)`. Fresh installs get the new shape directly: `country_code VARCHAR(2) NOT NULL DEFAULT 'MX'`, `PRIMARY KEY (country_code, state_code)` and the spec 6.4 CHECK constraints.
2. If `pg_attribute` has no `country_code` column: `ALTER TABLE app.offer_split ADD COLUMN IF NOT EXISTS country_code VARCHAR(2) NOT NULL DEFAULT 'MX'`. On the old MX-only table this backfills every existing row as `MX`. The catalog check comes first because Postgres requires table ownership for any ALTER TABLE, even a no-op one, so a non-owner (local `pnpm dev` as a user) can still start against an already-migrated table.
3. Read the primary key columns from `pg_constraint`. If they aren't `(country_code, state_code)`, then in one transaction: `LOCK TABLE ... IN ACCESS EXCLUSIVE MODE`, re-check, drop the old key (`offer_split_pkey` on `state_code`) and `ADD CONSTRAINT offer_split_pkey PRIMARY KEY (country_code, state_code)`. CHECK constraints are never touched.
4. Seed 32 MX + 51 US rows at 34/33/33 with `ON CONFLICT (country_code, state_code) DO NOTHING`, so existing rows and decisions are kept.

A second run only does steps 1, 2, the primary-key read and the no-op seed. The app logs `app.offer_split ready: key (country_code, state_code), MX + US seeded` when it finishes; a failed migration is retried on the next request (`503 LAKEBASE_UNAVAILABLE` until then).

The app does not create `decision_log`. If the notebooks don't create it, this is the expected shape:

```sql
CREATE TABLE IF NOT EXISTS <your-catalog>.offer_bandit.decision_log (
  decision_id STRING, decided_at TIMESTAMP, decided_by STRING, country_code STRING, state_code STRING, action STRING, offer STRING,
  rec_pct_a INT, rec_pct_b INT, rec_pct_c INT, pct_a INT, pct_b INT, pct_c INT,
  prev_pct_a INT, prev_pct_b INT, prev_pct_c INT,
  paused_offers STRING, revisit_on DATE, source_run_ts TIMESTAMP, reason STRING
);
```

`source_run_ts` is written with microsecond precision, so it joins exactly to `bandit_recommendations.run_ts`.

The "Run now" button starts the job with no parameters, so the job's own defaults for `catalog`, `schema` and `lookback_days` apply. Browsers cannot override them.

## Run locally

Requirements: Node 22+, pnpm 11, and a Databricks CLI profile for the workspace.

```bash
pnpm install
cp .env.example .env        # replace the <placeholders>
pnpm dev                    # http://localhost:8000
```

Deploy the app once before developing locally against Lakebase. That way the service principal creates and owns the `app` schema; see the Lakebase plugin docs.

Checks that run without a workspace:

```bash
pnpm typecheck && pnpm lint && pnpm test && pnpm build
```

`pnpm test` covers the split logic, validation, country and state validation, money formatting per country, the decision service (fake Lakebase pool and statement runner, including the cross-country stale check), the Lakebase migration and its idempotency against a fake pool that models the catalog, map styling, and an HTTP test that boots the real AppKit server with the analytics and jobs plugins and a faked Statement Execution API.

UI smoke test without a workspace: build, then start the mock (it serves `client/dist` and fakes both countries' API with the shared split logic):

```bash
pnpm build
pnpm exec tsx tests/mock-server.ts                      # http://localhost:8123
MOCK_US_FIXTURE=1 pnpm exec tsx tests/mock-server.ts     # force the tiny US fixture
```

In the mock, a Genie question containing `[error]` gets an SSE error event and one containing `[slow]` answers after 75 s (the slow note appears at 60 s). Other questions get a text answer, a SQL attachment and a result table.

## Deploy

`databricks.yml` has no workspace host and no workspace-specific values. The workspace comes from your CLI profile (`-p <profile>`), and the values come from a local, gitignored variable override file that the CLI loads automatically for the target:

```
application/.databricks/bundle/default/variable-overrides.json
```

`.databricks/` is gitignored, so the file is never committed or synced. Create it once per checkout:

```json
{
  "app_name": "phone-offer-bandit",
  "sql_warehouse_id": "<warehouse-id>",
  "lakebase_branch": "projects/<lakebase-project>/branches/production",
  "lakebase_database": "projects/<lakebase-project>/branches/production/databases/<database-name>",
  "genie_space_id": "<genie-space-id>",
  "bandit_job_id": "<bandit-job-id>",
  "uc_catalog": "<your-catalog>"
}
```

`default` in the path is the target name. Values from `--var="name=value"` and `BUNDLE_VAR_<name>` environment variables also work and take precedence over the file. Check the resolved values with `databricks bundle validate -p <profile>`, then deploy:

```bash
databricks bundle validate -p <profile>
databricks bundle deploy -p <profile>
databricks bundle run app -p <profile>
```

If the app already exists in the workspace but this bundle didn't create it (for example, it was deployed under another bundle name), bind it before the first deploy so the bundle updates it instead of trying to create it:

```bash
databricks bundle deployment bind app <app-name> -p <profile>
```

`databricks bundle plan -p <profile>` should then show an update, not a create, for `apps.app`.

After a deploy, check the app logs for `app.offer_split ready: key (country_code, state_code), MX + US seeded`, and that `GET /api/split/US` returns 51 rows.
