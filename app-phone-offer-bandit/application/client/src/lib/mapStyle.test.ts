import { describe, expect, it } from 'vitest';
import type { OfferSplitRow, WinnerRow } from '../../../shared/api-types';
import { AMBER, INK, badgeHtml, reviewStatus, stateStyle, tooltipHtml } from './mapStyle';

const TODAY = '2026-12-08';
const winner: WinnerRow = { state_code: 'JAL', winning_offer: 'C', p_best: 0.62 };

function row(overrides: Partial<OfferSplitRow> = {}): OfferSplitRow {
  return {
    country_code: 'MX',
    state_code: 'JAL',
    pct_a: 34,
    pct_b: 33,
    pct_c: 33,
    paused_b: false,
    paused_c: false,
    split_set_by: 'seed',
    split_set_at: '2026-12-01T00:00:00.000Z',
    last_action: 'none',
    last_action_by: null,
    last_action_at: null,
    revisit_on: null,
    ...overrides,
  };
}

describe('stateStyle', () => {
  it('fills with the winning offer color at p_best opacity', () => {
    const style = stateStyle(winner, row(), TODAY, false);
    expect(style.fillColor).toBe('#0E9F8E');
    expect(style.fillOpacity).toBeCloseTo(0.62);
    expect(style.dashArray).toBeUndefined();
  });

  it('keeps weak winners visible but faded', () => {
    expect(stateStyle({ ...winner, p_best: 0.1 }, row(), TODAY, false).fillOpacity).toBe(0.25);
  });

  it('draws a solid ink outline for approved and dashed for deferred, amber once due', () => {
    expect(stateStyle(winner, row({ last_action: 'approved' }), TODAY, false)).toMatchObject({
      color: INK,
      dashArray: undefined,
    });
    expect(stateStyle(winner, row({ last_action: 'deferred', revisit_on: '2027-01-05' }), TODAY, false)).toMatchObject({
      color: INK,
      dashArray: '6 5',
    });
    expect(stateStyle(winner, row({ last_action: 'deferred', revisit_on: TODAY }), TODAY, false)).toMatchObject({
      color: AMBER,
      dashArray: '6 5',
    });
  });

  it('gives rejected states no status outline', () => {
    expect(stateStyle(winner, row({ last_action: 'rejected' }), TODAY, false)).toMatchObject({
      color: '#FFFFFF',
      weight: 1,
    });
  });
});

describe('badges and tooltips', () => {
  it('shows ✓, ◷ (amber when due) and ⏸ badges', () => {
    expect(badgeHtml(row({ last_action: 'approved' }), TODAY)).toContain('✓');
    expect(badgeHtml(row({ last_action: 'deferred', revisit_on: '2027-01-05' }), TODAY)).toContain(
      'map-badge--deferred'
    );
    expect(badgeHtml(row({ last_action: 'deferred', revisit_on: '2026-12-01' }), TODAY)).toContain('map-badge--due');
    expect(badgeHtml(row({ paused_b: true, pct_a: 51, pct_b: 0, pct_c: 49 }), TODAY)).toContain('Paused: B');
    expect(badgeHtml(row(), TODAY)).toBeNull();
  });

  it('puts the revisit date and paused offers in the tooltip, escaping names', () => {
    const html = tooltipHtml(
      '<Jalisco>',
      winner,
      row({ last_action: 'deferred', revisit_on: '2027-01-05', paused_c: true, pct_b: 49, pct_c: 0, pct_a: 51 }),
      TODAY
    );
    expect(html).toContain('&#60;Jalisco&#62;');
    expect(html).toContain('Revisit 5 Jan 2027');
    expect(html).toContain('Paused: Offer C');
    expect(reviewStatus(undefined, TODAY)).toBe('none');
  });
});
