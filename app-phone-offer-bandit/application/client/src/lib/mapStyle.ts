import type { OfferSplitRow, WinnerRow } from '../../../shared/api-types';
import { OFFER_BY_CODE, isDue, pausedOffers } from '../../../shared/offers';
import { escapeHtml, fmtDate, fmtProb } from './format';

export type ReviewStatus = 'approved' | 'deferred' | 'due' | 'rejected' | 'paused' | 'resumed' | 'none';

export const INK = '#0F172A';
export const AMBER = '#D97706';
const NO_DATA_FILL = '#CBD5E1';

export function reviewStatus(split: OfferSplitRow | undefined, today: string): ReviewStatus {
  if (!split) return 'none';
  if (split.last_action === 'deferred') return isDue(split.revisit_on, today) ? 'due' : 'deferred';
  return split.last_action;
}

export interface PathStyle {
  fillColor: string;
  fillOpacity: number;
  color: string;
  weight: number;
  opacity: number;
  dashArray: string | undefined;
}

/** Fill = winning offer, opacity = winner's p_best (weak winners look faded), outline = review status. */
export function stateStyle(
  winner: WinnerRow | undefined,
  split: OfferSplitRow | undefined,
  today: string,
  selected: boolean
): PathStyle {
  const fillColor = winner ? (OFFER_BY_CODE[winner.winning_offer]?.color ?? NO_DATA_FILL) : NO_DATA_FILL;
  const fillOpacity = winner ? Math.min(0.85, Math.max(0.25, winner.p_best)) : 0.35;
  const status = reviewStatus(split, today);
  let style: PathStyle = { fillColor, fillOpacity, color: '#FFFFFF', weight: 1, opacity: 0.9, dashArray: undefined };
  if (status === 'approved') style = { ...style, color: INK, weight: 2.5, opacity: 1 };
  if (status === 'deferred') style = { ...style, color: INK, weight: 2.5, opacity: 1, dashArray: '6 5' };
  if (status === 'due') style = { ...style, color: AMBER, weight: 3, opacity: 1, dashArray: '6 5' };
  if (selected) style = { ...style, color: status === 'due' ? AMBER : INK, weight: 4, opacity: 1 };
  return style;
}

/** Badge markup drawn at the state centroid: ✓ approved, ◷ deferred (amber when due), ⏸ offer paused. */
export function badgeHtml(split: OfferSplitRow | undefined, today: string): string | null {
  if (!split) return null;
  const status = reviewStatus(split, today);
  const parts: string[] = [];
  if (status === 'approved') parts.push('<span class="map-badge map-badge--approved" title="Approved">✓</span>');
  if (status === 'deferred') parts.push('<span class="map-badge map-badge--deferred" title="Deferred">◷</span>');
  if (status === 'due') parts.push('<span class="map-badge map-badge--due" title="Due for review">◷</span>');
  const paused = pausedOffers({ b: split.paused_b, c: split.paused_c });
  if (paused.length) {
    parts.push(`<span class="map-badge map-badge--paused" title="Paused: ${paused.join(', ')}">⏸</span>`);
  }
  return parts.length ? `<div class="map-badges">${parts.join('')}</div>` : null;
}

export function tooltipHtml(
  name: string,
  winner: WinnerRow | undefined,
  split: OfferSplitRow | undefined,
  today: string
): string {
  const lines = [`<strong>${escapeHtml(name)}</strong>`];
  if (winner) {
    const offer = OFFER_BY_CODE[winner.winning_offer];
    lines.push(
      `<span><i class="tip-dot" style="background:${offer?.color ?? NO_DATA_FILL}"></i>Winner: Offer ${escapeHtml(
        winner.winning_offer
      )} ${escapeHtml(offer?.name ?? '')}</span>`,
      `<span>p_best ${fmtProb(winner.p_best)}</span>`
    );
  } else {
    lines.push('<span>No bandit result yet</span>');
  }
  const status = reviewStatus(split, today);
  if (status === 'approved') lines.push('<span>✓ Approved</span>');
  if (status === 'rejected') lines.push('<span>Last recommendation rejected</span>');
  if ((status === 'deferred' || status === 'due') && split?.revisit_on) {
    lines.push(
      `<span class="${status === 'due' ? 'tip-due' : ''}">◷ Revisit ${fmtDate(split.revisit_on)}${
        status === 'due' ? ' · due for review' : ''
      }</span>`
    );
  }
  if (split) {
    const paused = pausedOffers({ b: split.paused_b, c: split.paused_c });
    if (paused.length) lines.push(`<span>⏸ Paused: Offer ${paused.join(', Offer ')}</span>`);
  }
  return `<div class="map-tip">${lines.join('')}</div>`;
}
