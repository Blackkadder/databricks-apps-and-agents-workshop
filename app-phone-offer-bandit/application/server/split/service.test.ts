import type { Request } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { MX_STATES } from '../../shared/states.js';
import { loadConfig, quoteIdentifier } from '../config.js';
import {
  insertDecisionSql,
  microsToIso,
  recentDecisionsSql,
  stateMetricsSql,
  winnersSql,
  type SqlRunner,
} from './delta.js';
import {
  ADD_COUNTRY_SQL,
  ADD_PK_SQL,
  CREATE_SCHEMA_SQL,
  CREATE_TABLE_SQL,
  COUNTRY_COLUMN_SQL,
  GET_SQL,
  LIST_SQL,
  LOCK_SQL,
  LOCK_TABLE_SQL,
  PK_COLUMNS_SQL,
  SEED_SQL,
  UPDATE_REVIEW_SQL,
  UPDATE_WITH_SPLIT_SQL,
  dropConstraintSql,
  ensureSchema,
  type PgPool,
} from './lakebase.js';
import { requestUser } from './router.js';
import { HttpError, SplitService } from './service.js';

const config = loadConfig({});
const RUN_US = '1796695200000000'; // 2026-12-08T02:00:00Z
const RUN_TS = microsToIso(RUN_US);
const OLD_RUN_US = '1796608800000000'; // 2026-12-07T02:00:00Z
const NOW = new Date('2026-12-08T18:00:00Z');

type Row = Record<string, unknown>;

function seedRow(overrides: Row = {}): Row {
  return {
    country_code: 'MX',
    state_code: 'JAL',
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
    ...overrides,
  };
}

/** Catalog state of `app.offer_split` that the fake pool simulates. */
interface Catalog {
  exists: boolean;
  hasCountry: boolean;
  pkName: string | null;
  pk: string[];
  /** Set to make ADD PRIMARY KEY fail (rollback test). */
  failAddPk?: boolean;
  /** false = the connecting role doesn't own the table, so any ALTER TABLE fails (42501), as in Postgres. */
  owner?: boolean;
}

const LEGACY: Catalog = { exists: true, hasCountry: false, pkName: 'offer_split_pkey', pk: ['state_code'] };
const MIGRATED: Catalog = {
  exists: true,
  hasCountry: true,
  pkName: 'offer_split_pkey',
  pk: ['country_code', 'state_code'],
};

/**
 * In-memory stand-in for the Lakebase pool that records every statement. It models the table's rows and its
 * catalog state (country column, primary key), and behaves like Postgres where it matters: ON CONFLICT
 * (country_code, state_code) fails without a matching unique key, and a second PRIMARY KEY is rejected.
 */
