import type { OfferSplitRow } from '../../shared/api-types.js';
import { BASELINE_SPLIT, type TransitionPlan } from '../../shared/offers.js';
import { allStateKeys, type CountryCode } from '../../shared/states.js';
import { asText, asTextOrNull } from './values.js';

/** The subset of `pg.Pool` / `pg.PoolClient` this module needs (AppKit's `LakebasePool` satisfies it). */
export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}
export interface PgClient extends PgQueryable {
  release(err?: Error | boolean): void;
}
export interface PgPool extends PgQueryable {
  connect(): Promise<PgClient>;
}

export const CREATE_SCHEMA_SQL = `CREATE SCHEMA IF NOT EXISTS app`;

/** Spec section 6.4, keyed by (country_code, state_code). Fresh installs get this shape directly. */
export const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS app.offer_split (
  country_code    VARCHAR(2)  NOT NULL DEFAULT 'MX',      -- MX | US
  state_code      VARCHAR(8)  NOT NULL,
  -- live split
  pct_a           INT NOT NULL CHECK (pct_a BETWEEN 10 AND 100),   -- control never paused
  pct_b           INT NOT NULL CHECK (pct_b BETWEEN 0 AND 90),
  pct_c           INT NOT NULL CHECK (pct_c BETWEEN 0 AND 90),
  paused_b        BOOLEAN NOT NULL DEFAULT false,
  paused_c        BOOLEAN NOT NULL DEFAULT false,
  split_set_by    VARCHAR(255) NOT NULL,
  split_set_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  -- latest review
  last_action     VARCHAR(16)  NOT NULL DEFAULT 'none',  -- none | approved | rejected | deferred | paused | resumed
  last_action_by  VARCHAR(255),
  last_action_at  TIMESTAMPTZ,
  revisit_on      DATE,                                  -- set by defer, cleared by any other action
  CONSTRAINT offer_split_pkey PRIMARY KEY (country_code, state_code),
  CHECK (pct_a + pct_b + pct_c = 100),
  CHECK (NOT paused_b OR pct_b = 0),
  CHECK (NOT paused_c OR pct_c = 0),
  CHECK (paused_b OR pct_b >= 10),
  CHECK (paused_c OR pct_c >= 10)
)`;

/**
 * Migration from the MX-only shape (PK `state_code`). Existing rows become MX. ADD COLUMN IF NOT EXISTS is a
 * no-op once the column exists, and CHECK constraints are never touched.
 */
export const ADD_COUNTRY_SQL = `ALTER TABLE app.offer_split ADD COLUMN IF NOT EXISTS country_code VARCHAR(2) NOT NULL DEFAULT 'MX'`;

/**
 * Whether `country_code` exists. Checked first because Postgres requires table ownership for ALTER TABLE even
 * with IF NOT EXISTS, so a non-owner (e.g. local dev as a user) would fail on an already-migrated table.
 * `pg_attribute` is readable without table privileges, unlike `information_schema.columns`.
 */
export const COUNTRY_COLUMN_SQL = `SELECT 1 AS present FROM pg_attribute
WHERE attrelid = 'app.offer_split'::regclass AND attname = 'country_code' AND NOT attisdropped`;

/** Primary key constraint name and its columns, in key order. */
export const PK_COLUMNS_SQL = `SELECT c.conname, a.attname
FROM pg_constraint c
CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
WHERE c.conrelid = 'app.offer_split'::regclass AND c.contype = 'p'
ORDER BY k.ord`;

/** Blocks writers while the key is swapped; released at COMMIT. */
export const LOCK_TABLE_SQL = `LOCK TABLE app.offer_split IN ACCESS EXCLUSIVE MODE`;

export const ADD_PK_SQL = `ALTER TABLE app.offer_split ADD CONSTRAINT offer_split_pkey PRIMARY KEY (country_code, state_code)`;

export function dropConstraintSql(name: string): string {
  return `ALTER TABLE app.offer_split DROP CONSTRAINT "${name.replace(/"/g, '""')}"`;
}

export const TARGET_PK = ['country_code', 'state_code'] as const;

/** Seed one 34/33/33 row per (country, state) pair; `$1` and `$2` are parallel text arrays. */
export const SEED_SQL = `INSERT INTO app.offer_split (country_code, state_code, pct_a, pct_b, pct_c, split_set_by)
SELECT k.country_code, k.state_code, $3::int, $4::int, $5::int, 'seed'
FROM unnest($1::text[], $2::text[]) AS k(country_code, state_code)
ON CONFLICT (country_code, state_code) DO NOTHING`;

// DATE is returned as text so it never shifts with the server's local time zone.
const COLUMNS = `country_code, state_code, pct_a, pct_b, pct_c, paused_b, paused_c, split_set_by, split_set_at,
  last_action, last_action_by, last_action_at, revisit_on::text AS revisit_on`;

export const LIST_SQL = `SELECT ${COLUMNS} FROM app.offer_split WHERE country_code = $1 ORDER BY state_code`;
export const GET_SQL = `SELECT ${COLUMNS} FROM app.offer_split WHERE country_code = $1 AND state_code = $2`;
export const LOCK_SQL = `SELECT ${COLUMNS} FROM app.offer_split WHERE country_code = $1 AND state_code = $2 FOR UPDATE`;

