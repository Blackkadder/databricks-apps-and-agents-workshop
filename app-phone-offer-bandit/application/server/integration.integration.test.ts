import { analytics, jobs } from '@databricks/appkit';
import { createTestApp } from '@databricks/appkit/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { appConfig, bandit, bindAppKit, split } from './integration.js';
import { LIST_SQL, LOCK_SQL, SEED_SQL, UPDATE_WITH_SPLIT_SQL, type PgPool } from './split/lakebase.js';

/**
 * Boots the real AppKit server (Express, plugin route mounting, analytics plugin, jobs plugin) with no
 * workspace: the Statement Execution API is faked, and Lakebase is an in-memory pool.
 */

const RUN_US = '1796695200000000'; // 2026-12-08T02:00:00Z

interface Statement {
  statement: string;
  warehouse_id: string;
  parameters?: { name: string; value?: string; type?: string }[];
}
const statements: Statement[] = [];

function succeeded(columns: string[], rows: (string | null)[][]) {
  return {
    statement_id: `st-${statements.length}`,
    status: { state: 'SUCCEEDED' },
    manifest: { format: 'JSON_ARRAY', schema: { columns: columns.map((name) => ({ name, type_name: 'STRING' })) } },
    result: { data_array: rows },
  };
}

const WINNERS: Record<string, (string | null)[][]> = {
  MX: [['JAL', 'C', '0.81', RUN_US]],
  US: [
    ['TX', 'B', '0.66', RUN_US],
    ['CA', 'A', '0.52', RUN_US],
  ],
};

const paramValue = (body: Statement, name: string) => body.parameters?.find((p) => p.name === name)?.value;

function executeStatement(body: Statement) {
  statements.push(body);
  if (body.statement.startsWith('INSERT')) return succeeded(['num_affected_rows'], [['1']]);
  if (body.statement.includes('WHERE is_winner')) {
    const rows = WINNERS[paramValue(body, 'countryCode') ?? ''] ?? [];
    return succeeded(['state_code', 'winning_offer', 'p_best', 'run_ts_us'], rows);
  }
  const cols = [
    'offer',
    'n_apps',
    'take_rate',
    'fpd15_rate',
    'vgm_per_app',
    'p_best',
    'recommended_pct',
    'is_winner',
    'run_ts_us',
  ];
  return succeeded(cols, [
    ['A', '2100', '0.50', '0.09', '812', '0.15', '22', 'false', RUN_US],
    ['B', '2050', '0.57', '0.15', '640', '0.04', '12', 'false', RUN_US],
    ['C', '2080', '0.54', '0.10', '905', '0.81', '66', 'true', RUN_US],
  ]);
}

const seed = {
  pct_a: 34,
  pct_b: 33,
  pct_c: 33,
  paused_b: false,
  paused_c: false,
  split_set_by: 'seed',
  split_set_at: new Date('2026-12-01T00:00:00Z'),
  last_action: 'none',
  last_action_by: null,
  last_action_at: null,
  revisit_on: null,
};
const rows = new Map<string, Record<string, unknown>>();
const query = (text: string, values?: unknown[]) => {
  const v = values ?? [];
  if (text === SEED_SQL) {
    const [countries, states] = v as [string[], string[]];
    countries.forEach((country_code, i) => {
      const key = `${country_code}:${states[i]}`;
      if (!rows.has(key)) rows.set(key, { ...seed, country_code, state_code: states[i] });
    });
  }
  if (text === LIST_SQL) {
    return Promise.resolve({ rows: [...rows.values()].filter((r) => r.country_code === v[0]) });
  }
  if (text === LOCK_SQL) return Promise.resolve({ rows: [{ ...rows.get(`${String(v[0])}:${String(v[1])}`) }] });
  if (text === UPDATE_WITH_SPLIT_SQL) {
    const key = `${String(v[0])}:${String(v[1])}`;
    const row = { ...rows.get(key), pct_a: v[2], pct_b: v[3], pct_c: v[4], last_action: v[9], last_action_by: v[7] };
    rows.set(key, row);
    return Promise.resolve({ rows: [{ ...row }] });
  }
  return Promise.resolve({ rows: [] });
};
const pool: PgPool = { query, connect: () => Promise.resolve({ query, release: () => undefined }) };

let app: Awaited<ReturnType<typeof boot>>;
function boot() {
  return createTestApp({
    plugins: [
      analytics({}),
      jobs({ jobs: { bandit: { taskType: 'notebook', params: z.object({}).strict() } } }),
      split(),
      bandit(),
      appConfig(),
    ],
    // AppKit 0.84 validates the jobs manifest's DATABRICKS_JOB_ID even when jobs are named, so app.yaml binds
    // both env vars to the same job resource. Only the explicit `bandit` key is registered.
    env: {
      DATABRICKS_WAREHOUSE_ID: 'wh-test',
      DATABRICKS_JOB_BANDIT: '4242',
      DATABRICKS_JOB_ID: '4242',
      DATABRICKS_GENIE_SPACE_ID: 'space-1',
    },
    responses: { 'statementExecution.executeStatement': (body: Statement) => executeStatement(body) },
  });
}

beforeAll(async () => {
  app = await boot();
  bindAppKit({ lakebase: { pool }, analytics: app.plugins.analytics });
});
afterAll(async () => {
  await app?.close();
});

const lastInsert = () => [...statements].reverse().find((st) => st.statement.startsWith('INSERT'));
const insertParams = (st?: Statement) => Object.fromEntries((st?.parameters ?? []).map((p) => [p.name, p]));