function fakePool(initial: Row[] = [seedRow()], catalog: Catalog = { ...MIGRATED }) {
  const cat = { ...catalog };
  // Legacy rows have no country_code until ADD COLUMN backfills the 'MX' default.
  const rows = new Map<string, Row>();
  const keyOf = (r: Row) => `${(r.country_code as string | undefined) ?? '?'}:${r.state_code as string}`;
  for (const r of initial) {
    const row = cat.hasCountry ? { ...r } : (({ country_code: _c, ...rest }) => rest)(r);
    rows.set(keyOf(row), row);
  }
  const log: { text: string; values?: unknown[] }[] = [];
  const pgError = (message: string, code: string) => Object.assign(new Error(message), { code });

  const query = vi.fn(async (text: string, values?: unknown[]) => {
    await Promise.resolve();
    log.push({ text, values });
    const v = values ?? [];
    if (text === CREATE_TABLE_SQL) {
      if (!cat.exists)
        Object.assign(cat, { exists: true, hasCountry: true, pkName: 'offer_split_pkey', pk: [...MIGRATED.pk] });
      return { rows: [] };
    }
    if (cat.owner === false && text.startsWith('ALTER TABLE')) {
      throw pgError('must be owner of table offer_split', '42501');
    }
    if (text === ADD_COUNTRY_SQL) {
      if (!cat.hasCountry) {
        cat.hasCountry = true;
        const old = [...rows.values()];
        rows.clear();
        for (const r of old) rows.set(keyOf({ ...r, country_code: 'MX' }), { ...r, country_code: 'MX' });
      }
      return { rows: [] };
    }
    if (text === COUNTRY_COLUMN_SQL) return { rows: cat.hasCountry ? [{ present: 1 }] : [] };
    if (text === PK_COLUMNS_SQL) return { rows: cat.pk.map((attname) => ({ conname: cat.pkName, attname })) };
    if (cat.pkName && text === dropConstraintSql(cat.pkName)) {
      Object.assign(cat, { pkName: null, pk: [] });
      return { rows: [] };
    }
    if (text === ADD_PK_SQL) {
      if (cat.failAddPk) throw pgError('could not create unique index', '23505');
      if (cat.pk.length) throw pgError('multiple primary keys for table "offer_split" are not allowed', '42P16');
      Object.assign(cat, { pkName: 'offer_split_pkey', pk: [...MIGRATED.pk] });
      return { rows: [] };
    }
    if (text === SEED_SQL) {
      if (cat.pk.join(',') !== 'country_code,state_code') {
        throw pgError('there is no unique or exclusion constraint matching the ON CONFLICT specification', '42P10');
      }
      const [countries, states, a, b, c] = v as [string[], string[], number, number, number];
      countries.forEach((country, i) => {
        const key = `${country}:${states[i]}`;
        if (!rows.has(key))
          rows.set(key, seedRow({ country_code: country, state_code: states[i], pct_a: a, pct_b: b, pct_c: c }));
      });
      return { rows: [] };
    }
    if (text === LIST_SQL) {
      return { rows: [...rows.values()].filter((r) => r.country_code === v[0]).map((r) => ({ ...r })) };
    }
    if (text === LOCK_SQL || text === GET_SQL) {
      const row = rows.get(`${String(v[0])}:${String(v[1])}`);
      return { rows: row ? [{ ...row }] : [] };
    }
    if (text === UPDATE_WITH_SPLIT_SQL) {
      const [country, state, a, b, c, pb, pc, user, at, action, revisit] = v;
      const key = `${String(country)}:${String(state)}`;
      const row = {
        ...rows.get(key),
        pct_a: a,
        pct_b: b,
        pct_c: c,
        paused_b: pb,
        paused_c: pc,
        split_set_by: user,
        split_set_at: at,
        last_action: action,
        last_action_by: user,
        last_action_at: at,
        revisit_on: revisit,
      };
      rows.set(key, row);
      return { rows: [{ ...row }] };
    }
    if (text === UPDATE_REVIEW_SQL) {
      const [country, state, action, user, at, revisit] = v;
      const key = `${String(country)}:${String(state)}`;
      const row = {
        ...rows.get(key),
        last_action: action,
        last_action_by: user,
        last_action_at: at,
        revisit_on: revisit,
      };
      rows.set(key, row);
      return { rows: [{ ...row }] };
    }
    return { rows: [] };
  });
  const release = vi.fn();
  const pool: PgPool = { query, connect: () => Promise.resolve({ query, release }) };
  return {
    pool,
    log,
    release,
    catalog: cat,
    rows,
    texts: () => log.map((q) => q.text),
    current: (key = 'MX:JAL') => rows.get(key),
  };
}

interface BanditRow {
  country: string;
  state: string;
  runUs: string;
  rec: { A: number; B: number; C: number };
}

function metricsRows(r: BanditRow) {
  return (['A', 'B', 'C'] as const).map((offer) => ({
    offer,
    n_apps: '2100',
    take_rate: '0.5',
    fpd15_rate: '0.09',
    vgm_per_app: '812.5',
    p_best: offer === 'C' ? '0.8' : '0.1',
    recommended_pct: String(r.rec[offer]),
    is_winner: offer === 'C' ? 'true' : 'false',
    run_ts_us: r.runUs,
  }));
}

const REC = { A: 22, B: 12, C: 66 };
const DEFAULT_BANDIT: BanditRow[] = [
  { country: 'MX', state: 'JAL', runUs: RUN_US, rec: REC },
  { country: 'US', state: 'TX', runUs: RUN_US, rec: REC },
];

/**
 * Fake Statement Execution runner over a tiny `bandit_recommendations`: like the real SQL, it takes the
 * GLOBAL max(run_ts) and then filters by countryCode / stateCode. INSERTs are recorded.
 */
