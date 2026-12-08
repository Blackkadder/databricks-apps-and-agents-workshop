import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { MapPinned, RefreshCw } from 'lucide-react';
import type {
  OfferSplitRow,
  SplitListResponse,
  StateMetricsResponse,
  WinnerRow,
  WinnersResponse,
} from '../../shared/api-types';
import type { AppConfigResponse } from '../../shared/genie';
import { rankOffers, todayIn } from '../../shared/offers';
import { COUNTRIES, COUNTRY_CODES, parseCountry, stateName, type CountryCode } from '../../shared/states';
import { splitUrl, stateMetricsUrl, winnersUrl } from './api';
import { GeniePanel } from './components/GeniePanel';
import { RunBanditButton } from './components/RunBanditButton';
import { StateMap } from './components/StateMap';
import { StatePanel } from './components/StatePanel';
import { useJson } from './hooks/useJson';
import { fmtDateTime } from './lib/format';

const placeholderState = (country: CountryCode) =>
  `${stateName(country, country === 'US' ? 'TX' : 'JAL')}, ${COUNTRIES[country].name}`;

const later = (x: string | null, y: string | null) => (x ?? '') >= (y ?? '');

const countryFromUrl = (): CountryCode => parseCountry(new URLSearchParams(window.location.search).get('country'));

export default function App() {
  const [country, setCountry] = useState<CountryCode>(countryFromUrl);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  // Rows returned by decisions, shown immediately while the list refetches. Keyed `${country}:${state}`.
  const [overrides, setOverrides] = useState<Record<string, OfferSplitRow>>({});
  const info = COUNTRIES[country];

  /** Switching country closes the panel; the Genie prefill resets because the suggestion goes away. */
  const applyCountry = useCallback((next: CountryCode) => {
    setCountry(next);
    setSelected(null);
  }, []);

  const switchCountry = useCallback(
    (next: CountryCode) => {
      if (next === country) return;
      const url = new URL(window.location.href);
      url.searchParams.set('country', next);
      window.history.pushState({ country: next }, '', url);
      applyCountry(next);
    },
    [country, applyCountry]
  );

  // Back / forward between countries, and normalise a missing or invalid ?country= in the URL.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('country') !== country) {
      url.searchParams.set('country', country);
      window.history.replaceState({ country }, '', url);
    }
    const onPop = () => applyCountry(countryFromUrl());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [country, applyCountry]);

  // Static per deployment: workspace host + Genie space id for the "Open in Genie" link.
  const appConfig = useJson<AppConfigResponse>('/api/app-config');
  const winners = useJson<WinnersResponse>(winnersUrl(country), refresh);
  const splitList = useJson<SplitListResponse>(splitUrl(country), refresh);
  const metrics = useJson<StateMetricsResponse>(selected ? stateMetricsUrl(country, selected) : null, refresh);

  // useJson keeps the previous response while refetching; never show the other country's data.
  const winnersData = winners.data?.country_code === country ? winners.data : null;
  const splitData = splitList.data?.country_code === country ? splitList.data : null;
  const today = splitData?.today ?? todayIn(info.timeZone);

  const winnerMap = useMemo(
    () => new Map<string, WinnerRow>((winnersData?.winners ?? []).map((w) => [w.state_code, w])),
    [winnersData]
  );
  const splitMap = useMemo(() => {
    const map = new Map<string, OfferSplitRow>((splitData?.states ?? []).map((s) => [s.state_code, s]));
    for (const row of Object.values(overrides)) {
      if (row.country_code !== country) continue;
      const fetched = map.get(row.state_code);
      if (!fetched || later(row.last_action_at, fetched.last_action_at)) map.set(row.state_code, row);
    }
    return map;
  }, [splitData, overrides, country]);

  const metricsForSelected =
    metrics.data?.country_code === country && metrics.data.state_code === selected ? metrics.data : null;
  const suggestion = useMemo(() => {
    if (!selected || !metricsForSelected?.metrics.length) return null;
    const { loser } = rankOffers(metricsForSelected.metrics);
    return loser ? `Why is Offer ${loser} losing in ${stateName(country, selected)}, ${info.name}?` : null;
  }, [selected, metricsForSelected, country, info.name]);

  const reload = useCallback(() => setRefresh((n) => n + 1), []);
  const onDecided = useCallback(
    (row: OfferSplitRow) => {
      setOverrides((prev) => ({ ...prev, [`${row.country_code}:${row.state_code}`]: row }));
      reload();
    },
    [reload]
  );

  const reviewed = [...splitMap.values()].filter((s) => s.last_action !== 'none').length;
  const stateCount = info.states.length;
  const loadError = winners.error ?? splitList.error;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand__mark" aria-hidden>
            <MapPinned />
          </span>
          <div>
            <div className="brand__title">
              Phone Offer Bandit <span>· {country}</span>
            </div>
            <div className="brand__sub">Credit &amp; risk · offer split review</div>
          </div>
        </div>
        <div className="country-switch" role="group" aria-label="Country">
          {COUNTRY_CODES.map((code) => (
            <button
              key={code}
              type="button"
              className={`country-switch__btn${code === country ? ' is-active' : ''}`}
              aria-pressed={code === country}
              title={COUNTRIES[code].name}
              onClick={() => switchCountry(code)}
            >
              {code}
            </button>
          ))}
        </div>
        <div className="topbar__stats">
          <div className="stat">
            <span className="stat__label">Last bandit run</span>
            <span className="stat__value">
              {winnersData?.runTs ? fmtDateTime(winnersData.runTs, country) : winners.loading ? '…' : 'None yet'}
            </span>
          </div>
          <div className="stat">
            <span className="stat__label">States reviewed</span>
            <span className="stat__value">
              {splitData ? `${reviewed} / ${stateCount}` : splitList.loading ? '…' : '-'}
            </span>
          </div>
        </div>
        <div className="topbar__actions">
          <Button variant="ghost" size="icon-sm" onClick={reload} aria-label="Refresh data" title="Refresh data">
            <RefreshCw />
          </Button>
          <RunBanditButton onFinished={reload} />
        </div>
      </header>

      {loadError && (
        <div className="banner banner--error" role="alert">
          {loadError}
          <Button size="sm" variant="outline" onClick={reload}>
            Retry
          </Button>
        </div>
      )}

      <main className={`workspace${selected ? ' workspace--with-panel' : ''}`}>
        <StateMap
          key={country}
          country={country}
          winners={winnerMap}
          splits={splitMap}
          today={today}
          selected={selected}
          onSelect={setSelected}
        />
        {selected ? (
          <StatePanel
            key={`${country}:${selected}`}
            country={country}
            stateCode={selected}
            split={splitMap.get(selected)}
            today={today}
            metrics={metricsForSelected}
            metricsLoading={metrics.loading}
            metricsError={metrics.error}
            refresh={refresh}
            onDecided={onDecided}
            onRefresh={reload}
            onClose={() => setSelected(null)}
          />
        ) : (
          <aside className="panel panel--empty">
            <h2>Select a state</h2>
            <p>
              Click a state of {info.nameInText} on the map to see offer performance, the live split from Lakebase and
              the bandit&apos;s recommended split. Approve, reject or defer the recommendation, or pause Offer B or C.
            </p>
            {!winners.loading && !winnersData?.runTs && (
              <p className="panel__note">No bandit results yet. Use Run now to score the offers.</p>
            )}
          </aside>
        )}
      </main>

      <GeniePanel
        linkConfig={appConfig.data}
        suggestion={suggestion}
        resetKey={country}
        placeholder={`Why is Offer B losing in ${placeholderState(country)}?`}
      />
    </div>
  );
}
