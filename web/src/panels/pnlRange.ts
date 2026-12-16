import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { presetRange, taipeiYmd, validateRange, type RangeValidation } from '../api/attribution';

export interface RangeState {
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

export function useElapsedWhileFetching(fetching: boolean): number {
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

/**
 * URL/range state for the PnL panel: the current Taipei range, the
 * include-today toggle, the custom-range inputs and their validation, and
 * the fresh-refetch nonce. Extracted from PnlPanel so the panel component
 * is rendering only; behavior is unchanged.
 */
export function usePnlRange(shown: boolean) {
  const { t } = useTranslation();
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

  const bumpFreshNonce = () => setFreshNonce((n) => n + 1);

  return {
    range,
    includeToday,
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
    todayTaipei,
    customEndsToday,
    canExtendToToday,
    showPartial,
    fetchTo,
    applyPreset,
    applyCustom,
  };
}
