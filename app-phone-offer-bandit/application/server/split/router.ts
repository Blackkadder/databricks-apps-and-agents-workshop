import { Router, type Request, type Response } from 'express';
import { HttpError, type Logger, type SplitService } from './service.js';

/** Resolves the service once AppKit has bound Lakebase and the warehouse and the migration has run. */
export type ServiceProvider = () => Promise<SplitService>;

/**
 * The approver identity comes from the Databricks Apps proxy headers (Lakebase runs as the app
 * service principal only, so the database cannot attribute the write to the user).
 */
export function requestUser(req: Request): string {
  return (
    req.header('x-forwarded-email') ??
    req.header('x-forwarded-preferred-username') ??
    req.header('x-forwarded-user') ??
    'unknown'
  );
}

function sendError(res: Response, error: unknown, log: Logger): void {
  if (error instanceof HttpError) {
    res.status(error.status).json(error.toBody());
    return;
  }
  log.error('Unhandled API error: %O', error);
  res.status(500).json({ error: 'Internal error', code: 'INTERNAL_ERROR' });
}

type Handler = (service: SplitService, req: Request, res: Response) => Promise<void>;

function handle(provider: ServiceProvider, log: Logger, fn: Handler) {
  return async (req: Request, res: Response) => {
    try {
      await fn(await provider(), req, res);
    } catch (error) {
      sendError(res, error, log);
    }
  };
}

const param = (req: Request, name: string): string => String(req.params[name] ?? '').toUpperCase();

/** Mounted at `/api/split` (Lakebase live split + decisions). `:country` is MX or US. */
export function createSplitRouter(provider: ServiceProvider, log: Logger = console): Router {
  const router = Router();
  router.get(
    '/:country',
    handle(provider, log, async (service, req, res) => {
      res.json(await service.list(param(req, 'country')));
    })
  );
  router.get(
    '/:country/:state',
    handle(provider, log, async (service, req, res) => {
      res.json(await service.get(param(req, 'country'), param(req, 'state')));
    })
  );
  router.get(
    '/:country/:state/decisions',
    handle(provider, log, async (service, req, res) => {
      res.json(await service.decisions(param(req, 'country'), param(req, 'state')));
    })
  );
  router.post(
    '/:country/:state/decision',
    handle(provider, log, async (service, req, res) => {
      const result = await service.decide(
        param(req, 'country'),
        param(req, 'state'),
        req.body as unknown,
        requestUser(req)
      );
      res.status(result.status).json(result.body);
    })
  );
  return router;
}

/** Mounted at `/api/bandit` (Delta reads of the latest, global bandit run, filtered by country). */
export function createBanditRouter(provider: ServiceProvider, log: Logger = console): Router {
  const router = Router();
  router.get(
    '/:country/winners',
    handle(provider, log, async (service, req, res) => {
      res.json(await service.winners(param(req, 'country')));
    })
  );
  router.get(
    '/:country/states/:state',
    handle(provider, log, async (service, req, res) => {
      res.json(await service.metrics(param(req, 'country'), param(req, 'state')));
    })
  );
  return router;
}
