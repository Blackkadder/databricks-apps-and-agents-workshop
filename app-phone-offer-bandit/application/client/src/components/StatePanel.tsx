import { useState } from 'react';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Spinner,
  Textarea,
} from '@databricks/appkit-ui/react';
import { CalendarClock, Check, ChevronDown, Pause, Play, RefreshCw, X } from 'lucide-react';
import type { DecisionsResponse, OfferSplitRow, StateMetricsResponse } from '../../../shared/api-types';
import {
  MAX_REASON_LENGTH,
  OFFERS,
  addDays,
  effectiveRecommendation,
  formatSplit,
  pauseOffer,
  pausedOffers,
  resumeOffer,
  type OfferInfo,
  type PausableOffer,
  type Split,
} from '../../../shared/offers';
import { COUNTRIES, stateName, type CountryCode } from '../../../shared/states';
import { ApiError, errorMessage, postDecision, splitUrl, type DecisionBody } from '../api';
import { useJson } from '../hooks/useJson';
import { fmtDate, fmtDateTime, fmtInt, fmtMoney, fmtPct, fmtProb } from '../lib/format';
import { reviewStatus, type ReviewStatus } from '../lib/mapStyle';
import { SplitBar } from './SplitBar';

interface Props {
  country: CountryCode;
  stateCode: string;
  split: OfferSplitRow | undefined;
  today: string;
  metrics: StateMetricsResponse | null;
  metricsLoading: boolean;
  metricsError: string | null;
  refresh: number;
  onDecided: (row: OfferSplitRow) => void;
  onRefresh: () => void;
  onClose: () => void;
}

type Notice = { kind: 'success' | 'warning' | 'error'; text: string; stale?: boolean } | null;
type ToggleIntent = { action: 'paused' | 'resumed'; offer: PausableOffer } | null;

const STATUS_LABEL: Record<ReviewStatus, string> = {
  none: 'Needs review',
  approved: 'Approved',
  rejected: 'Rejected',
  deferred: 'Deferred',
  due: 'Due for review',
  paused: 'Offer paused',
  resumed: 'Offer resumed',
};

const ACTION_LABEL: Record<string, string> = {
  approved: 'Approved',
  rejected: 'Rejected',
  deferred: 'Deferred',
  paused: 'Paused',
  resumed: 'Resumed',
};

function joinOffers(codes: string[]): string {
  return codes.length > 1 ? `${codes.slice(0, -1).join(', ')} and ${codes[codes.length - 1]}` : (codes[0] ?? '');
}

