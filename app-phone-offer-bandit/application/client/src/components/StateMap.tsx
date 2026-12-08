import { useEffect, useRef, useState } from 'react';
import type Leaflet from 'leaflet';
import type { GeoJSON as GeoJsonLayer, LayerGroup, Map as LeafletMap, Path } from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { OfferSplitRow, WinnerRow } from '../../../shared/api-types';
import { featureCentroid, validateStatesGeoJson, type StateFeatureCollection } from '../../../shared/geo';
import { OFFERS } from '../../../shared/offers';
import { COUNTRIES, stateName, type CountryCode } from '../../../shared/states';
import { getJson } from '../api';
import { badgeHtml, stateStyle, tooltipHtml } from '../lib/mapStyle';

interface Props {
  /** Fixed for the component's lifetime: App remounts the map (key = country) to swap GeoJSON and recenter. */
  country: CountryCode;
  winners: Map<string, WinnerRow>;
  splits: Map<string, OfferSplitRow>;
  today: string;
  selected: string | null;
  onSelect: (stateCode: string) => void;
}

type LoadState = { status: 'loading' } | { status: 'ready' } | { status: 'error'; message: string };

export function StateMap({ country, winners, splits, today, selected, onSelect }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const leaflet = useRef<typeof Leaflet | null>(null);
  const map = useRef<LeafletMap | null>(null);
  const states = useRef<GeoJsonLayer | null>(null);
  const badges = useRef<LayerGroup | null>(null);
  const names = useRef(new Map<string, string>());
  const centroids = useRef(new Map<string, [number, number]>());
  // Latest props for Leaflet callbacks, which are bound once.
  const latest = useRef({ winners, splits, today, onSelect });
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });

  useEffect(() => {
    latest.current = { winners, splits, today, onSelect };
  });

  // Build the map once per country: Leaflet is imported lazily (as in the reference app) with the GeoJSON in parallel.
  useEffect(() => {
    let disposed = false;
    let resize: ResizeObserver | undefined;
    const info = COUNTRIES[country];
    const file = info.geojsonPath.replace(/^\//, '');
    Promise.all([import('leaflet'), getJson<StateFeatureCollection>(info.geojsonPath)])
      .then(([module, geojson]) => {
        if (disposed || !container.current) return;
        const issues = validateStatesGeoJson(geojson);
        if (issues.length) throw new Error(`${file}: ${issues.slice(0, 3).join('; ')}`);
        const L = module.default;
        leaflet.current = L;
        // Fractional zoom so fitBounds frames each country tightly (the contiguous 48 at zoom 4 look small).
        const m = L.map(container.current, {
          zoomControl: true,
          minZoom: info.minZoom,
          maxZoom: 10,
          zoomSnap: 0.25,
        }).setView(info.center, info.zoom);
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
          maxZoom: 19,
          attribution: '© OpenStreetMap contributors',
        }).addTo(m);

        for (const f of geojson.features) {
          const code = f.properties.state_code;
          names.current.set(code, f.properties.state_name ?? stateName(country, code));
          const c = featureCentroid(f.geometry);
          if (c) centroids.current.set(code, c);
        }

        const layer = L.geoJSON(geojson as unknown as Parameters<typeof L.geoJSON>[0], {
          onEachFeature: (feature, l) => {
            const code = String((feature.properties as { state_code: string }).state_code);
            l.on('click', () => latest.current.onSelect(code));
            l.bindTooltip(
              () => {
                const { winners: w, splits: s, today: t } = latest.current;
                return tooltipHtml(names.current.get(code) ?? code, w.get(code), s.get(code), t);
              },
              { sticky: true, direction: 'top', className: 'state-tooltip' }
            );
          },
        }).addTo(m);
        states.current = layer;
        badges.current = L.layerGroup().addTo(m);
        // Fixed bounds rather than the layer's: for the US they fit the contiguous 48 (Alaska's Aleutians
        // cross the antimeridian), and Alaska and Hawaii stay reachable by panning.
        m.fitBounds(info.fitBounds, { padding: [16, 16] });
        map.current = m;
        // Keep tiles and bounds correct when the panel, dock or window changes the container size.
        resize = new ResizeObserver(() => m.invalidateSize());
        resize.observe(container.current);
        setLoad({ status: 'ready' });
      })
      .catch((error: unknown) => {
        if (disposed) return;
        const message =
          error instanceof Error && /404/.test(error.message)
            ? `client/public/${file} was not found.`
            : error instanceof Error
              ? error.message
              : 'Map failed to load';
        setLoad({ status: 'error', message });
      });
    return () => {
      disposed = true;
      resize?.disconnect();
      map.current?.remove();
      map.current = null;
    };
  }, [country]);

  // Restyle and redraw badges whenever data, status or selection changes.
  useEffect(() => {
    const L = leaflet.current;
    if (load.status !== 'ready' || !L || !states.current || !badges.current) return;
    states.current.eachLayer((l) => {
      const feature = (l as Path & { feature?: { properties: { state_code: string } } }).feature;
      const code = feature?.properties.state_code;
      if (!code) return;
      const path = l as Path;
      path.setStyle(stateStyle(winners.get(code), splits.get(code), today, code === selected));
      if (code === selected) path.bringToFront();
    });
    badges.current.clearLayers();
    for (const [code, centroid] of centroids.current) {
      const html = badgeHtml(splits.get(code), today);
      if (!html) continue;
      L.marker(centroid, {
        icon: L.divIcon({ className: 'map-badge-icon', html, iconSize: [44, 20], iconAnchor: [22, 10] }),
        interactive: false,
        keyboard: false,
      }).addTo(badges.current);
    }
  }, [load, winners, splits, today, selected]);

  return (
    <div className="map-panel">
      <div
        ref={container}
        className="map-canvas"
        aria-label={`Map of the states of ${COUNTRIES[country].nameInText}, colored by winning offer`}
      />
      {load.status === 'loading' && <div className="map-overlay">Loading map…</div>}
      {load.status === 'error' && (
        <div className="map-overlay map-overlay--error">
          <strong>Map unavailable</strong>
          <span>{load.message}</span>
        </div>
      )}
      <div className="map-legend" aria-label="Legend">
        <div className="legend-row">
          {OFFERS.map((o) => (
            <span key={o.code} className="legend-item">
              <i className="legend-swatch" style={{ background: o.color }} />
              <b>{o.code}</b> {o.name}
            </span>
          ))}
        </div>
        <div className="legend-row legend-row--muted">
          <span>Opacity = p_best</span>
          <span>
            <span className="map-badge map-badge--approved">✓</span> approved
          </span>
          <span>
            <span className="map-badge map-badge--deferred">◷</span> deferred
          </span>
          <span>
            <span className="map-badge map-badge--due">◷</span> due
          </span>
          <span>
            <span className="map-badge map-badge--paused">⏸</span> offer paused
          </span>
        </div>
      </div>
    </div>
  );
}