describe('HTTP API', () => {
  it('mounts GET /api/split/:country (Lakebase) after seeding 32 MX + 51 US rows', async () => {
    const res = await app.get('/api/split/MX');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { country_code: string; states: { state_code: string }[]; today: string };
    expect(body.country_code).toBe('MX');
    expect(body.states).toHaveLength(32);
    expect(body.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(rows.size).toBe(83);

    const us = (await (await app.get('/api/split/us')).json()) as { country_code: string; states: unknown[] };
    expect(us).toMatchObject({ country_code: 'US' });
    expect(us.states).toHaveLength(51);
  });

  it('mounts GET /api/bandit/:country/winners (Delta via the analytics plugin on the app warehouse)', async () => {
    const res = await app.get('/api/bandit/MX/winners');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      country_code: 'MX',
      runTs: '2026-12-08T02:00:00.000Z',
      winners: [{ state_code: 'JAL', winning_offer: 'C', p_best: 0.81 }],
    });
    const last = statements[statements.length - 1];
    expect(last?.warehouse_id).toBe('wh-test');
    expect(last?.statement).toContain('`main`.`offer_bandit`.`bandit_recommendations`');
    expect(paramValue(last, 'countryCode')).toBe('MX');

    const us = (await (await app.get('/api/bandit/US/winners')).json()) as { winners: { state_code: string }[] };
    expect(us.winners.map((w) => w.state_code)).toEqual(['TX', 'CA']);
    expect(paramValue(statements[statements.length - 1], 'countryCode')).toBe('US');
  });

  it('approves through POST /api/split/:country/:state/decision and binds every decision_log value as a named parameter', async () => {
    const res = await app.post('/api/split/mx/jal/decision', {
      body: { action: 'approved', source_run_ts: '2026-12-08T02:00:00Z', rec: { a: 22, b: 12, c: 66 } },
      headers: { 'x-forwarded-email': 'risk.manager@example.com' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { delta: string; state: { pct_a: number; pct_c: number } };
    expect(body).toMatchObject({ delta: 'ok', state: { country_code: 'MX', pct_a: 22, pct_c: 66 } });

    const insert = lastInsert();
    expect(insert).toBeDefined();
    const params = insertParams(insert);
    expect(params.decided_by).toMatchObject({ value: 'risk.manager@example.com', type: 'STRING' });
    expect(params.country_code).toMatchObject({ value: 'MX', type: 'STRING' });
    expect(params.decided_at?.type).toBe('TIMESTAMP');
    expect(params.pct_a).toMatchObject({ value: '22', type: 'INT' });
    expect(params.source_run_us?.value).toBe(RUN_US);
    expect(insert?.statement).not.toContain('risk.manager');
  });

  it('approves a US state and writes country_code US to decision_log', async () => {
    const res = await app.post('/api/split/US/TX/decision', {
      body: { action: 'approved', source_run_ts: '2026-12-08T02:00:00Z', rec: { a: 22, b: 12, c: 66 } },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ state: { country_code: 'US', state_code: 'TX', pct_a: 22 } });
    expect(insertParams(lastInsert())).toMatchObject({
      country_code: { value: 'US' },
      state_code: { value: 'TX' },
    });
    expect(rows.get('MX:TX')).toBeUndefined();
  });

  it('returns 404 for an unknown country or a state of the other country', async () => {
    const approve = { action: 'approved', source_run_ts: '2026-12-08T02:00:00Z', rec: { a: 22, b: 12, c: 66 } };
    for (const url of ['/api/split/CA', '/api/bandit/CA/winners', '/api/bandit/US/states/JAL']) {
      expect((await app.get(url)).status).toBe(404);
    }
    const unknownCountry = await app.post('/api/split/CA/JAL/decision', { body: approve });
    expect(unknownCountry.status).toBe(404);
    expect(await unknownCountry.json()).toMatchObject({ code: 'UNKNOWN_COUNTRY' });
    const wrongCountry = await app.post('/api/split/US/JAL/decision', { body: approve });
    expect(await wrongCountry.json()).toMatchObject({ code: 'UNKNOWN_STATE' });
  });

  it('returns 409 for a stale recommendation and 400 for pausing Offer A', async () => {
    const stale = await app.post('/api/split/US/TX/decision', {
      body: { action: 'rejected', source_run_ts: '2026-12-07T02:00:00Z', rec: { a: 22, b: 12, c: 66 }, reason: 'x' },
    });
    expect(stale.status).toBe(409);
    const offerA = await app.post('/api/split/MX/JAL/decision', {
      body: { action: 'paused', offer: 'A', reason: 'x' },
    });
    expect(offerA.status).toBe(400);
  });

  it('serves GET /api/app-config with the normalized workspace host and the Genie space id', async () => {
    // Databricks Apps inject DATABRICKS_HOST without a scheme.
    const previous = process.env.DATABRICKS_HOST;
    process.env.DATABRICKS_HOST = 'example.cloud.databricks.com';
    try {
      const res = await app.get('/api/app-config');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        workspaceHost: 'https://example.cloud.databricks.com',
        genieSpaceId: 'space-1',
      });
    } finally {
      if (previous === undefined) delete process.env.DATABRICKS_HOST;
      else process.env.DATABRICKS_HOST = previous;
    }
  });

  it('registers the bandit job and rejects browser-supplied job parameters', async () => {
    const res = await app.post('/api/jobs/bandit/run', { body: { params: { catalog: 'other' } } });
    expect(res.status).toBe(400);
    // DATABRICKS_JOB_ID does not add a second `default` job.
    expect((await app.get('/api/jobs/default/status')).status).toBe(404);
  });
});
