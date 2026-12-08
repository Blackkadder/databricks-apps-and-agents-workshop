import { analytics, createApp, genie, jobs, lakebase, server } from '@databricks/appkit';
import { z } from 'zod';
import { appConfig, bandit, bindAppKit, split } from './integration.js';

createApp({
  plugins: [
    // Warehouse binding (DATABRICKS_WAREHOUSE_ID) for Delta reads and the decision_log INSERT.
    analytics({}),
    // Postgres pool for app.offer_split (LAKEBASE_ENDPOINT + platform-injected PG* vars).
    lakebase(),
    // Docked chat; the `default` alias reads DATABRICKS_GENIE_SPACE_ID.
    genie(),
    // POST /api/jobs/bandit/run?stream=true; job id from DATABRICKS_JOB_BANDIT.
    // The job's own parameter defaults (catalog, schema, lookback_days) apply; browsers can't override them.
    jobs({ jobs: { bandit: { taskType: 'notebook', params: z.object({}).strict() } } }),
    split(),
    bandit(),
    // GET /api/app-config (workspace host + Genie space id for the "Open in Genie" link).
    appConfig(),
    server(),
  ],
})
  .then((app) => {
    bindAppKit({ lakebase: app.lakebase, analytics: app.analytics });
  })
  .catch(console.error);
