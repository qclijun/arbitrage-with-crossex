import { useTranslation } from 'react-i18next';
import { formatUsd, type AttributionDay } from '../api/attribution';
import { isZeroDay } from './PnlChart';

/**
 * Inline day drill-down (ticket 05): shown below the chart for the selected
 * day, never a modal. Content is the per-day splits the attribution API
 * already returns — per-venue funding/fees, fixed/floating strategy nets,
 * Boros pools, excluded-transfer count and the day's economic layer.
 */
export function PnlDayDrilldown({
  day,
  incomplete,
  partialAsOf,
}: {
  day: AttributionDay;
  /** Under a coverage gap a quiet day is missing data, never a rendered zero. */
  incomplete: boolean;
  /** Taipei time-of-day label for a partial day, e.g. "12:00:00". */
  partialAsOf: string | null;
}) {
  const { t } = useTranslation();
  const isGapIncompleteZeroDay = incomplete && isZeroDay(day);
  const formatDayValue = (n: number) => (isGapIncompleteZeroDay ? '—' : formatUsd(n));
  // On a gap-incomplete zero day the empty sections are missing data, not
  // true-zero activity wording — consistent with the panel's gap banner.
  const emptyVenuesText = isGapIncompleteZeroDay ? t('pnl.missingDataNote') : t('pnl.noVenueActivity');
  const emptyPoolsText = isGapIncompleteZeroDay ? t('pnl.missingDataNote') : t('pnl.noBorosPools');

  const venues: string[] = [];
  for (const v of [...(day.funding.byVenue ?? []), ...(day.tradingFee.byVenue ?? [])]) {
    if (!venues.includes(v.venue)) venues.push(v.venue);
  }
  const fundingOf = (venue: string) => day.funding.byVenue?.find((v) => v.venue === venue)?.usd ?? 0;
  const feeOf = (venue: string) => day.tradingFee.byVenue?.find((v) => v.venue === venue)?.usd ?? 0;

  const totals = day.strategyTotals;
  const pools = day.boros.pools ?? [];

  return (
    <div
      data-testid="pnl-drilldown"
      className="mt-4 rounded-[4px] border border-ink-700 bg-ink-900 px-4 py-3"
    >
      <h3 className="text-[14px] font-semibold text-ink-50">
        {t('pnl.drilldownTitle', { date: day.date })}
        {day.partial && (
          <span className="ml-2 text-[12px] font-normal text-ink-400">
            {partialAsOf ? t('pnl.partialAsOf', { time: partialAsOf }) : t('pnl.partial')}
          </span>
        )}
      </h3>

      <div className="mt-3 grid gap-4 sm:grid-cols-2">
        <section aria-label={`${t('pnl.funding')} / ${t('pnl.tradingFee')}`}>
          {venues.length === 0 ? (
            <p className="text-[12px] text-ink-400">{emptyVenuesText}</p>
          ) : (
            <table className="w-full text-[13px]" data-testid="pnl-drilldown-venues">
              <thead>
                <tr className="border-b border-ink-700 text-left text-ink-400">
                  <th className="px-2 py-1 font-medium">{t('pnl.venue')}</th>
                  <th className="px-2 py-1 text-right font-medium">{t('pnl.funding')}</th>
                  <th className="px-2 py-1 text-right font-medium">{t('pnl.tradingFee')}</th>
                </tr>
              </thead>
              <tbody>
                {venues.map((venue) => (
                  <tr key={venue} className="border-b border-ink-800 text-ink-100">
                    <td className="px-2 py-1">{venue}</td>
                    <td className="num px-2 py-1 text-right">{formatDayValue(fundingOf(venue))}</td>
                    <td className="num px-2 py-1 text-right">{formatDayValue(feeOf(venue))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <section aria-label={`${t('pnl.fixed')} / ${t('pnl.floating')}`} className="text-[13px] text-ink-200">
          <div className="num">
            {t('pnl.fixedNet')}: <span className="font-semibold text-ink-50">{totals ? formatDayValue(totals.fixed.netUsd) : '—'}</span>
          </div>
          <div className="num mt-1">
            {t('pnl.floatingNet')}: <span className="font-semibold text-ink-50">{totals ? formatDayValue(totals.floating.netUsd) : '—'}</span>
          </div>
          {day.strategyUnplaced && (
            <div className="num mt-1 text-ink-400">
              {t('pnl.unplacedNet')}: {formatDayValue(day.strategyUnplaced.netUsd)}
            </div>
          )}
          <div className="num mt-2 text-ink-400">
            {t('pnl.excludedTransfers')}: {day.excludedTransfers}
          </div>
        </section>

        <section aria-label={t('pnl.borosByPool')} className="text-[13px] text-ink-200">
          <div className="font-medium text-ink-400">{t('pnl.borosByPool')}</div>
          {pools.length === 0 ? (
            <p className="mt-1 text-ink-400">{emptyPoolsText}</p>
          ) : (
            <ul className="mt-1">
              {pools.map((p) => (
                <li key={`${p.pool}-${p.events}`} className="num flex justify-between gap-3 py-0.5">
                  <span>
                    {p.pool} <span className="text-ink-500">({t('pnl.poolEvents', { count: p.events })})</span>
                  </span>
                  <span>{formatDayValue(p.usdAtTime)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-label={t('pnl.dayEconomicNet')} className="text-[13px] text-ink-200">
          <div className="font-medium text-ink-400">{t('pnl.dayEconomicNet')}</div>
          <dl className="num mt-1 space-y-0.5">
            <div className="flex justify-between gap-3">
              <dt>{t('pnl.net')}</dt>
              <dd>{formatDayValue(day.netUsd)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt>{t('pnl.tradeBasis')}</dt>
              <dd>{formatDayValue(day.economic.tradeBasisUsd)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt>{t('pnl.fxSpread')}</dt>
              <dd>{formatDayValue(day.economic.fxSpreadUsd)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt>{t('pnl.internalBridgeFees')}</dt>
              <dd>{formatDayValue(day.economic.internalBridgeFeesUsd)}</dd>
            </div>
            <div className="flex justify-between gap-3 border-t border-ink-700 pt-1 font-semibold text-ink-50">
              <dt>{t('pnl.dayEconomicNet')}</dt>
              <dd>{formatDayValue(day.economic.netUsd)}</dd>
            </div>
          </dl>
        </section>
      </div>
    </div>
  );
}
