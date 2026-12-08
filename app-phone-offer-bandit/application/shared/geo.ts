/**
 * Minimal GeoJSON helpers for the MX states layer (`client/public/mx_states.geojson`).
 * Pure functions so they can be unit-tested without Leaflet or a browser.
 */

/** `[lon, lat]` */
export type Position = number[];

/** Polygon (`Position[][]`) and MultiPolygon (`Position[][][]`) are used; other types are ignored. */
export interface Geometry {
  type: string;
  coordinates?: unknown;
}

export interface StateFeature {
  type: 'Feature';
  properties: { state_code: string; state_name?: string; [key: string]: unknown };
  geometry: Geometry;
}

export interface StateFeatureCollection {
  type: 'FeatureCollection';
  features: StateFeature[];
}

/** Signed area and centroid of a ring (shoelace formula, planar lon/lat). */
function ringStats(ring: Position[]): { area: number; lon: number; lat: number } {
  let area = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x0, y0] = ring[j];
    const [x1, y1] = ring[i];
    const cross = x0 * y1 - x1 * y0;
    area += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
  }
  area /= 2;
  if (area === 0) {
    const n = ring.length || 1;
    return {
      area: 0,
      lon: ring.reduce((s, p) => s + p[0], 0) / n,
      lat: ring.reduce((s, p) => s + p[1], 0) / n,
    };
  }
  return { area, lon: cx / (6 * area), lat: cy / (6 * area) };
}

/**
 * Centroid of the largest polygon's outer ring, as Leaflet `[lat, lng]`.
 * Using the largest part keeps badges on the mainland for states with islands.
 */
export function featureCentroid(geometry: Geometry): [number, number] | null {
  let polygons: Position[][][] = [];
  if (geometry.type === 'Polygon') polygons = [geometry.coordinates as Position[][]];
  else if (geometry.type === 'MultiPolygon') polygons = geometry.coordinates as Position[][][];
  let best: { area: number; lon: number; lat: number } | null = null;
  for (const polygon of polygons) {
    const outer = polygon[0];
    if (!outer?.length) continue;
    const stats = ringStats(outer);
    if (!best || Math.abs(stats.area) > Math.abs(best.area)) best = stats;
  }
  return best ? [best.lat, best.lon] : null;
}

/** Validate the shape the app relies on; returns problems instead of throwing. */
export function validateStatesGeoJson(data: unknown): string[] {
  const issues: string[] = [];
  const fc = data as Partial<StateFeatureCollection> | null;
  if (!fc || fc.type !== 'FeatureCollection' || !Array.isArray(fc.features)) {
    return ['expected a GeoJSON FeatureCollection'];
  }
  fc.features.forEach((f, i) => {
    if (typeof f?.properties?.state_code !== 'string') issues.push(`feature ${i} is missing properties.state_code`);
    if (f?.geometry?.type !== 'Polygon' && f?.geometry?.type !== 'MultiPolygon') {
      issues.push(`feature ${i} geometry must be Polygon or MultiPolygon`);
    }
  });
  return issues;
}
