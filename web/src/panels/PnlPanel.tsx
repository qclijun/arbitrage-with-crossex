import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { formatUsd, taipeiYmd, useDailyAttribution } from '../api/attribution';
import { useTabActive } from '../components/TabBar';
import { PnlChart, isZeroDay } from './PnlChart';
import { PnlDayDrilldown } from './PnlDayDrilldown';
import { useElapsedWhileFetching, usePnlRange } from './pnlRange';
import { computeDisplayTotals } from './pnlTotals';

/** Read-only PnL tab (ticket 03 core view; ticket 05 adds the include-today
 * partial bar and the inline day drill-down). Range/URL state lives in
 * `usePnlRange` and display totals in `computeDisplayTotals`; the selected
 * day is shared here so chart, table and drill-down always refer to it. */
export function PnlPanel() {
  const { t } = useTranslation();
  const shown = useTabActive();
  const {
    range,
    setIncludeToday,
    showInvalidNotice,
    customFrom,
    setCustomFrom,
    customTo,
    setCustomTo,
    customError,
    freshNonce,
    bumpFreshNonce,
    selectedDate,
    setSelectedDate,
    customEndsToday,
    canExtendToToday,
    showPartial,
    fetchTo,
    applyPreset,
    applyCustom,
  } = usePnlRange(shown);
  const query = useDailyAttribution(range.from, fetchTo, freshNonce, shown);
  const elapsed = useElapsedWhileFetching(query.isFetching);
  const busy = query.isFetching;

  const refresh = () => {
    if (busy) return;
    bumpFreshNonce();
  };

  const data = query.data;
  const incomplete = Boolean(data && data.gaps.length > 0);
  const { displayDays, partialDay, core, economicNet } = computeDisplayTotals(data, showPartial);
  const asOf = data
    ? new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Taipei',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }).format(new Date(data.observedAt * 1000))
    : null;
  const asOfTime = data
    ? new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Taipei',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }).format(new Date(data.observedAt * 1000))
    : null;
  const selectedDay = displayDays.find((d) => d.date === selectedDate) ?? null;

  const totalsRow = core
    ? [
        { label: t('pnl.date'), value: t('pnl.total') },
        { label: t('pnl.funding'), value: formatUsd(core.fundingUsd) },
        { label: t('pnl.boros'), value: formatUsd(core.borosUsd) },
        { label: t('pnl.gross'), value: formatUsd(core.fundingUsd + core.borosUsd) },
        { label: t('pnl.tradingFee'), value: formatUsd(core.tradingFeeUsd) },
        { label: t('pnl.interest'), value: formatUsd(core.interestUsd) },
        { label: t('pnl.net'), value: formatUsd(core.netUsd) },
      ]
    : data
      ? [
          { label: t('pnl.date'), value: t('pnl.total') },
          { label: t('pnl.funding'), value: '—' },
          { label: t('pnl.boros'), value: '—' },
          { label: t('pnl.gross'), value: '—' },
          { label: t('pnl.tradingFee'), value: '—' },
          { label: t('pnl.interest'), value: '—' },
          { label: t('pnl.net'), value: '—' },
        ]
      : [];

  const formatDayCell = (isZeroComponentDay: boolean, value: number) =>
    incomplete && isZeroComponentDay ? '—' : formatUsd(value);

  return (
    <section aria-label={t('pnl.title')}>
      <div className="mb-3 flex flex-wrap items-end gap-x-4 gap-y-2">
        <h2 className="text-[16px] font-semibold leading-5 text-ink-50">{t('pnl.title')}</h2>
        <span className="text-[12px] text-ink-500">
          {range.from} – {range.to} ({t('pnl.taipei')})
        </span>
        {asOf && <span className="text-[12px] text-ink-500">{t('pnl.asOf', { time: asOf })}</span>}
      </div>

      {showInvalidNotice && (
        <p role="status" className="mb-3 rounded-[4px] border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[13px] text-amber-200">
          {t('pnl.invalidUrlNotice')}
        </p>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-pressed={range.preset === 7}
          disabled={busy}
          onClick={() => applyPreset(7)}
          className={`rounded-[4px] px-3 py-1.5 text-[13px] ${range.preset === 7 ? 'bg-wash/20 text-ink-50' : 'bg-wash/10 text-ink-300 hover:bg-wash/[0.15]'}`}
        >
          {t('pnl.last7')}
        </button>
        <button
          type="button"
          aria-pressed={range.preset === 30}
          disabled={busy}
          onClick={() => applyPreset(30)}
          className={`rounded-[4px] px-3 py-1.5 text-[13px] ${range.preset === 30 ? 'bg-wash/20 text-ink-50' : 'bg-wash/10 text-ink-300 hover:bg-wash/[0.15]'}`}
        >
          {t('pnl.last30')}
        </button>
        <label className="flex items-center gap-1.5 text-[12px] text-ink-400">
          {t('pnl.from')}
          <input
            type="date"
            aria-label={t('pnl.from')}
            value={customFrom}
            disabled={busy}
            onChange={(e) => setCustomFrom(e.target.value)}
            className="rounded-[4px] bg-ink-800 px-2 py-1.5 text-[13px] text-ink-50"
          />
        </label>
        <label className="flex items-center gap-1.5 text-[12px] text-ink-400">
          {t('pnl.to')}
          <input
            type="date"
            aria-label={t('pnl.to')}
            value={customTo}
            disabled={busy}
            onChange={(e) => setCustomTo(e.target.value)}
            className="rounded-[4px] bg-ink-800 px-2 py-1.5 text-[13px] text-ink-50"
          />
        </label>
        <button
          type="button"
          disabled={busy}
          onClick={applyCustom}
          className="rounded-[4px] bg-wash/10 px-3 py-1.5 text-[13px] text-ink-100 hover:bg-wash/[0.15]"
        >
          {t('pnl.apply')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={refresh}
          className="inline-flex items-center gap-1.5 rounded-[4px] bg-wash/10 px-3 py-1.5 text-[13px] text-ink-100 hover:bg-wash/[0.15]"
        >
          <RefreshCw size={14} aria-hidden /> {t('pnl.refresh')}
        </button>
        <label className="flex items-center gap-1.5 text-[12px] text-ink-300">
          <input
            type="checkbox"
            checked={showPartial}
            disabled={busy || customEndsToday || !canExtendToToday}
            onChange={(e) => setIncludeToday(e.target.checked)}
          />
          {t('pnl.includeToday')}
        </label>
      </div>
      {customError && (
        <p role="alert" className="mb-3 text-[13px] text-rose-300">
          {customError}
        </p>
      )}

      {busy && (
        <div role="status" className="mb-3 rounded-[4px] border border-ink-700 bg-ink-900 px-3 py-2 text-[13px] text-ink-200">
          <span className="num">{t('pnl.loading', { seconds: elapsed })}</span>{' '}
          <span className="text-ink-400">{t('pnl.loadingNote')}</span>
        </div>
      )}

      {query.isError && !data && (
        <div role="alert" className="mb-3 text-[13px] text-rose-300">
          {t('pnl.loadError')}{' '}
          <button type="button" onClick={refresh} className="underline">
            {t('pnl.retry')}
          </button>
        </div>
      )}

      {data && (
        <>
          {data.gaps.map((gap) => (
            <div
              key={gap}
              role="alert"
              className="mb-3 whitespace-pre-wrap rounded-[4px] border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[13px] text-rose-200"
            >
              {gap}
            </div>
          ))}
          {incomplete && <p className="mb-3 text-[12px] text-ink-400">{t('pnl.incompleteNote')}</p>}

          <div className="mb-4 flex flex-wrap gap-3">
            <div className="rounded-[4px] border border-ink-700 bg-ink-900 px-4 py-3">
              <div className="text-[12px] text-ink-400">{t('pnl.coreTotal')}</div>
              <div className="num text-[20px] font-semibold text-ink-50" data-testid="pnl-core-total">
                {core ? `${formatUsd(core.netUsd)} USD` : '—'}
              </div>
              {core && (
                <div className="num mt-1 text-[12px] text-ink-400">
                  {t('pnl.funding')} {formatUsd(core.fundingUsd)} · {t('pnl.boros')} {formatUsd(core.borosUsd)} ·{' '}
                  {t('pnl.tradingFee')} {formatUsd(core.tradingFeeUsd)} · {t('pnl.interest')} {formatUsd(core.interestUsd)}
                </div>
              )}
            </div>
            <div className="rounded-[4px] border border-ink-700 bg-ink-900 px-4 py-3">
              <div className="text-[12px] text-ink-400">{t('pnl.economicTotal')}</div>
              <div className="num text-[20px] font-semibold text-ink-50" data-testid="pnl-economic-total">
                {economicNet === null || economicNet === undefined
                  ? t('pnl.economicUnavailable')
                  : `${formatUsd(economicNet)} USD`}
              </div>
            </div>
          </div>

          <PnlChart days={displayDays} incomplete={incomplete} selectedDate={selectedDate} onSelectDay={setSelectedDate} partialAsOf={asOfTime} />

          {partialDay && (
            <p data-testid="pnl-partial-subtotal" className="num mt-2 text-[12px] text-ink-400">
              {t('pnl.partialSubtotal')}: {partialDay.date}
              {asOfTime ? ` (${t('pnl.partialAsOf', { time: asOfTime })})` : ` (${t('pnl.partial')})`} · {t('pnl.net')}{' '}
              {formatUsd(partialDay.netUsd)} USD · {t('pnl.funding')} {formatUsd(partialDay.funding.usd)} · {t('pnl.boros')}{' '}
              {formatUsd(partialDay.boros.usdAtTime)} · {t('pnl.tradingFee')} {formatUsd(partialDay.tradingFee.usd)} · {t('pnl.interest')}{' '}
              {formatUsd(partialDay.interest.usd)} — {t('pnl.partialExcluded')}
            </p>
          )}

          {selectedDay ? (
            <PnlDayDrilldown day={selectedDay} incomplete={incomplete} partialAsOf={asOfTime} />
          ) : (
            <p className="mt-2 text-[12px] text-ink-500">{t('pnl.drilldownHint')}</p>
          )}

          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-ink-700 text-left text-ink-400">
                  <th className="px-2 py-2 font-medium">{t('pnl.date')}</th>
                  <th className="px-2 py-2 text-right font-medium">{t('pnl.funding')}</th>
                  <th className="px-2 py-2 text-right font-medium">{t('pnl.boros')}</th>
                  <th className="px-2 py-2 text-right font-medium">{t('pnl.gross')}</th>
                  <th className="px-2 py-2 text-right font-medium">{t('pnl.tradingFee')}</th>
                  <th className="px-2 py-2 text-right font-medium">{t('pnl.interest')}</th>
                  <th className="px-2 py-2 text-right font-medium">{t('pnl.net')}</th>
                </tr>
              </thead>
              <tbody>
                {displayDays.map((d) => {
                  const isZeroComponentDay = isZeroDay(d);
                  const selected = selectedDate === d.date;
                  return (
                    <tr
                      key={d.date}
                      data-selected={selected || undefined}
                      tabIndex={0}
                      onClick={() => setSelectedDate(d.date)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedDate(d.date);
                        }
                      }}
                      className={`cursor-pointer border-b border-ink-800 text-ink-100 ${selected ? 'bg-wash/10' : ''}`}
                    >
                      <td className="num px-2 py-1.5">
                        {d.date}
                        {d.partial ? ` (${t('pnl.partial')})` : ''}
                      </td>
                      <td className="num px-2 py-1.5 text-right">{formatDayCell(isZeroComponentDay, d.funding.usd)}</td>
                      <td className="num px-2 py-1.5 text-right">{formatDayCell(isZeroComponentDay, d.boros.usdAtTime)}</td>
                      <td className="num px-2 py-1.5 text-right">{formatDayCell(isZeroComponentDay, d.funding.usd + d.boros.usdAtTime)}</td>
                      <td className="num px-2 py-1.5 text-right">{formatDayCell(isZeroComponentDay, d.tradingFee.usd)}</td>
                      <td className="num px-2 py-1.5 text-right">{formatDayCell(isZeroComponentDay, d.interest.usd)}</td>
                      <td className="num px-2 py-1.5 text-right">{formatDayCell(isZeroComponentDay, d.netUsd)}</td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr data-testid="pnl-totals-row" className="border-t-2 border-ink-600 font-semibold text-ink-50">
                  {totalsRow.map((c, i) => (
                    <td key={c.label} className={`num px-2 py-2 ${i === 0 ? '' : 'text-right'}`}>
                      {c.value}
                    </td>
                  ))}
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="mt-2 text-[11px] text-ink-500">
            {t('pnl.taipei')} · {taipeiYmd(Date.now())}
          </p>
        </>
      )}
    </section>
  );
}
