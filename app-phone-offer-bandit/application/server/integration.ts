import { Plugin, toPlugin, type PluginManifest } from '@databricks/appkit';
import { genieLinkConfig } from '../shared/genie.js';
import { loadConfig } from './config.js';
import type { SqlRunner } from './split/delta.js';
import type { PgPool } from './split/lakebase.js';
import { createBanditRouter, createSplitRouter } from './split/router.js';
import { HttpError, SplitService } from './split/service.js';

/**
 * AppKit wiring, following the reference app's pattern: small custom plugins own the HTTP routes
 * (mounted at `/api/<plugin name>`), and the Lakebase / analytics exports are bound after `createApp`.
 */

const config = loadConfig();
let service: SplitService | undefined;
let initialized: Promise<SplitService> | undefined;

function bound(): Promise<SplitService> {
  if (!service) return Promise.reject(new HttpError(503, 'INITIALIZING', 'The app is still starting. Retry shortly.'));
  return Promise.resolve(service);
}

/** Bound + Lakebase migration done. A failed migration is retried on the next request. */
function ready(): Promise<SplitService> {
  if (!service) return bound();
  const current = service;
  initialized ??= current
    .init()
    .then(() => current)
    .catch((error: unknown) => {
      initialized = undefined;
      console.error('Lakebase initialization failed: %O', error);
      throw new HttpError(503, 'LAKEBASE_UNAVAILABLE', 'Lakebase is not reachable yet. Retry shortly.');
    });
  return initialized;
}

export function bindAppKit(app: { lakebase: { pool: PgPool }; analytics: SqlRunner }): void {
  service = new SplitService({ pool: app.lakebase.pool, sql: app.analytics, config });
  // Create or migrate app.offer_split to (country_code, state_code) and seed 32 MX + 51 US states on startup.
  ready()
    .then(() =>
      console.info(
        'app.offer_split ready: key (country_code, state_code), MX + US seeded (catalog %s, schema %s)',
        config.catalog,
        config.schema
      )
    )
    .catch(() => undefined);
}

class SplitPlugin extends Plugin {
  static manifest = {
    name: 'split',
    displayName: 'Offer Split API',
    description: 'Live offer split per state (Lakebase) and risk-manager decisions (Lakebase + Delta audit)',
    resources: { required: [], optional: [] },
  } as PluginManifest<'split'>;

  injectRoutes(router: Parameters<Plugin['injectRoutes']>[0]): void {
    router.use('/', createSplitRouter(ready));
  }
}

class BanditPlugin extends Plugin {
  static manifest = {
    name: 'bandit',
    displayName: 'Bandit Results API',
    description: 'Latest bandit recommendations per state (Delta via the SQL warehouse)',
    resources: { required: [], optional: [] },
  } as PluginManifest<'bandit'>;

  injectRoutes(router: Parameters<Plugin['injectRoutes']>[0]): void {
    router.use('/', createBanditRouter(bound));
  }
}

/**
 * `GET /api/app-config`: workspace host and Genie space id for the "Open in Genie" link. A route, not
 * `clientConfig()`, because AppKit redacts any clientConfig value that matches a non-PUBLIC_ env var.
 * Read per request so tests and local `.env` changes apply. Needs no Lakebase or warehouse.
 */
class AppConfigPlugin extends Plugin {
  static manifest = {
    name: 'appConfig',
    displayName: 'App Config API',
    description: 'Workspace host and Genie space id for deep links into the Genie UI',
    resources: { required: [], optional: [] },
  } as PluginManifest<'appConfig'>;

  injectRoutes(router: Parameters<Plugin['injectRoutes']>[0]): void {
    router.get('/', (_req, res) => {
      res.json(genieLinkConfig(process.env));
    });
  }
}

export const split = toPlugin(SplitPlugin);
export const appConfig = toPlugin(AppConfigPlugin);
export const bandit = toPlugin(BanditPlugin);
