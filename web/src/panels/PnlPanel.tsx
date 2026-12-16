import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import {
  formatUsd,
  presetRange,
  taipeiYmd,
  useDailyAttribution,
  validateRange,
  type RangeValidation,
} from '../api/attribution';
import { useTabActive } from '../components/TabBar';
import { PnlChart, isZeroDay } from './PnlChart';
import { PnlDayDrilldown } from './PnlDayDrilldown';

interface RangeState {
  from: string;
  to: string;
  preset: 7 | 30 | null;
}

function writeUrlRange(from: string, to: string, includeToday: boolean): void {
  const url = new URL(window.location.href);
  url.searchParams.set('from', from);
  url.searchParams.set('to', to);
  if (includeToday) url.searchParams.set('includeToday', '1');
  else url.searchParams.delete('includeToday');
  window.history.replaceState(null, '', url);
}

function presetOf(from: string, to: string, nowMs: number): 7 | 30 | null {
  for (const days of [7, 30] as const) {
    const p = presetRange(days, nowMs);
    if (p.from === from && p.to === to) return days;
  }
  return null;
}

/**
 * Initial range from the URL (`?from&to`, Taipei dates). Absent params mean
 * the 7-day preset; present-but-invalid params fall back to it too, with a
 * visible notice and a URL rewrite — the page never blanks.
 */
function initialRange(): { range: RangeState; invalidUrl: boolean; includeToday: boolean } {
  const now = Date.now();
  const params = new URLSearchParams(window.location.search);
  const from = params.get('from');
  const to = params.get('to');
  const includeToday = params.get('includeToday') === '1';
  const fallback = presetRange(7, now);
  if (from === null && to === null) return { range: { ...fallback, preset: 7 }, invalidUrl: false, includeToday };
  if (from !== null && to !== null && validateRange(from, to, now).ok) {
    return { range: { from, to, preset: presetOf(from, to, now) }, invalidUrl: false, includeToday };
  }
  return { range: { ...fallback, preset: 7 }, invalidUrl: true, includeToday };
}

const CUSTOM_ERROR_KEY: Record<
  Exclude<RangeValidation, { ok: true }>['reason'],
  'pnl.rangeInvalid' | 'pnl.rangeInverted' | 'pnl.rangeTooLong' | 'pnl.rangeFuture'
> = {
  invalid: 'pnl.rangeInvalid',
  inverted: 'pnl.rangeInverted',
  tooLong: 'pnl.rangeTooLong',
  future: 'pnl.rangeFuture',
};

function useElapsedWhileFetching(fetching: boolean): number {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!fetching) return;
    const start = Date.now();
    setElapsed(0);
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 250);
    return () => clearInterval(id);
  }, [fetching]);
  return elapsed;
}

/** Read-only PnL tab (ticket 03 core view; ticket 05 adds the include-today
 * partial bar and the inline day drill-down). Day-selection state is kept
 * here so chart, table and drill-down always refer to the same day. */
