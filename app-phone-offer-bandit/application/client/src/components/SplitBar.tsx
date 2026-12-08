import { OFFERS, formatSplit, type Split } from '../../../shared/offers';

interface Props {
  label: string;
  split: Split | null;
  hint?: string;
  emphasis?: boolean;
}

/** Stacked A/B/C bar plus the "34 / 33 / 33" figures. */
export function SplitBar({ label, split, hint, emphasis }: Props) {
  return (
    <div className={`split-row${emphasis ? ' split-row--emphasis' : ''}`}>
      <div className="split-row__head">
        <span className="split-row__label">{label}</span>
        <span className="split-row__value">{split ? formatSplit(split) : '-'}</span>
      </div>
      <div className="split-bar" role="img" aria-label={split ? `${label}: ${formatSplit(split)}` : `${label}: none`}>
        {split ? (
          OFFERS.map((o) =>
            split[o.key] > 0 ? (
              <span
                key={o.code}
                className="split-bar__seg"
                style={{ width: `${split[o.key]}%`, background: o.color }}
                title={`Offer ${o.code} ${o.name}: ${split[o.key]}%`}
              >
                {split[o.key] >= 9 ? `${o.code} ${split[o.key]}%` : ''}
              </span>
            ) : null
          )
        ) : (
          <span className="split-bar__empty">No recommendation</span>
        )}
      </div>
      {hint && <div className="split-row__hint">{hint}</div>}
    </div>
  );
}
