/**
 * Local mock of the app API for UI smoke tests (no workspace needed). Serves the built client from
 * client/dist and fakes /api/split/:country/... and /api/bandit/:country/... for US and MX (using the
 * real shared split logic), /api/app-config, and the genie plugin's SSE routes (one canned answer per
 * question with text, SQL and a result table; conversation ids `mock-conv-N`; a question containing `[error]`
 * gets an SSE error event and `[slow]` answers after 75 s). Not part of the deployed app.
 *
 *   pnpm build && pnpm exec tsx tests/mock-server.ts   # http://localhost:8123 (MOCK_PORT to change)
 *
 * `/us_states.geojson` falls back to tests/fixtures/us_states.sample.geojson until the notebooks workstream
 * writes client/public/us_states.geojson (or always, with MOCK_US_FIXTURE=1). `/api/app-config` reports
 * MOCK_DATABRICKS_HOST (default `mock-workspace.cloud.databricks.com/`, normalized like production).
 */
import express from 'express';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  DecisionLogRow,
  OfferMetricRow,
  OfferSplitRow,
  SplitListResponse,
  StateMetricsResponse,
  WinnersResponse,
} from '../shared/api-types';
import {
  BASELINE_SPLIT,
  OFFERS,
  planTransition,
  todayIn,
  validateDecisionRequest,
  type OfferCode,
  type Split,
} from '../shared/offers';
import { genieLinkConfig } from '../shared/genie';
import { COUNTRIES, isCountryCode, isStateCode, stateCodes, type CountryCode } from '../shared/states';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'client/dist');
const RUN_TS = '2026-12-08T02:00:00.000Z';

/** Deterministic pseudo-random in [0, 1) per key. */
function rand(key: string): number {
  let h = 2166136261;
  for (const ch of key) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return ((h >>> 0) % 10000) / 10000;
}

function recommendation(country: CountryCode, state: string): Split {
  const b = 10 + Math.round(rand(`${country}${state}b`) * 40);
  const c = 10 + Math.round(rand(`${country}${state}c`) * (80 - b - 10));
  return { a: 100 - b - c, b, c };
}

function metricsFor(country: CountryCode, state: string): OfferMetricRow[] {
  const rec = recommendation(country, state);
  const scale = country === 'US' ? 0.11 : 1; // VGM per app in USD vs MXN
  const pBest = OFFERS.map((o) => rec[o.key] / 100);
  const best = Math.max(...pBest);
  return OFFERS.map((o, i) => ({
    offer: o.code,
    n_apps: 1500 + Math.round(rand(`${country}${state}${o.code}n`) * 1500),
    take_rate: 0.4 + rand(`${country}${state}${o.code}t`) * 0.25,
    fpd15_rate: 0.06 + rand(`${country}${state}${o.code}f`) * 0.1,
    vgm_per_app: Math.round((600 + rand(`${country}${state}${o.code}v`) * 400) * scale),
    p_best: pBest[i],
    recommended_pct: rec[o.key],
    is_winner: pBest[i] === best,
  }));
}

const splits = new Map<string, OfferSplitRow>();
const decisions = new Map<string, DecisionLogRow[]>();
for (const country of ['US', 'MX'] as const) {
  for (const state of stateCodes(country)) {
    splits.set(`${country}:${state}`, {
      country_code: country,
      state_code: state,
      pct_a: BASELINE_SPLIT.a,
      pct_b: BASELINE_SPLIT.b,
      pct_c: BASELINE_SPLIT.c,
      paused_b: false,
      paused_c: false,
      split_set_by: 'seed',
      split_set_at: '2026-12-01T00:00:00.000Z',
      last_action: 'none',
      last_action_by: null,
      last_action_at: null,
      revisit_on: null,
    });
  }
}

type Req = express.Request;
type Res = express.Response;

function resolve(req: Req, res: Res): { country: CountryCode; state?: string } | null {
  const country = String(req.params.country ?? '').toUpperCase();
  if (!isCountryCode(country)) {
    res.status(404).json({ error: `Unknown country "${country}"`, code: 'UNKNOWN_COUNTRY' });
    return null;
  }
  if (req.params.state === undefined) return { country };
  const state = String(req.params.state).toUpperCase();
  if (!isStateCode(country, state)) {
    res.status(404).json({ error: `Unknown state code "${state}" for ${country}`, code: 'UNKNOWN_STATE' });
    return null;
  }
  return { country, state };
}

const app = express();
app.use(express.json());

