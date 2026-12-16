import { useTranslation } from 'react-i18next';
import { formatUsd, type AttributionDay } from '../api/attribution';

/** Hand-written SVG stacked bars (no chart library): positive components
 * stack up from the bold zero line, negatives stack down, and each day's
 * net is a diamond. Hover/focus shows the exact figure; the data table is
 * the same information as reachable text. */
const COMPONENTS = [
  { key: 'funding', labelKey: 'pnl.funding', color: '#2FBF9B', value: (d: AttributionDay) => d.funding.usd },
  { key: 'boros', labelKey: 'pnl.boros', color: '#6C7BFF', value: (d: AttributionDay) => d.boros.usdAtTime },
  { key: 'tradingFee', labelKey: 'pnl.tradingFee', color: '#D4B058', value: (d: AttributionDay) => d.tradingFee.usd },
  { key: 'interest', labelKey: 'pnl.interest', color: '#E0655A', value: (d: AttributionDay) => d.interest.usd },
] as const;

export const isZeroDay = (d: AttributionDay): boolean =>
  COMPONENTS.every((c) => c.value(d) === 0) && d.netUsd === 0;

const W = 760;
const H = 280;
const LEFT = 64;
const RIGHT = 16;
const TOP = 18;
const BOTTOM = 44;

export function PnlChart({
  days,
  incomplete,
  selectedDate,
  onSelectDay,
  partialAsOf,
}: {
  days: AttributionDay[];
  /** Under a coverage gap a quiet day is missing data, never a rendered zero. */
  incomplete: boolean;
  selectedDate: string | null;
  onSelectDay: (date: string) => void;
  /** Taipei time-of-day the partial (today) bar is as of, e.g. "12:00:00". */
  partialAsOf?: string | null;
}) {
  const { t } = useTranslation();
  const plotW = W - LEFT - RIGHT;
  const plotH = H - TOP - BOTTOM;
  let posMax = 0;
  let negMax = 0;
  for (const d of days) {
    let pos = 0;
    let neg = 0;
    for (const c of COMPONENTS) {
      const v = c.value(d);
      if (v > 0) pos += v;
      else neg -= v;
    }
    posMax = Math.max(posMax, pos);
    negMax = Math.max(negMax, neg);
  }
  posMax = Math.max(posMax * 1.15, 1);
  negMax = Math.max(negMax * 1.15, 1);
  const scale = plotH / (posMax + negMax);
  const zeroY = TOP + negMax * scale;
  const y = (v: number) => zeroY - v * scale;
  const slot = days.length ? plotW / days.length : plotW;
  const barW = Math.min(30, slot * 0.62);
  const labelEvery = days.length <= 15 ? 1 : Math.ceil(days.length / 5);

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="w-full"
      role="group"
      aria-label={t('pnl.chartAria')}
      data-testid="pnl-chart"
    >
      {/* Scale labels */}
      <text x={LEFT - 8} y={y(posMax / 1.15) + 3} textAnchor="end" fontSize="10" fill="#8b93a7">
        {formatUsd(posMax / 1.15)}
      </text>
      <text x={LEFT - 8} y={y(-negMax / 1.15) + 3} textAnchor="end" fontSize="10" fill="#8b93a7">
        {formatUsd(-negMax / 1.15)}
      </text>
      {/* Bold zero line */}
      <line x1={LEFT} x2={W - RIGHT} y1={zeroY} y2={zeroY} stroke="#e6e9f2" strokeWidth="2.5" />
      {days.map((d, i) => {
        const cx = LEFT + slot * i + slot / 2;
        const x = cx - barW / 2;
        const zero = isZeroDay(d);
        let cumPos = 0;
        let cumNeg = 0;
        const selected = selectedDate === d.date;
        return (
          <g
            key={d.date}
            data-testid="pnl-day"
            data-date={d.date}
            data-selected={selected || undefined}
            tabIndex={0}
            role="button"
            aria-label={d.partial && partialAsOf
              ? `${d.date}: ${t('pnl.net')} ${formatUsd(d.netUsd)} USD (${t('pnl.partialAsOf', { time: partialAsOf })})`
              : `${d.date}: ${t('pnl.net')} ${formatUsd(d.netUsd)} USD`}
            style={{ cursor: 'pointer', outline: 'none' }}
            onClick={() => onSelectDay(d.date)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelectDay(d.date);
              }
            }}
          >
            <title>{`${d.date} · ${t('pnl.net')}: ${formatUsd(d.netUsd)} USD`}</title>
            {selected && (
              <rect x={LEFT + slot * i + 2} y={TOP} width={slot - 4} height={plotH} fill="#ffffff" opacity="0.06" />
            )}
            <rect x={LEFT + slot * i} y={TOP} width={slot} height={plotH} fill="transparent" />
            {COMPONENTS.map((c) => {
              const v = c.value(d);
              if (v === 0) return null;
              let top: number;
              let height: number;
              if (v > 0) {
                top = y(cumPos + v);
                height = Math.max(1, v * scale);
                cumPos += v;
              } else {
                top = y(cumNeg);
                height = Math.max(1, -v * scale);
                cumNeg += v;
              }
              return (
                <rect
                  key={c.key}
                  data-testid="pnl-segment"
                  data-component={c.key}
                  data-date={d.date}
                  x={x}
                  y={top}
                  width={barW}
                  height={height}
                  fill={c.color}
                  opacity={d.partial ? 0.55 : 1}
                  stroke={d.partial ? '#e6e9f2' : undefined}
                  strokeDasharray={d.partial ? '3 2' : undefined}
                >
                  <title>{`${d.date} · ${t(c.labelKey)}: ${formatUsd(v)} USD`}</title>
                </rect>
              );
            })}
            {!(incomplete && zero) && (
              <polygon
                data-testid="pnl-net-marker"
                data-date={d.date}
                data-net={d.netUsd}
                points={`${cx},${y(d.netUsd) - 6} ${cx + 6},${y(d.netUsd)} ${cx},${y(d.netUsd) + 6} ${cx - 6},${y(d.netUsd)}`}
                fill="#f4f6fb"
                stroke="#0b0e17"
                strokeWidth="1.5"
                opacity={d.partial ? 0.55 : 1}
              >
                <title>{`${d.date} · ${t('pnl.net')}: ${formatUsd(d.netUsd)} USD`}</title>
              </polygon>
            )}
            {i % labelEvery === 0 || d.partial ? (
              <text x={cx} y={H - 18} textAnchor="middle" fontSize="10" fill="#8b93a7">
                {d.date.slice(5)}
              </text>
            ) : null}
            {d.partial && (
              <text
                x={i === days.length - 1 ? W - RIGHT : cx}
                y={H - 5}
                textAnchor={i === days.length - 1 ? 'end' : 'middle'}
                fontSize="9"
                fill="#8b93a7"
              >
                {partialAsOf ? t('pnl.partialAsOf', { time: partialAsOf }) : t('pnl.partial')}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

export const PNL_COMPONENTS = COMPONENTS;