export const UPDATE_WITH_SPLIT_SQL = `UPDATE app.offer_split SET
  pct_a = $3, pct_b = $4, pct_c = $5, paused_b = $6, paused_c = $7,
  split_set_by = $8, split_set_at = $9,
  last_action = $10, last_action_by = $8, last_action_at = $9, revisit_on = $11::date
WHERE country_code = $1 AND state_code = $2
RETURNING ${COLUMNS}`;

export const UPDATE_REVIEW_SQL = `UPDATE app.offer_split SET
  last_action = $3, last_action_by = $4, last_action_at = $5, revisit_on = $6::date
WHERE country_code = $1 AND state_code = $2
RETURNING ${COLUMNS}`;

const iso = asTextOrNull;

export function toSplitRow(raw: unknown): OfferSplitRow {
  const r = raw as Record<string, unknown>;
  return {
    country_code: asText(r.country_code) as CountryCode,
    state_code: asText(r.state_code),
    pct_a: Number(r.pct_a),
    pct_b: Number(r.pct_b),
    pct_c: Number(r.pct_c),
    paused_b: Boolean(r.paused_b),
    paused_c: Boolean(r.paused_c),
    split_set_by: asText(r.split_set_by),
    split_set_at: iso(r.split_set_at) ?? '',
    last_action: asText(r.last_action) as OfferSplitRow['last_action'],
    last_action_by: asTextOrNull(r.last_action_by),
    last_action_at: iso(r.last_action_at),
    revisit_on: asTextOrNull(r.revisit_on),
  };
}

async function primaryKey(db: PgQueryable): Promise<{ name: string | null; columns: string[] }> {
  const { rows } = await db.query(PK_COLUMNS_SQL);
  const typed = rows as { conname: unknown; attname: unknown }[];
  return { name: typed.length ? asText(typed[0].conname) : null, columns: typed.map((r) => asText(r.attname)) };
}

const isTargetPk = (columns: string[]) =>
  columns.length === TARGET_PK.length && TARGET_PK.every((c, i) => columns[i] === c);

/** Swap the primary key to (country_code, state_code) if it isn't already. Re-checked under the table lock. */
async function ensurePrimaryKey(pool: PgPool): Promise<void> {
  if (isTargetPk((await primaryKey(pool)).columns)) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(LOCK_TABLE_SQL);
    const pk = await primaryKey(client);
    if (!isTargetPk(pk.columns)) {
      if (pk.name) await client.query(dropConstraintSql(pk.name));
      await client.query(ADD_PK_SQL);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function seedParams(keys: { country: CountryCode; state: string }[]): unknown[] {
  return [keys.map((k) => k.country), keys.map((k) => k.state), BASELINE_SPLIT.a, BASELINE_SPLIT.b, BASELINE_SPLIT.c];
}

/**
 * Idempotent startup migration: schema, table (new shape on fresh installs), the MX-only -> (country, state)
 * upgrade, then one 34/33/33 row per state of every country (32 MX + 51 US). Existing rows are never changed.
 */
export async function ensureSchema(pool: PgPool): Promise<void> {
  await pool.query(CREATE_SCHEMA_SQL);
  await pool.query(CREATE_TABLE_SQL);
  if (!(await pool.query(COUNTRY_COLUMN_SQL)).rows.length) await pool.query(ADD_COUNTRY_SQL);
  await ensurePrimaryKey(pool);
  await pool.query(SEED_SQL, seedParams(allStateKeys()));
}

export async function listSplits(db: PgQueryable, country: CountryCode): Promise<OfferSplitRow[]> {
  const { rows } = await db.query(LIST_SQL, [country]);
  return rows.map(toSplitRow);
}

export async function getSplit(
  db: PgQueryable,
  country: CountryCode,
  stateCode: string
): Promise<OfferSplitRow | null> {
  const { rows } = await db.query(GET_SQL, [country, stateCode]);
  return rows.length ? toSplitRow(rows[0]) : null;
}

export async function lockSplit(
  client: PgQueryable,
  country: CountryCode,
  stateCode: string
): Promise<OfferSplitRow | null> {
  // Re-seed this one state in case the row was removed after startup.
  await client.query(SEED_SQL, seedParams([{ country, state: stateCode }]));
  const { rows } = await client.query(LOCK_SQL, [country, stateCode]);
  return rows.length ? toSplitRow(rows[0]) : null;
}

export async function applyPlan(
  client: PgQueryable,
  country: CountryCode,
  stateCode: string,
  plan: TransitionPlan,
  user: string,
  at: Date
): Promise<OfferSplitRow> {
  const { rows } = plan.splitChanged
    ? await client.query(UPDATE_WITH_SPLIT_SQL, [
        country,
        stateCode,
        plan.next.a,
        plan.next.b,
        plan.next.c,
        plan.pausedAfter.b,
        plan.pausedAfter.c,
        user,
        at,
        plan.action,
        plan.revisitOn,
      ])
    : await client.query(UPDATE_REVIEW_SQL, [country, stateCode, plan.action, user, at, plan.revisitOn]);
  if (!rows.length) throw new Error(`offer_split row for ${country}/${stateCode} disappeared during update`);
  return toSplitRow(rows[0]);
}