export function PnlPanel() {
  const { t } = useTranslation();
  const shown = useTabActive();
  const [initial] = useState(initialRange);
  const [range, setRange] = useState<RangeState>(initial.range);
  const [includeToday, setIncludeToday] = useState(initial.includeToday);
  const [showInvalidNotice, setShowInvalidNotice] = useState(initial.invalidUrl);
  const [customFrom, setCustomFrom] = useState(initial.range.from);
  const [customTo, setCustomTo] = useState(initial.range.to);
  const [customError, setCustomError] = useState<string | null>(null);
  const [freshNonce, setFreshNonce] = useState(0);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  // Presets end yesterday and stay complete-only; the toggle extends the
  // fetch to Taipei today for one partial bar. A custom range ending today
  // auto-includes that same partial bar (the fetch is already to today).
  const todayTaipei = taipeiYmd(Date.now());
  const customEndsToday = range.to === todayTaipei;
  // Extending a 31-day range by today would fetch 32 days and fail server
  // validation, so the toggle is unavailable there (the range itself is
  // already at the cap); presets (30 + today = 31) always fit.
  const canExtendToToday = validateRange(range.from, todayTaipei, Date.now()).ok;
  const showPartial = customEndsToday || (includeToday && canExtendToToday);
  const fetchTo = showPartial ? todayTaipei : range.to;
  const query = useDailyAttribution(range.from, fetchTo, freshNonce, shown);
  const elapsed = useElapsedWhileFetching(query.isFetching);
  const busy = query.isFetching;

  useEffect(() => {
    if (!shown) return;
    writeUrlRange(range.from, range.to, includeToday);
  }, [shown, range.from, range.to, includeToday]);

  const applyRange = (next: RangeState) => {
    setRange(next);
    setCustomFrom(next.from);
    setCustomTo(next.to);
    setCustomError(null);
    setShowInvalidNotice(false);
    setFreshNonce(0);
    setSelectedDate(null);
  };

  const applyPreset = (days: 7 | 30) => applyRange({ ...presetRange(days, Date.now()), preset: days });

  const applyCustom = () => {
    const result = validateRange(customFrom, customTo, Date.now());
    if (!result.ok) {
      setCustomError(t(CUSTOM_ERROR_KEY[result.reason]));
      return;
    }
    applyRange({ from: customFrom, to: customTo, preset: presetOf(customFrom, customTo, Date.now()) });
  };

  const refresh = () => {
    if (busy) return;
    setFreshNonce((n) => n + 1);
  };

  const data = query.data;
  const incomplete = Boolean(data && data.gaps.length > 0);
  // When a partial today is in the fetched days, the server totals cover it
  // too — displayed totals are recomputed over complete days only, and the
  // partial day carries its own subtotal. Without a partial day the
  // interval-direct server totals stand (ticket 03 behaviour).
  const displayDays = data ? (showPartial ? data.days : data.days.filter((d) => !d.partial)) : [];
  const partialDay = displayDays.find((d) => d.partial) ?? null;
  // Keyed on the fetched days, not the displayed ones: while a toggle-off
  // refetch is in flight, keepPreviousData still holds the extended
  // response whose server totals include today.
  const fetchedPartial = Boolean(data?.days.some((d) => d.partial));
  const completeDays = displayDays.filter((d) => !d.partial);
  const sumDays = (f: (d: (typeof completeDays)[number]) => number) => completeDays.reduce((a, d) => a + f(d), 0);
  const core = !data
    ? undefined
    : fetchedPartial
      ? completeDays.length
        ? {
            fundingUsd: sumDays((d) => d.funding.usd),
            borosUsd: sumDays((d) => d.boros.usdAtTime),
            tradingFeeUsd: sumDays((d) => d.tradingFee.usd),
            interestUsd: sumDays((d) => d.interest.usd),
            netUsd: sumDays((d) => d.netUsd),
          }
        : null
      : data.totals.core;
  const economicNet = !data
    ? undefined
    : fetchedPartial
      ? data.totals.economic.netUsd === null || completeDays.length === 0
        ? null
        : sumDays((d) => d.economic.netUsd)
      : data.totals.economic.netUsd;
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

  const cell = (quiet: boolean, value: number) =>
    incomplete && quiet ? '—' : formatUsd(value);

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
                  const quiet = isZeroDay(d);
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
                      <td className="num px-2 py-1.5 text-right">{cell(quiet, d.funding.usd)}</td>
                      <td className="num px-2 py-1.5 text-right">{cell(quiet, d.boros.usdAtTime)}</td>
                      <td className="num px-2 py-1.5 text-right">{cell(quiet, d.funding.usd + d.boros.usdAtTime)}</td>
                      <td className="num px-2 py-1.5 text-right">{cell(quiet, d.tradingFee.usd)}</td>
                      <td className="num px-2 py-1.5 text-right">{cell(quiet, d.interest.usd)}</td>
                      <td className="num px-2 py-1.5 text-right">{cell(quiet, d.netUsd)}</td>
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