function fakeSql(options: { insertFails?: boolean; readFails?: boolean; bandit?: BanditRow[] } = {}) {
  const bandit = options.bandit ?? DEFAULT_BANDIT;
  const inserts: { statement: string; params: Record<string, unknown> }[] = [];
  const reads: { statement: string; params: Record<string, unknown> }[] = [];
  const value = (p: unknown) => (p as { value?: string } | undefined)?.value;
  const runner: SqlRunner = {
    query: vi.fn(async (statement: string, params?: Record<string, unknown>) => {
      await Promise.resolve();
      if (statement.startsWith('INSERT')) {
        if (options.insertFails) throw new Error('warehouse unavailable');
        inserts.push({ statement, params: params ?? {} });
        return { data: [{ num_inserted_rows: '1' }] };
      }
      if (options.readFails) throw new Error('warehouse unavailable');
      reads.push({ statement, params: params ?? {} });
      if (statement.includes('decision_log')) return { data: [] };
      const latest = bandit.reduce((max, r) => (BigInt(r.runUs) > BigInt(max) ? r.runUs : max), '0');
      const match = bandit.filter(
        (r) => r.runUs === latest && r.country === value(params?.countryCode) && r.state === value(params?.stateCode)
      );
      return { data: match.flatMap(metricsRows) };
    }) as SqlRunner['query'],
  };
  return { runner, inserts, reads };
}

const silent = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function service(pool: PgPool, sql: SqlRunner, now = NOW) {
  return new SplitService({ pool, sql, config, now: () => now, newId: () => 'dec-1', logger: silent });
}

const approve = { action: 'approved', source_run_ts: RUN_TS, rec: { a: 22, b: 12, c: 66 } };