app.get('/api/split/:country', (req, res) => {
  const r = resolve(req, res);
  if (!r) return;
  const body: SplitListResponse = {
    country_code: r.country,
    states: [...splits.values()].filter((s) => s.country_code === r.country),
    today: todayIn(COUNTRIES[r.country].timeZone),
  };
  res.json(body);
});

app.get('/api/split/:country/:state/decisions', (req, res) => {
  const r = resolve(req, res);
  if (!r?.state) return;
  res.json({ decisions: (decisions.get(`${r.country}:${r.state}`) ?? []).slice(0, 5) });
});

app.post('/api/split/:country/:state/decision', (req, res) => {
  const r = resolve(req, res);
  if (!r?.state) return;
  const key = `${r.country}:${r.state}`;
  const parsed = validateDecisionRequest(req.body, todayIn(COUNTRIES[r.country].timeZone));
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.errors.join('; '), code: 'INVALID_REQUEST', details: parsed.errors });
    return;
  }
  const current = splits.get(key) as OfferSplitRow;
  const result = planTransition(
    {
      split: { a: current.pct_a, b: current.pct_b, c: current.pct_c },
      paused: { b: current.paused_b, c: current.paused_c },
    },
    parsed.value,
    { runTs: RUN_TS, raw: recommendation(r.country, r.state) }
  );
  if (!result.ok) {
    res.status(result.status).json({ error: result.message, code: result.code });
    return;
  }
  const { plan } = result;
  const at = new Date().toISOString();
  const user = req.header('x-forwarded-email') ?? 'local.tester@example.com';
  const row: OfferSplitRow = {
    ...current,
    ...(plan.splitChanged
      ? { pct_a: plan.next.a, pct_b: plan.next.b, pct_c: plan.next.c, split_set_by: user, split_set_at: at }
      : {}),
    paused_b: plan.pausedAfter.b,
    paused_c: plan.pausedAfter.c,
    last_action: plan.action,
    last_action_by: user,
    last_action_at: at,
    revisit_on: plan.revisitOn,
  };
  splits.set(key, row);
  const id = `mock-${Date.now()}`;
  decisions.set(key, [
    {
      decision_id: id,
      decided_at: at,
      decided_by: user,
      action: plan.action,
      offer: plan.offer as OfferCode | null,
      pct_a: plan.next.a,
      pct_b: plan.next.b,
      pct_c: plan.next.c,
      revisit_on: plan.revisitOn,
      reason: plan.reason,
    },
    ...(decisions.get(key) ?? []),
  ]);
  res.json({ ok: true, decisionId: id, state: row, lakebase: 'ok', delta: 'ok' });
});

app.get('/api/bandit/:country/winners', (req, res) => {
  const r = resolve(req, res);
  if (!r) return;
  const body: WinnersResponse = {
    country_code: r.country,
    runTs: RUN_TS,
    winners: stateCodes(r.country).map((state) => {
      const best = metricsFor(r.country, state).find((m) => m.is_winner) as OfferMetricRow;
      return { state_code: state, winning_offer: best.offer, p_best: best.p_best };
    }),
  };
  res.json(body);
});

app.get('/api/bandit/:country/states/:state', (req, res) => {
  const r = resolve(req, res);
  if (!r?.state) return;
  const body: StateMetricsResponse = {
    country_code: r.country,
    state_code: r.state,
    runTs: RUN_TS,
    metrics: metricsFor(r.country, r.state),
    rawRecommendation: recommendation(r.country, r.state),
  };
  res.json(body);
});

app.get('/api/app-config', (_req, res) => {
  res.json(
    genieLinkConfig({
      DATABRICKS_HOST: process.env.MOCK_DATABRICKS_HOST ?? 'mock-workspace.cloud.databricks.com/',
      DATABRICKS_GENIE_SPACE_ID: process.env.MOCK_GENIE_SPACE_ID ?? '0123456789abcdef0123456789abcdef',
    })
  );
});

// --- genie plugin (alias `default`): the SSE events useGenieChat consumes ---------------------------------
const MOCK_SPACE = '0123456789abcdef0123456789abcdef';
const conversations = new Map<string, { messageId: string; content: string; answer: string }[]>();
let conversationSeq = 0;

