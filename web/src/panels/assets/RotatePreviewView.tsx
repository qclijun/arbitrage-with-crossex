import { useTranslation } from 'react-i18next';
import type { RotatePreview, TargetSliceOption } from '../../api/fundingRotate';
import { prettyVenue } from '../../lib/fmt';

interface Props {
  preview: RotatePreview;
  deadline: number;
  clock: number;
  stale: boolean;
  expired: boolean;
  onSelectTargetSlice: (mode: 'new' | 'add', sliceId: string | null) => void;
}

export function RotatePreviewView({ preview, deadline, clock, stale, expired, onSelectTargetSlice }: Props) {
  const { t } = useTranslation();
  const c = preview.content;
  const secs = Math.max(0, Math.ceil((deadline - clock) / 1000));
  const peakKey = c.execution === 'maker'
    ? (c.leadLeg === 'new' ? 'rotate.preview.peakFormulaNewMaker' : 'rotate.preview.peakFormulaOldMaker')
    : (c.leadLeg === 'old' ? 'rotate.preview.peakFormulaTakerOld' : 'rotate.preview.peakFormulaTakerNew');

  const singleEligible = c.targetSliceOptions.filter((o) => o.eligible);
  const leverageWarnings = c.warnings
    .map((w) => /^leverage-change:([^:]+):(\d+)->(\d+)$/.exec(w))
    .filter((m): m is RegExpExecArray => m !== null);

  return (
    <section aria-label={t('rotate.preview.title')} className="flex flex-col gap-3 rounded-lg border border-ink-700 bg-ink-900/50 p-3 text-[12px]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ink-800 pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-ink-100">
            {t('rotate.preview.oldToNew', {
              old: `${prettyVenue(c.legs.old.venue)} ${c.legs.old.symbol}`,
              new: `${prettyVenue(c.legs.new.venue)} ${c.legs.new.symbol}`,
            })}
          </span>
          <span className="text-[11px] text-ink-400">
            {t('rotate.modal.retainedUntouched', { symbol: `${prettyVenue(c.legs.retained.venue)} ${c.legs.retained.symbol}` })}
          </span>
        </div>
        <span className={`num text-[11px] ${expired ? 'text-guava' : stale ? 'text-warning' : 'text-ink-300'}`}>
          {stale ? t('rotate.preview.stale') : expired ? t('rotate.preview.expired') : t('rotate.preview.expiresIn', { seconds: secs })}
        </span>
      </div>

      {/* Sizing */}
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-[12px]">
        <span>
          {t('rotate.preview.sizing')}: <strong className="num text-ink-50">{c.quantity ?? t('rotate.recommendations.unknown')} {c.underlying}</strong>
        </span>
        {c.commonStep && c.rounding && (
          <span className="text-[11px] text-ink-400">
            {t('rotate.preview.commonStep', { step: c.commonStep, rounding: c.rounding })}
          </span>
        )}
      </div>

      {c.entrySpreadBp !== null && c.entryFloorBp !== null && (
        <p className="num text-[11.5px] text-ink-300">
          {t('rotate.preview.entrySpread', { spread: c.entrySpreadBp, floor: c.entryFloorBp })}
        </p>
      )}

      {/* Remnant orange warnings (non-blocking) */}
      {c.remnantWarnings.length > 0 && (
        <div role="status" className="flex flex-col gap-1 rounded border border-warning/50 bg-warning/10 p-2 text-[11.5px] text-warning">
          <span className="font-semibold">{t('rotate.preview.remnantTitle')}</span>
          {c.remnantWarnings.map((w) => (
            <span key={w.code}>
              {t(w.code === 'old-slice-remnant-unclosable' ? 'rotate.preview.remnantOld' : 'rotate.preview.remnantRetained', {
                qty: w.remainingQty,
                minSize: w.minSize,
                minNotional: w.minNotional,
                msg: w.message,
              })}
            </span>
          ))}
        </div>
      )}

      {/* Economics */}
      <div className="flex flex-col gap-1.5 rounded border border-ink-800 bg-ink-950/40 p-2.5">
        <span className="text-[11.5px] font-semibold text-ink-200">{t('rotate.preview.economics')}</span>
        {c.economics.status === 'known' ? (
          <>
            <div className="grid grid-cols-2 gap-2 text-[11.5px] sm:grid-cols-4">
              <div>
                <div className="text-ink-400">{t('rotate.preview.transitionCost')}</div>
                <div className="num text-ink-100">{c.economics.transitionCostUsd} {c.currency}</div>
              </div>
              <div>
                <div className="text-ink-400">{t('rotate.preview.exitCostDiff')}</div>
                <div className="num text-ink-100">{c.economics.exitCostDiffUsd} {c.currency}</div>
              </div>
              <div>
                <div className="text-ink-400">{t('rotate.preview.dailyDelta')}</div>
                <div className="num text-ink-100">{c.economics.dailyDeltaUsd !== null ? `${c.economics.dailyDeltaUsd} ${c.currency}` : t('rotate.recommendations.unknown')}</div>
              </div>
              <div>
                <div className="text-ink-400">{t('rotate.preview.paybackDays')}</div>
                <div className="num text-ink-100">{c.economics.paybackDays !== null ? t('rotate.recommendations.paybackDaysVal', { days: c.economics.paybackDays }) : t('rotate.recommendations.unknown')}</div>
              </div>
            </div>
            {c.economics.exitSource === 'live-book-taker-fallback' && (
              <p className="text-[11px] text-warning">{t('rotate.preview.liveExitFallback')}</p>
            )}
            {c.economics.aprStatus === 'unknown' && (
              <p className="text-[11px] text-warning">{t('rotate.preview.aprUnknownNotice')}</p>
            )}
          </>
        ) : (
          <span className="text-guava">{t('rotate.recommendations.unknown')}: {c.economics.reason}</span>
        )}
      </div>

      {/* Borrow & +/- 10% Stress */}
      <div className="flex flex-col gap-1 rounded border border-ink-800 bg-ink-950/40 p-2.5 text-[11.5px]">
        <span className="font-semibold text-ink-200">{t('rotate.preview.borrowTitle')}</span>
        {c.borrow.status === 'known' ? (
          <>
            <div className="num flex flex-wrap gap-4 text-ink-300">
              <span>{t('rotate.preview.borrowFlat', { delta: c.borrow.flat.annualInterestDeltaUsd, currency: c.currency })}</span>
              <span>{t('rotate.preview.borrowDown10', { delta: c.borrow.down10.annualInterestDeltaUsd })}</span>
              <span>{t('rotate.preview.borrowUp10', { delta: c.borrow.up10.annualInterestDeltaUsd })}</span>
            </div>
            {c.borrow.highBorrowThinBuckets.length > 0 && (
              <p className="text-warning">
                {t('rotate.preview.thinBuckets', {
                  items: c.borrow.highBorrowThinBuckets.map((b) => `${b.venue} ${b.coin} (${b.equityUsd}, ${b.rateAprPct}%)`).join(', '),
                })}
              </p>
            )}
            {c.borrow.expandsUsdtDebt && (
              <p className="text-warning">
                {t('rotate.preview.expandsUsdtDebt', {
                  flat: c.borrow.usdtDebtDeltaFlatUsd,
                  worst: c.borrow.usdtDebtDeltaWorstStressUsd,
                  currency: c.currency,
                })}
              </p>
            )}
          </>
        ) : (
          <span className="text-guava">{t('rotate.recommendations.unknown')}: {c.borrow.reason}</span>
        )}
      </div>

      {/* IM coverage & buffer */}
      <div className="flex flex-col gap-1 rounded border border-ink-800 bg-ink-950/40 p-2.5 text-[11.5px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold text-ink-200">{t('rotate.preview.marginTitle')}</span>
          <span className="text-ink-400">{t(peakKey)}</span>
        </div>
        <div className="num grid gap-1 text-ink-200 sm:grid-cols-3">
          <span>{t('rotate.preview.imBefore', { im: c.margin.beforeImUsd ?? t('rotate.recommendations.unknown'), currency: c.currency, cov: c.margin.beforeCoverage ?? '-', buf: c.margin.buffer115.before ?? '-' })}</span>
          <span>{t('rotate.preview.imPeak', { im: c.margin.peakImUsd ?? t('rotate.recommendations.unknown'), currency: c.currency, cov: c.margin.peakCoverage ?? '-', buf: c.margin.buffer115.peak ?? '-' })}</span>
          <span>{t('rotate.preview.imAfter', { im: c.margin.afterImUsd ?? t('rotate.recommendations.unknown'), currency: c.currency, cov: c.margin.afterCoverage ?? '-', buf: c.margin.buffer115.after ?? '-' })}</span>
        </div>
        {(c.margin.status === 'WARN' || c.margin.status === 'RISK_REDUCTION_ONLY') && c.margin.reason && (
          <p className="text-warning">{t('rotate.preview.imWarnZone', { reason: c.margin.reason })}</p>
        )}
      </div>

      {/* Ticket 03 Target slice (add vs new) */}
      {c.targetSliceOptions.length > 0 && (
        <div className="flex flex-col gap-1.5 rounded border border-ink-800 bg-ink-950/40 p-2.5 text-[11.5px]">
          <span className="font-semibold text-ink-200">{t('rotate.targetSlice.title')}</span>
          {singleEligible.length === 1 && c.targetSliceOptions.length === 1 ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-ink-100">
                {c.targetMode === 'add'
                  ? t('rotate.targetSlice.modeAdd', { id: c.targetSliceId ?? singleEligible[0]!.sliceId })
                  : t('rotate.targetSlice.modeNew')}
              </span>
              <button
                type="button"
                className="btn-ghost-xs !py-1"
                onClick={() => onSelectTargetSlice(c.targetMode === 'add' ? 'new' : 'add', c.targetMode === 'add' ? null : singleEligible[0]!.sliceId)}
              >
                {c.targetMode === 'add' ? t('rotate.targetSlice.switchToNew') : t('rotate.targetSlice.switchToAdd', { id: singleEligible[0]!.sliceId })}
              </button>
            </div>
          ) : (
            <label className="flex flex-col gap-1">
              <select
                aria-label={t('rotate.targetSlice.chooseTarget')}
                className="input h-8 !py-0 text-[11.5px]"
                value={c.targetMode === 'add' ? (c.targetSliceId ?? '') : ''}
                onChange={(e) => {
                  const id = e.target.value;
                  onSelectTargetSlice(id ? 'add' : 'new', id || null);
                }}
              >
                <option value="">{t('rotate.targetSlice.modeNew')}</option>
                {c.targetSliceOptions.map((o: TargetSliceOption) => (
                  <option key={o.sliceId} value={o.sliceId} disabled={!o.eligible}>
                    {o.eligible
                      ? t('rotate.targetSlice.optionSummary', { id: o.sliceId, shortQty: o.shortQty, longQty: o.longQty })
                      : `${t('rotate.targetSlice.ineligiblePrefix')} ${o.sliceId} (${o.disabledReason ?? '-'})`}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      {/* Risk tags & warnings */}
      {(c.riskTags.length > 0 || leverageWarnings.length > 0) && (
        <div className="flex flex-col gap-1">
          {c.riskTags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-ink-400">{t('rotate.preview.warningsTitle')}:</span>
              {c.riskTags.map((tag) => (
                <span key={tag} className="rounded bg-warning/15 px-1.5 py-0.5 text-[10.5px] text-warning">
                  {t(`rotate.tags.${tag}`)}
                </span>
              ))}
            </div>
          )}
          {leverageWarnings.map((m) => (
            <p key={m[0]} role="status" className="text-[11.5px] text-warning">
              {t('rotate.preview.leverageChange', { symbol: m[1], from: m[2], to: m[3] })}
            </p>
          ))}
        </div>
      )}

      {/* Blockers */}
      {preview.blockers.length > 0 && (
        <div role="alert" className="flex flex-col gap-1 rounded border border-guava/40 bg-guava/10 p-2 text-[11.5px] text-guava">
          <span className="font-semibold">{t('rotate.preview.blockersTitle')}</span>
          {preview.blockers.map((b) => (
            <span key={`${b.code}:${b.message}`}>{b.code}: {b.message}</span>
          ))}
        </div>
      )}
    </section>
  );
}
