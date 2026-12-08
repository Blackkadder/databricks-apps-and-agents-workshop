import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { featureCentroid, validateStatesGeoJson, type StateFeatureCollection } from './geo';
import { isStateCode } from './states';

// Throwaway fixtures. The real files are client/public/{mx,us}_states.geojson (owned by the notebooks workstream).
const load = (name: string) =>
  JSON.parse(readFileSync(path.resolve(__dirname, `../tests/fixtures/${name}`), 'utf8')) as StateFeatureCollection;
const fixture = load('mx_states.sample.geojson');
const usFixture = load('us_states.sample.geojson');

describe('featureCentroid', () => {
  it('returns [lat, lng] for a polygon', () => {
    expect(featureCentroid(fixture.features[0].geometry)).toEqual([20.5, -103.5]);
  });

  it('uses the largest part of a multipolygon so badges stay on the mainland', () => {
    expect(featureCentroid(fixture.features[2].geometry)).toEqual([26, -111]);
  });

  it('returns null for unsupported geometry', () => {
    expect(featureCentroid({ type: 'Point', coordinates: [0, 0] })).toBeNull();
  });
});

describe('validateStatesGeoJson', () => {
  it('accepts features with properties.state_code that join to the known state codes', () => {
    expect(validateStatesGeoJson(fixture)).toEqual([]);
    expect(fixture.features.every((f) => isStateCode('MX', f.properties.state_code))).toBe(true);
  });

  it('accepts the US fixture, whose USPS codes join the US list and not the MX one', () => {
    expect(validateStatesGeoJson(usFixture)).toEqual([]);
    expect(usFixture.features.every((f) => isStateCode('US', f.properties.state_code))).toBe(true);
    expect(usFixture.features.some((f) => isStateCode('MX', f.properties.state_code))).toBe(false);
  });

  it('puts Alaska and Hawaii badges at their real positions', () => {
    const byCode = new Map(usFixture.features.map((f) => [f.properties.state_code, f.geometry]));
    const ak = featureCentroid(byCode.get('AK') as StateFeatureCollection['features'][number]['geometry']);
    const hi = featureCentroid(byCode.get('HI') as StateFeatureCollection['features'][number]['geometry']);
    expect(ak?.[0]).toBeGreaterThan(54);
    expect(ak?.[1]).toBeLessThan(-141);
    expect(hi?.[0]).toBeLessThan(23);
    expect(hi?.[1]).toBeLessThan(-154);
  });

  it('reports missing state codes and bad shapes', () => {
    expect(validateStatesGeoJson({ type: 'Feature' })).toEqual(['expected a GeoJSON FeatureCollection']);
    expect(
      validateStatesGeoJson({ type: 'FeatureCollection', features: [{ properties: {}, geometry: { type: 'Point' } }] })
    ).toHaveLength(2);
  });
});