export function StatePanel(props: Props) {
  const {
    country,
    stateCode,
    split,
    today,
    metrics,
    metricsLoading,
    metricsError,
    refresh,
    onDecided,
    onRefresh,
    onClose,
  } = props;
  const name = stateName(country, stateCode);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [deferOpen, setDeferOpen] = useState(false);
  const [deferDate, setDeferDate] = useState(() => addDays(today, 14));
  const [toggle, setToggle] = useState<ToggleIntent>(null);
  const [toggleReason, setToggleReason] = useState('');
  const [localRefresh, setLocalRefresh] = useState(0);
  const decisions = useJson<DecisionsResponse>(`${splitUrl(country, stateCode)}/decisions`, refresh + localRefresh);

  const forThisState = metrics?.country_code === country && metrics.state_code === stateCode ? metrics : null;
  const live: Split | null = split ? { a: split.pct_a, b: split.pct_b, c: split.pct_c } : null;
  const paused = { b: split?.paused_b ?? false, c: split?.paused_c ?? false };
  const pausedList = pausedOffers(paused);
  const rec = effectiveRecommendation(forThisState?.rawRecommendation ?? null, paused);
  const status = reviewStatus(split, today);
  const trimmed = reason.trim();
  const metricByOffer = new Map((forThisState?.metrics ?? []).map((m) => [m.offer, m]));

  async function submit(body: DecisionBody, label: string) {
    setBusy(label);
    setNotice(null);
    try {
      const result = await postDecision(country, stateCode, body);
      onDecided(result.state);
      setLocalRefresh((n) => n + 1);
      setReason('');
      const after = formatSplit({ a: result.state.pct_a, b: result.state.pct_b, c: result.state.pct_c });
      setNotice(
        result.delta === 'ok'
          ? { kind: 'success', text: `${ACTION_LABEL[body.action]}. Live split is ${after}.` }
          : {
              kind: 'warning',
              text: `${ACTION_LABEL[body.action]} and saved to Lakebase (live split ${after}), but the Delta audit log write failed. Check the app logs.`,
            }
      );
      return true;
    } catch (error) {
      const stale = error instanceof ApiError && error.status === 409;
      setNotice({ kind: 'error', text: errorMessage(error), stale });
      return false;
    } finally {
      setBusy(null);
    }
  }

  function review(action: 'approved' | 'rejected' | 'deferred') {
    if (!rec || !forThisState?.runTs) return;
    const base = { source_run_ts: forThisState.runTs, rec };
    if (action === 'approved') void submit({ action, ...base, ...(trimmed ? { reason: trimmed } : {}) }, action);
    if (action === 'rejected') void submit({ action, ...base, reason: trimmed }, action);
    if (action === 'deferred') {
      void submit({ action, ...base, reason: trimmed, revisit_on: deferDate }, action).then((ok) => {
        if (ok) setDeferOpen(false);
      });
    }
  }

  function openToggle(offer: OfferInfo) {
    const code = offer.code as PausableOffer;
    setToggle({ action: paused[offer.key as 'b' | 'c'] ? 'resumed' : 'paused', offer: code });
    setToggleReason(reason);
  }

  async function confirmToggle() {
    if (!toggle) return;
    const ok = await submit({ action: toggle.action, offer: toggle.offer, reason: toggleReason.trim() }, toggle.action);
    if (ok) setToggle(null);
  }

  const togglePreview = (() => {
    if (!toggle || !live) return null;
    const key = toggle.offer.toLowerCase() as 'b' | 'c';
    if (toggle.action === 'paused') {
      const next = pauseOffer(live, toggle.offer);
      const receivers = OFFERS.filter((o) => o.key !== key && live[o.key] > 0).map((o) => o.code);
      return {
        title: `Pause Offer ${toggle.offer} in ${name}?`,
        body: `Its ${live[key]}% will move to ${joinOffers(receivers)}.`,
        next,
      };
    }
    const next = resumeOffer(forThisState?.rawRecommendation ?? null, toggle.offer, paused);
    return {
      title: `Resume Offer ${toggle.offer} in ${name}?`,
      body: forThisState?.rawRecommendation
        ? 'The split resets to the latest bandit recommendation (other paused offers stay at 0%).'
        : 'No bandit run yet, so the split resets to the 34 / 33 / 33 baseline.',
      next,
    };
  })();

  return (
    <aside className="panel" aria-label={`${name} details`}>
      <header className="panel__header">
        <div>
          <div className="panel__eyebrow">
            {stateCode} · {COUNTRIES[country].name}
          </div>
          <h2 className="panel__title">{name}</h2>
        </div>
        <div className="panel__header-right">
          <span className={`status-chip status-chip--${status}`}>
            <i />
            {STATUS_LABEL[status]}
            {(status === 'deferred' || status === 'due') && split?.revisit_on ? ` · ${fmtDate(split.revisit_on)}` : ''}
          </span>
          <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close panel">
            <X />
          </Button>
        </div>
      </header>

      <section className="panel__section">
        <div className="section-title">
          <span>Offer performance</span>
          <span className="section-meta">
            {forThisState?.runTs ? `Run ${fmtDateTime(forThisState.runTs, country)}` : metricsLoading ? 'Loading…' : ''}
          </span>
        </div>
        {metricsError && <div className="inline-error">Could not load metrics: {metricsError}</div>}
        <table className="metrics">
          <thead>
            <tr>
              <th>Offer</th>
              <th>Take</th>
              <th>FPD15</th>
              <th>VGM/app</th>
              <th>p_best</th>
              <th aria-label="Pause or resume" />
            </tr>
          </thead>
          <tbody>
            {OFFERS.map((o) => {
              const m = metricByOffer.get(o.code);
              const isPaused = o.key !== 'a' && paused[o.key];
              return (
                <tr key={o.code} className={`${m?.is_winner ? 'is-winner' : ''}${isPaused ? ' is-paused' : ''}`}>
                  <td>
                    <span className="offer-cell" title={`${o.name} (${o.change}) · ${fmtInt(m?.n_apps)} applications`}>
                      <i className="offer-dot" style={{ background: o.color }} />
                      <b>{o.code}</b>
                    </span>
                  </td>
                  <td>{fmtPct(m?.take_rate)}</td>
                  <td>{fmtPct(m?.fpd15_rate)}</td>
                  <td>{fmtMoney(m?.vgm_per_app, country)}</td>
                  <td>
                    {fmtProb(m?.p_best)}
                    {m?.is_winner && <span className="winner-tag">best</span>}
                  </td>
                  <td className="toggle-cell">
                    {o.pausable ? (
                      <Button
                        variant={isPaused ? 'default' : 'outline'}
                        size="sm"
                        className="toggle-btn"
                        disabled={!split || busy !== null}
                        onClick={() => openToggle(o)}
                        aria-label={`${isPaused ? 'Resume' : 'Pause'} Offer ${o.code}`}
                      >
                        {isPaused ? <Play /> : <Pause />}
                        {isPaused ? 'Resume' : 'Pause'}
                      </Button>
                    ) : (
                      <span className="control-tag" title="Offer A is the control and always stays on">
                        Control
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section className="panel__section">
        <SplitBar
          label="Current split"
          split={live}
          hint={
            split
              ? `Set by ${split.split_set_by} · ${fmtDateTime(split.split_set_at, country)}${
                  pausedList.length ? ` · Paused: ${pausedList.join(', ')}` : ''
                }`
              : undefined
          }
        />
        <SplitBar
          label="Recommended"
          split={rec}
          emphasis
          hint={
            rec
              ? pausedList.length
                ? `Paused offer${pausedList.length > 1 ? 's' : ''} ${pausedList.join(', ')} removed, rest rescaled to 100`
                : 'From the latest bandit run'
              : metricsLoading
                ? 'Loading…'
                : 'No bandit run for this state yet'
          }
        />
      </section>

      <section className="panel__section">
        <label className="field-label" htmlFor="decision-reason">
          Reason <span className="field-hint">required for Reject, Defer, Pause and Resume</span>
        </label>
        <Textarea
          id="decision-reason"
          value={reason}
          maxLength={MAX_REASON_LENGTH}
          onChange={(e) => setReason(e.target.value)}
          placeholder="e.g. Holiday volume skews take rate"
          rows={2}
        />
        <div className="actions">
          <Button onClick={() => review('approved')} disabled={!rec || busy !== null}>
            {busy === 'approved' ? <Spinner /> : <Check />}
            Approve
          </Button>
          <Button variant="outline" onClick={() => review('rejected')} disabled={!rec || !trimmed || busy !== null}>
            {busy === 'rejected' ? <Spinner /> : <X />}
            Reject
          </Button>
          <Popover open={deferOpen} onOpenChange={setDeferOpen}>
            <PopoverTrigger asChild>
              <Button variant="outline" disabled={!rec || busy !== null}>
                <CalendarClock />
                Defer
                <ChevronDown />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="defer-popover">
              <label className="field-label" htmlFor="defer-date">
                Revisit on
              </label>
              <input
                id="defer-date"
                type="date"
                className="date-input"
                value={deferDate}
                min={addDays(today, 1)}
                onChange={(e) => setDeferDate(e.target.value)}
              />
              {!trimmed && <div className="field-hint">Add a reason in the panel first.</div>}
              <Button
                className="w-full"
                onClick={() => review('deferred')}
                disabled={!trimmed || !deferDate || deferDate <= today || busy !== null}
              >
                {busy === 'deferred' ? <Spinner /> : <CalendarClock />}
                Defer to {fmtDate(deferDate)}
              </Button>
            </PopoverContent>
          </Popover>
        </div>
        {notice && (
          <div className={`notice notice--${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
            <span>{notice.text}</span>
            {notice.stale && (
              <Button size="sm" variant="outline" onClick={onRefresh}>
                <RefreshCw />
                Refresh
              </Button>
            )}
          </div>
        )}
      </section>

      <section className="panel__section panel__section--history">
        <div className="section-title">
          <span>Recent decisions</span>
          <span className="section-meta">Delta decision_log</span>
        </div>
        {decisions.error && <div className="inline-error">Could not load history: {decisions.error}</div>}
        {!decisions.error && decisions.data?.decisions.length === 0 && (
          <div className="empty-note">No decisions recorded for {name} yet.</div>
        )}
        <ol className="history">
          {(decisions.data?.decisions ?? []).map((d) => (
            <li key={d.decision_id} className="history__item">
              <div className="history__top">
                <span className={`action-chip action-chip--${d.action}`}>
                  {ACTION_LABEL[d.action] ?? d.action}
                  {d.offer ? ` ${d.offer}` : ''}
                </span>
                {d.pct_a !== null && d.pct_b !== null && d.pct_c !== null && (
                  <span className="history__split">{formatSplit({ a: d.pct_a, b: d.pct_b, c: d.pct_c })}</span>
                )}
                {d.revisit_on && <span className="history__split">until {fmtDate(d.revisit_on)}</span>}
              </div>
              {d.reason && <div className="history__reason">“{d.reason}”</div>}
              <div className="history__meta">
                {d.decided_by} · {fmtDateTime(d.decided_at, country)}
              </div>
            </li>
          ))}
        </ol>
      </section>

      <AlertDialog open={toggle !== null} onOpenChange={(open) => !open && setToggle(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{togglePreview?.title}</AlertDialogTitle>
            <AlertDialogDescription>{togglePreview?.body}</AlertDialogDescription>
          </AlertDialogHeader>
          {togglePreview && live && (
            <div className="dialog-splits">
              <SplitBar label="Now" split={live} />
              <SplitBar label="After" split={togglePreview.next} emphasis />
            </div>
          )}
          <label className="field-label" htmlFor="toggle-reason">
            Reason <span className="field-hint">required</span>
          </label>
          <Textarea
            id="toggle-reason"
            value={toggleReason}
            maxLength={MAX_REASON_LENGTH}
            onChange={(e) => setToggleReason(e.target.value)}
            placeholder={toggle?.action === 'paused' ? 'e.g. B FPD15 too high on Kiosk' : 'e.g. Kiosk KYC fix shipped'}
            rows={2}
          />
          {notice?.kind === 'error' && toggle && <div className="inline-error">{notice.text}</div>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy !== null}>Cancel</AlertDialogCancel>
            <Button
              variant={toggle?.action === 'paused' ? 'destructive' : 'default'}
              disabled={!toggleReason.trim() || busy !== null}
              onClick={() => void confirmToggle()}
            >
              {busy === toggle?.action ? <Spinner /> : toggle?.action === 'paused' ? <Pause /> : <Play />}
              {toggle?.action === 'paused' ? `Pause Offer ${toggle.offer}` : `Resume Offer ${toggle?.offer ?? ''}`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  );
}