const SSE_HEADERS = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' };
let sseId = 0;
const writeEvent = (res: Res, event: { type: string; [key: string]: unknown }) =>
  res.write(`id: ${++sseId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);

function sse(res: Res, events: { type: string; [key: string]: unknown }[]): void {
  res.writeHead(200, SSE_HEADERS);
  events.forEach((event) => writeEvent(res, event));
  res.end();
}

/** Same shape as the real plugin's query_result (a Statement Execution response). */
const queryResult = (messageId: string) => ({
  type: 'query_result',
  attachmentId: `${messageId}-query`,
  statementId: `${messageId}-st`,
  data: {
    manifest: {
      schema: {
        columns: [
          { name: 'channel', type_name: 'STRING' },
          { name: 'offer', type_name: 'STRING' },
          { name: 'fpd15_rate', type_name: 'DOUBLE' },
        ],
      },
    },
    result: {
      data_array: [
        ['Kiosk', 'A', '0.057'],
        ['Kiosk', 'B', '0.213'],
        ['Store', 'B', '0.098'],
      ],
    },
  },
});

const resultMessage = (conversationId: string, m: { messageId: string; content: string; answer: string }) => ({
  messageId: m.messageId,
  conversationId,
  spaceId: MOCK_SPACE,
  status: 'COMPLETED',
  content: m.content,
  attachments: [
    { attachmentId: `${m.messageId}-text`, text: { content: m.answer } },
    {
      attachmentId: `${m.messageId}-query`,
      query: {
        title: 'FPD15 by channel and offer',
        description: 'FPD15 rate per channel for each offer in the latest run.',
        query: 'SELECT channel, offer, avg(fpd15) AS fpd15_rate FROM applications GROUP BY ALL',
        statementId: `${m.messageId}-st`,
      },
    },
  ],
});

app.post('/api/genie/default/messages', (req, res) => {
  const body = req.body as { content?: string; conversationId?: string };
  const conversationId = body.conversationId ?? `mock-conv-${++conversationSeq}`;
  const list = conversations.get(conversationId) ?? [];
  const message = {
    messageId: `mock-msg-${list.length + 1}`,
    content: String(body.content ?? ''),
    answer: 'Mock Genie answer: Offer B has the highest FPD15 in this state, so its p_best is lowest.',
  };
  const start = { type: 'message_start', conversationId, messageId: message.messageId, spaceId: MOCK_SPACE };
  // Test modes keyed off the question: `[error]` -> the plugin's SSE error event, `[slow]` -> a 75 s answer.
  if (message.content.includes('[error]')) {
    sse(res, [
      start,
      { type: 'status', status: 'ASKING_AI' },
      { type: 'error', error: 'Mock Genie error: warehouse is unavailable' },
    ]);
    return;
  }
  conversations.set(conversationId, [...list, message]);
  const finish = [
    { type: 'status', status: 'COMPLETED' },
    { type: 'message_result', message: resultMessage(conversationId, message) },
    queryResult(message.messageId),
  ];
  if (!message.content.includes('[slow]')) {
    sse(res, [start, { type: 'status', status: 'EXECUTING_QUERY' }, ...finish]);
    return;
  }
  res.writeHead(200, SSE_HEADERS);
  writeEvent(res, start);
  writeEvent(res, { type: 'status', status: 'ASKING_AI' });
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 10_000);
  const done = setTimeout(() => {
    clearInterval(heartbeat);
    finish.forEach((event) => writeEvent(res, event));
    res.end();
  }, 75_000);
  res.on('close', () => {
    clearInterval(heartbeat);
    clearTimeout(done);
  });
});

app.get('/api/genie/default/conversations/:conversationId', (req, res) => {
  const conversationId = String(req.params.conversationId);
  const list = conversations.get(conversationId) ?? [];
  sse(res, [
    ...list.map((m) => ({ type: 'message_result', message: resultMessage(conversationId, m) })),
    { type: 'history_info', conversationId, spaceId: MOCK_SPACE, nextPageToken: null, loadedCount: list.length },
    ...list.map((m) => queryResult(m.messageId)),
  ]);
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not mocked', code: 'NOT_MOCKED' });
});

app.get('/us_states.geojson', (_req, res) => {
  const real = path.join(dist, 'us_states.geojson');
  const useFixture = process.env.MOCK_US_FIXTURE === '1' || !existsSync(real);
  res.sendFile(useFixture ? path.join(root, 'tests/fixtures/us_states.sample.geojson') : real);
});
app.use(express.static(dist));
app.use((_req, res) => {
  res.sendFile(path.join(dist, 'index.html'));
});

const port = Number(process.env.MOCK_PORT ?? 8123);
app.listen(port, () => {
  console.info(`mock API + client/dist on http://localhost:${port}`);
});
