import { useTranslation } from 'react-i18next';
import type { RotateRecommendationRow, RotateRecommendationsResponse } from '../../api/fundingRotate';
import type { RotatePaybackStatus } from '../../../../src/core/funding/rotate-types';
import { prettyVenue, sig } from '../../lib/fmt';

interface Props {
  data: RotateRecommendationsResponse | undefined;
  isLoading: boolean;
  error: Error | null;
  selectedKey: string | null;
  onSelect: (row: RotateRecommendationRow) => void;
}

const pct = (v: string | null): string | null => (v === null ? null : `${Number(v).toFixed(2)}%`);

export function RotateRecommendations({ data, isLoading, error, selectedKey, onSelect }: Props) {
  const { t } = useTranslation();

  const paybackText = (status: RotatePaybackStatus, days: string | null) => {
    if (status === 'UNKNOWN') return t('rotate.recommendations.unknown');
    if (status === 'IMMEDIATE') return t('rotate.recommendations.paybackImmediate');
    if (status === 'NO_CARRY_GAIN') return t('rotate.recommendations.paybackNoGain');
    return days ? t('rotate.recommendations.paybackDaysVal', { days: sig(Number(days)) }) : t('rotate.recommendations.unknown');
  };

  const noBetter = !!data && data.rows.length > 0 && !data.rows.some((r) => r.category !== 'UNKNOWN' && Number(r.dailyDeltaUsd ?? '0') > 0);

  return (
    <section aria-label={t('rotate.recommendations.title')} className="flex flex-col gap-2 rounded-lg border border-ink-800 bg-ink-900/40 p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[12.5px] font-semibold text-ink-100">{t('rotate.recommendations.title')}</h3>
        {data?.stale && <span className="text-[11px] text-warning">{t('rotate.recommendations.stale')}</span>}
      </div>

      {isLoading && <p className="text-[12px] text-ink-400">{t('rotate.recommendations.loading')}</p>}
      {error && <p role="alert" className="text-[12px] text-guava">{t('rotate.recommendations.error', { message: error.message })}</p>}
      {data && data.rows.length === 0 && <p className="text-[12px] text-ink-400">{t('rotate.recommendations.empty')}</p>}

      {data && data.rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[11.5px]">
            <thead>
              <tr className="border-b border-ink-800 text-left text-ink-400">
                <th className="py-1.5 pr-2 font-medium">{t('rotate.recommendations.colRetained')}</th>
                <th className="py-1.5 pr-2 font-medium">{t('rotate.recommendations.colCandidate')}</th>
                <th className="py-1.5 pr-2 text-right font-medium">{t('rotate.recommendations.colApr')}</th>
                <th className="py-1.5 pr-2 text-right font-medium">{t('rotate.recommendations.colDailyDelta')}</th>
                <th className="py-1.5 pr-2 text-right font-medium">{t('rotate.recommendations.colPayback')}</th>
                <th className="py-1.5 pr-2 text-right font-medium">{t('rotate.recommendations.colIm')}</th>
                <th className="py-1.5 pr-2 font-medium">{t('rotate.recommendations.colTags')}</th>
                <th className="py-1.5 text-right font-medium">{t('rotate.recommendations.colAction')}</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row) => {
                const key = `${row.retainedSide}:${row.newLeg.symbol}`;
                const picked = selectedKey === key;
                const isUnknown = row.category === 'UNKNOWN';
                const retainedLabel = row.retainedSide === 'short' ? t('rotate.modal.retainedShort') : t('rotate.modal.retainedLong');
                const apr30 = pct(row.newApr30d);
                const apr7 = pct(row.newApr7d);
                return (
                  <tr key={key} className={`border-b border-ink-850 ${picked ? 'bg-info/10' : 'hover:bg-ink-850/40'}`}>
                    <td className="whitespace-nowrap py-1.5 pr-2">
                      <span className="inline-flex items-center gap-1 rounded bg-ink-800 px-1.5 py-0.5 text-[10.5px] text-ink-200">
                        {t('rotate.modal.retainedBadge', { label: retainedLabel, symbol: prettyVenue(row.retainedLeg.venue) })}
                      </span>
                    </td>
                    <td className="whitespace-nowrap py-1.5 pr-2 font-medium text-ink-100">
                      {prettyVenue(row.newLeg.venue)} · {row.newLeg.contractId}
                    </td>
                    <td className="num whitespace-nowrap py-1.5 pr-2 text-right text-ink-200">
                      {apr30 || apr7 ? `${apr30 ?? t('rotate.recommendations.unknown')} / ${apr7 ?? t('rotate.recommendations.unknown')}` : t('rotate.recommendations.unknown')}
                    </td>
                    <td className="num whitespace-nowrap py-1.5 pr-2 text-right text-ink-100">
                      {row.dailyDeltaUsd !== null ? `${row.dailyDeltaUsd} USD` : t('rotate.recommendations.unknown')}
                    </td>
                    <td className="num whitespace-nowrap py-1.5 pr-2 text-right">
                      {paybackText(row.paybackStatus, row.paybackDays)}
                    </td>
                    <td className="num whitespace-nowrap py-1.5 pr-2 text-right text-ink-300">
                      {row.afterCoverage ? `${Number(row.afterCoverage).toFixed(2)}x` : t('rotate.recommendations.unknown')}
                      {row.buffer115DeltaUsd ? ` (${Number(row.buffer115DeltaUsd) >= 0 ? '+' : ''}${row.buffer115DeltaUsd})` : ''}
                    </td>
                    <td className="py-1.5 pr-2">
                      <div className="flex flex-wrap gap-1">
                        {isUnknown && (
                          <span className="rounded bg-ink-800 px-1.5 py-0.5 text-[10px] text-ink-300">
                            {t('rotate.recommendations.unknown')}
                          </span>
                        )}
                        {row.riskTags.map((tag) => (
                          <span key={tag} className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] text-warning">
                            {t(`rotate.tags.${tag}`)}
                          </span>
                        ))}
                        {row.missingReason && <span className="text-[10px] text-ink-400">{row.missingReason}</span>}
                      </div>
                    </td>
                    <td className="whitespace-nowrap py-1.5 text-right">
                      <button
                        type="button"
                        onClick={() => onSelect(row)}
                        className={`btn-ghost-xs !py-1 ${picked ? '!border-info !text-info' : ''}`}
                      >
                        {picked ? t('rotate.recommendations.selected') : t('rotate.recommendations.select')}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {noBetter && <p className="text-[11.5px] text-ink-400">{t('rotate.recommendations.noBetter')}</p>}
      <p className="text-[11.5px] text-ink-400">{t('rotate.recommendations.fullRotateHint')}</p>
    </section>
  );
}