describe('SplitService.decide', () => {
  it('approves in one transaction with SELECT ... FOR UPDATE, then appends to decision_log', async () => {
    const db = fakePool();
    const delta = fakeSql();
    const result = await service(db.pool, delta.runner).decide('MX', 'JAL', approve, 'risk@example.com');

    expect(result.status).toBe(200);
    expect(db.texts()).toEqual(['BEGIN', SEED_SQL, LOCK_SQL, UPDATE_WITH_SPLIT_SQL, 'COMMIT']);
    expect(LOCK_SQL).toMatch(/WHERE country_code = \$1 AND state_code = \$2 FOR UPDATE$/);
    expect(db.log[2].values).toEqual(['MX', 'JAL']);
    expect(db.current()).toMatchObject({ pct_a: 22, pct_b: 12, pct_c: 66, last_action: 'approved' });
    expect(db.release).toHaveBeenCalledOnce();

    expect(delta.inserts).toHaveLength(1);
    const { statement, params } = delta.inserts[0];
    expect(statement).toBe(insertDecisionSql(config));
    expect(params).toMatchObject({
      decision_id: { value: 'dec-1' },
      decided_by: { value: 'risk@example.com' },
      country_code: { value: 'MX' },
      state_code: { value: 'JAL' },
      action: { value: 'approved' },
      rec_pct_a: { value: '22' },
      pct_a: { value: '22' },
      prev_pct_a: { value: '34' },
      source_run_us: { value: RUN_US },
      reason: { value: '' },
    });
  });

  it('writes a US decision to the US row and puts country_code in the decision_log INSERT', async () => {
    const db = fakePool([seedRow(), seedRow({ country_code: 'US', state_code: 'TX' })]);
    const delta = fakeSql();
    const result = await service(db.pool, delta.runner).decide('US', 'TX', approve, 'risk@example.com');

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ state: { country_code: 'US', state_code: 'TX', pct_c: 66 } });
    expect(db.log.find((q) => q.text === LOCK_SQL)?.values).toEqual(['US', 'TX']);
    expect(db.log.find((q) => q.text === UPDATE_WITH_SPLIT_SQL)?.values?.slice(0, 2)).toEqual(['US', 'TX']);
    expect(db.current('MX:JAL')).toMatchObject({ pct_a: 34, last_action: 'none' });

    expect(delta.reads[0].params).toMatchObject({ countryCode: { value: 'US' }, stateCode: { value: 'TX' } });
    const { statement, params } = delta.inserts[0];
    expect(params.country_code).toMatchObject({ value: 'US' });
    expect(params.state_code).toMatchObject({ value: 'TX' });
    // decision_log column order: ..., decided_by, country_code, state_code, ...
    expect(statement).toContain('decided_by, country_code, state_code, action');
    expect(statement).toContain(':decided_by, :country_code, :state_code, :action');
    expect(statement).not.toContain('US');
  });

  it('never puts request values into SQL text (named parameters only)', async () => {
    const db = fakePool();
    const delta = fakeSql();
    const reason = "x'); DROP TABLE decision_log; --";
    await service(db.pool, delta.runner).decide('MX', 'JAL', { action: 'paused', offer: 'B', reason }, 'u');
    expect(delta.inserts[0].statement).not.toContain('DROP');
    expect(delta.inserts[0].params.reason).toMatchObject({ value: reason });
    expect(db.log.every((q) => !q.text.includes('DROP'))).toBe(true);
  });

  it('pauses B: 34/33/33 -> 51/0/49 and records paused_offers', async () => {
    const db = fakePool();
    const delta = fakeSql();
    const result = await service(db.pool, delta.runner).decide(
      'MX',
      'JAL',
      { action: 'paused', offer: 'B', reason: 'B FPD15 too high on Kiosk' },
      'u'
    );
    expect(result.status).toBe(200);
    expect(db.current()).toMatchObject({ pct_a: 51, pct_b: 0, pct_c: 49, paused_b: true, last_action: 'paused' });
    expect(delta.inserts[0].params).toMatchObject({ offer: { value: 'B' }, paused_offers: { value: 'B' } });
  });

  it('defers without changing the split', async () => {
    const db = fakePool();
    const result = await service(db.pool, fakeSql().runner).decide(
      'MX',
      'JAL',
      { ...approve, action: 'deferred', revisit_on: '2027-01-05', reason: 'Wait for post-holiday data' },
      'u'
    );
    expect(result.status).toBe(200);
    expect(db.texts()).toContain(UPDATE_REVIEW_SQL);
    expect(db.current()).toMatchObject({ pct_a: 34, last_action: 'deferred', revisit_on: '2027-01-05' });
  });

  it('validates defer dates against the country time zone (MX Mexico City, US New York)', async () => {
    // 05:30 UTC Dec 9: still Dec 8 in Mexico City, already Dec 9 in New York.
    const now = new Date('2026-12-09T05:30:00Z');
    const defer = { ...approve, action: 'deferred', revisit_on: '2026-12-09', reason: 'later' };
    const db = fakePool([seedRow(), seedRow({ country_code: 'US', state_code: 'TX' })]);
    const svc = service(db.pool, fakeSql().runner, now);
    expect((await svc.decide('MX', 'JAL', defer, 'u')).status).toBe(200);
    await expect(svc.decide('US', 'TX', defer, 'u')).rejects.toMatchObject({ status: 400 });
    expect((await svc.list('MX')).today).toBe('2026-12-08');
    expect((await svc.list('US')).today).toBe('2026-12-09');
  });

  it('returns 409 and rolls back when the recommendation on screen is stale', async () => {
    const db = fakePool();
    const delta = fakeSql();
    const stale = { ...approve, source_run_ts: '2026-12-07T02:00:00.000Z' };
    await expect(service(db.pool, delta.runner).decide('MX', 'JAL', stale, 'u')).rejects.toMatchObject({
      status: 409,
      code: 'STALE_RECOMMENDATION',
    });
    expect(db.texts()).toEqual(['BEGIN', SEED_SQL, LOCK_SQL, 'ROLLBACK']);
    expect(delta.inserts).toHaveLength(0);
  });

  it('compares against the GLOBAL latest run_ts, across countries', async () => {
    // Two runs; each covers both countries. A US reviewer still looking at the older run gets a 409.
    const bandit: BanditRow[] = [
      { country: 'MX', state: 'JAL', runUs: OLD_RUN_US, rec: { A: 40, B: 30, C: 30 } },
      { country: 'US', state: 'TX', runUs: OLD_RUN_US, rec: { A: 40, B: 30, C: 30 } },
      ...DEFAULT_BANDIT,
    ];
    const rows = [seedRow(), seedRow({ country_code: 'US', state_code: 'TX' })];
    const oldReview = { ...approve, source_run_ts: microsToIso(OLD_RUN_US), rec: { a: 40, b: 30, c: 30 } };

    for (const [country, state] of [
      ['US', 'TX'],
      ['MX', 'JAL'],
    ]) {
      const db = fakePool(rows);
      await expect(
        service(db.pool, fakeSql({ bandit }).runner).decide(country, state, oldReview, 'u')
      ).rejects.toMatchObject({
        status: 409,
        code: 'STALE_RECOMMENDATION',
      });
      const ok = await service(db.pool, fakeSql({ bandit }).runner).decide(country, state, approve, 'u');
      expect(ok.status).toBe(200);
    }

    // A newer run that only reached MX still makes the older US recommendation stale (there is none in it).
    const partial: BanditRow[] = [
      ...DEFAULT_BANDIT,
      { country: 'MX', state: 'JAL', runUs: '1796781600000000', rec: REC },
    ];
    const db = fakePool(rows);
    await expect(
      service(db.pool, fakeSql({ bandit: partial }).runner).decide('US', 'TX', approve, 'u')
    ).rejects.toMatchObject({
      status: 409,
      code: 'NO_RECOMMENDATION',
    });

    // The SQL itself: country filter on the rows, but max(run_ts) over the whole table.
    for (const text of [stateMetricsSql(config), winnersSql(config)]) {
      expect(text).toContain('country_code = :countryCode');
      expect(text).toMatch(/run_ts = \(SELECT max\(run_ts\) FROM [^)]*bandit_recommendations`\)/);
    }
  });

  it('returns 207 when Lakebase commits but the Delta insert fails', async () => {
    const db = fakePool();
    const result = await service(db.pool, fakeSql({ insertFails: true }).runner).decide('MX', 'JAL', approve, 'u');
    expect(result.status).toBe(207);
    expect(result.body).toMatchObject({ ok: true, lakebase: 'ok', delta: 'failed', decisionId: 'dec-1' });
    expect(db.texts()).toContain('COMMIT');
  });

  it('returns 400 for invalid requests and 404 for unknown states, before touching Lakebase', async () => {
    const db = fakePool();
    const svc = service(db.pool, fakeSql().runner);
    await expect(svc.decide('MX', 'JAL', { action: 'paused', offer: 'A', reason: 'x' }, 'u')).rejects.toMatchObject({
      status: 400,
    });
    await expect(svc.decide('MX', 'XYZ', approve, 'u')).rejects.toBeInstanceOf(HttpError);
    expect(db.log).toHaveLength(0);
  });

  it('returns 503 for resume when the latest recommendation cannot be read', async () => {
    const db = fakePool([seedRow({ pct_a: 51, pct_b: 0, pct_c: 49, paused_b: true })]);
    const svc = service(db.pool, fakeSql({ readFails: true }).runner);
    await expect(
      svc.decide('MX', 'JAL', { action: 'resumed', offer: 'B', reason: 'fixed' }, 'u')
    ).rejects.toMatchObject({
      status: 503,
    });
  });

  it('maps a Postgres CHECK violation to 422', async () => {
    const db = fakePool();
    const inner = db.pool;
    const failing: PgPool = {
      query: (text, values) => inner.query(text, values),
      connect: async () => {
        const client = await inner.connect();
        return {
          release: (err?: Error | boolean) => client.release(err),
          query: (text: string, values?: unknown[]) =>
            text === UPDATE_WITH_SPLIT_SQL
              ? Promise.reject(Object.assign(new Error('check'), { code: '23514' }))
              : client.query(text, values),
        };
      },
    };
    await expect(service(failing, fakeSql().runner).decide('MX', 'JAL', approve, 'u')).rejects.toMatchObject({
      status: 422,
    });
    expect(db.texts()).toContain('ROLLBACK');
    expect(db.release).toHaveBeenCalledOnce();
  });
});

describe('country and state validation', () => {
  it('rejects countries outside the MX / US allowlist with 404, before any I/O', async () => {
    const db = fakePool();
    const delta = fakeSql();
    const svc = service(db.pool, delta.runner);
    for (const country of ['CA', 'mx', 'MEX', '', 'US;--']) {
      await expect(svc.decide(country, 'JAL', approve, 'u')).rejects.toMatchObject({
        status: 404,
        code: 'UNKNOWN_COUNTRY',
      });
      await expect(svc.list(country)).rejects.toMatchObject({ code: 'UNKNOWN_COUNTRY' });
      await expect(svc.winners(country)).rejects.toMatchObject({ code: 'UNKNOWN_COUNTRY' });
    }
    expect(db.log).toHaveLength(0);
    expect(delta.reads).toHaveLength(0);
  });

  it("validates the state against that country's list (USPS for US, ISO for MX)", async () => {
    const db = fakePool();
    const delta = fakeSql();
    const svc = service(db.pool, delta.runner);
    for (const [country, state] of [
      ['US', 'JAL'],
      ['US', 'PR'],
      ['MX', 'TX'],
    ]) {
      await expect(svc.decide(country, state, approve, 'u')).rejects.toMatchObject({
        status: 404,
        code: 'UNKNOWN_STATE',
      });
      await expect(svc.metrics(country, state)).rejects.toMatchObject({ code: 'UNKNOWN_STATE' });
      await expect(svc.decisions(country, state)).rejects.toMatchObject({ code: 'UNKNOWN_STATE' });
    }
    expect(db.log).toHaveLength(0);
    await expect(svc.metrics('US', 'DC')).resolves.toMatchObject({ country_code: 'US', state_code: 'DC' });
  });

  it('filters every Lakebase and Delta read by country', async () => {
    const db = fakePool([seedRow(), seedRow({ country_code: 'US', state_code: 'TX' })]);
    const delta = fakeSql();
    const svc = service(db.pool, delta.runner);
    const us = await svc.list('US');
    expect(us).toMatchObject({ country_code: 'US', states: [{ country_code: 'US', state_code: 'TX' }] });
    expect((await svc.list('MX')).states.map((s) => s.state_code)).toEqual(['JAL']);
    expect(await svc.get('US', 'TX')).toMatchObject({ country_code: 'US', state_code: 'TX' });
    expect(db.log.find((q) => q.text === GET_SQL)?.values).toEqual(['US', 'TX']);
    expect(LIST_SQL).toContain('WHERE country_code = $1');

    await svc.winners('US');
    await svc.decisions('US', 'TX');
    expect(delta.reads.map((r) => (r.params.countryCode as { value: string }).value)).toEqual(['US', 'US']);
    expect(recentDecisionsSql(config)).toContain('WHERE country_code = :countryCode\n  AND state_code = :stateCode');
    for (const text of [UPDATE_WITH_SPLIT_SQL, UPDATE_REVIEW_SQL]) {
      expect(text).toContain('WHERE country_code = $1 AND state_code = $2');
    }
  });
});

describe('Lakebase startup migration', () => {
  const MIGRATION = [
    CREATE_SCHEMA_SQL,
    CREATE_TABLE_SQL,
    COUNTRY_COLUMN_SQL,
    ADD_COUNTRY_SQL,
    PK_COLUMNS_SQL,
    'BEGIN',
    LOCK_TABLE_SQL,
    PK_COLUMNS_SQL,
    dropConstraintSql('offer_split_pkey'),
    ADD_PK_SQL,
    'COMMIT',
    SEED_SQL,
  ];
  // The live table today: PK state_code, 32 MX seed rows, plus one reviewed row to prove rows are kept.
  const legacyRows = () =>
    MX_STATES.map((s) =>
      seedRow(
        s.code === 'JAL'
          ? { state_code: s.code, pct_a: 22, pct_b: 12, pct_c: 66, last_action: 'approved', last_action_by: 'risk' }
          : { state_code: s.code }
      )
    );

  it('upgrades the MX-only table: adds country_code, swaps the PK, keeps rows, then seeds 83 rows', async () => {
    const db = fakePool(legacyRows(), { ...LEGACY });
    await ensureSchema(db.pool);

    expect(db.texts()).toEqual(MIGRATION);
    expect(db.catalog).toMatchObject({ hasCountry: true, pk: ['country_code', 'state_code'] });
    expect(db.rows.size).toBe(83);
    expect([...db.rows.values()].filter((r) => r.country_code === 'MX')).toHaveLength(32);
    expect([...db.rows.values()].filter((r) => r.country_code === 'US')).toHaveLength(51);
    expect(db.current('MX:JAL')).toMatchObject({ pct_a: 22, last_action: 'approved', last_action_by: 'risk' });
    expect(db.current('US:TX')).toMatchObject({ pct_a: 34, pct_b: 33, pct_c: 33, split_set_by: 'seed' });
    expect(db.release).toHaveBeenCalledOnce();
  });

  it('is idempotent: a second run changes nothing and skips the key swap', async () => {
    const db = fakePool(legacyRows(), { ...LEGACY });
    await ensureSchema(db.pool);
    const snapshot = JSON.stringify([...db.rows.entries()]);
    db.log.length = 0;

    await ensureSchema(db.pool);
    expect(db.texts()).toEqual([CREATE_SCHEMA_SQL, CREATE_TABLE_SQL, COUNTRY_COLUMN_SQL, PK_COLUMNS_SQL, SEED_SQL]);
    expect(JSON.stringify([...db.rows.entries()])).toBe(snapshot);
    expect(db.rows.size).toBe(83);
  });

  it('never ALTERs an already-migrated table, so a non-owner role (local dev) can start', async () => {
    const db = fakePool([seedRow()], { ...MIGRATED, owner: false });
    await expect(ensureSchema(db.pool)).resolves.toBeUndefined();
    expect(db.texts().some((t) => t.startsWith('ALTER TABLE'))).toBe(false);
    // The legacy table still needs the owner (the app service principal) to migrate it.
    await expect(ensureSchema(fakePool(legacyRows(), { ...LEGACY, owner: false }).pool)).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('creates the new shape directly on a fresh install and seeds 32 MX + 51 US at 34/33/33', async () => {
    const db = fakePool([], { exists: false, hasCountry: false, pkName: null, pk: [] });
    await ensureSchema(db.pool);
    expect(db.texts()).toEqual([CREATE_SCHEMA_SQL, CREATE_TABLE_SQL, COUNTRY_COLUMN_SQL, PK_COLUMNS_SQL, SEED_SQL]);
    expect(db.rows.size).toBe(83);
    expect([...db.rows.values()].every((r) => r.pct_a === 34 && r.pct_b === 33 && r.pct_c === 33)).toBe(true);

    const seed = db.log.find((q) => q.text === SEED_SQL)?.values as [string[], string[], number, number, number];
    expect(seed[0]).toHaveLength(83);
    expect(seed[1]).toHaveLength(83);
    expect(seed.slice(2)).toEqual([34, 33, 33]);
    expect(seed[0].filter((c) => c === 'US')).toHaveLength(51);
  });

  it('rolls back the key swap and releases the client if it fails', async () => {
    const db = fakePool(legacyRows(), { ...LEGACY, failAddPk: true });
    await expect(ensureSchema(db.pool)).rejects.toThrow();
    expect(db.texts().slice(-2)).toEqual([ADD_PK_SQL, 'ROLLBACK']);
    expect(db.texts()).not.toContain(SEED_SQL);
    expect(db.release).toHaveBeenCalledOnce();
  });

  it('uses the contract DDL and never touches the CHECK constraints', () => {
    expect(ADD_COUNTRY_SQL).toBe(
      `ALTER TABLE app.offer_split ADD COLUMN IF NOT EXISTS country_code VARCHAR(2) NOT NULL DEFAULT 'MX'`
    );
    expect(CREATE_TABLE_SQL).toContain(`country_code    VARCHAR(2)  NOT NULL DEFAULT 'MX'`);
    expect(CREATE_TABLE_SQL).toContain('PRIMARY KEY (country_code, state_code)');
    expect(CREATE_TABLE_SQL.match(/CHECK \(/g)).toHaveLength(8);
    expect(SEED_SQL).toContain('ON CONFLICT (country_code, state_code) DO NOTHING');
    for (const text of [ADD_COUNTRY_SQL, ADD_PK_SQL, LOCK_TABLE_SQL, dropConstraintSql('offer_split_pkey')]) {
      expect(text).not.toMatch(/CHECK/i);
    }
    expect(dropConstraintSql('we"ird')).toBe('ALTER TABLE app.offer_split DROP CONSTRAINT "we""ird"');
  });
});

describe('config and identity', () => {
  it('defaults to main.offer_bandit and quotes identifiers', () => {
    expect(config.tables.decisionLog).toBe('`main`.`offer_bandit`.`decision_log`');
    expect(loadConfig({ UC_CATALOG: 'cat', UC_SCHEMA: 'sch' }).tables.banditRecommendations).toBe(
      '`cat`.`sch`.`bandit_recommendations`'
    );
  });

  it('rejects unsafe catalog / schema names', () => {
    expect(() => quoteIdentifier('main`; DROP', 'UC_CATALOG')).toThrow();
    expect(() => loadConfig({ UC_SCHEMA: 'a.b' })).toThrow();
  });

  it('reads the approver from the X-Forwarded-Email header', () => {
    const headers: Record<string, string> = { 'x-forwarded-email': 'risk@example.com', 'x-forwarded-user': '123' };
    const req = { header: (name: string) => headers[name.toLowerCase()] } as unknown as Request;
    expect(requestUser(req)).toBe('risk@example.com');
    const anon = { header: () => undefined } as unknown as Request;
    expect(requestUser(anon)).toBe('unknown');
  });

  it('keeps run_ts precision for the audit join', () => {
    expect(RUN_TS).toBe('2026-12-08T02:00:00.000Z');
  });
});
