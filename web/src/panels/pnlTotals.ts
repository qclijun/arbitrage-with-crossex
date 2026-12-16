import type { AttributionDay, DailyAttributionResponse } from '../api/attribution';

export interface DisplayTotals {
  displayDays: AttributionDay[];
  partialDay: AttributionDay | null;
  core: DailyAttributionResponse['totals']['core'] | null | undefined;
  economicNet: number | null | undefined;
}

/**
 * Display totals for the PnL panel. When a partial today is in the fetched
 * days, the server totals cover it too — displayed totals are recomputed
 * over complete days only, and the partial day carries its own subtotal.
 * Without a partial day the interval-direct server totals stand.
 * Extracted verbatim from PnlPanel (behavior unchanged).
 */
export function computeDisplayTotals(
  data: DailyAttributionResponse | undefined,
  showPartial: boolean,
): DisplayTotals {
  const displayDays = data ? (showPartial ? data.days : data.days.filter((d) => !d.partial)) : [];
  const partialDay = displayDays.find((d) => d.partial) ?? null;
  // Keyed on the fetched days, not the displayed ones: while a toggle-off
  // refetch is in flight, keepPreviousData still holds the extended
  // response whose server totals include today.
  const fetchedPartial = Boolean(data?.days.some((d) => d.partial));
  const completeDays = displayDays.filter((d) => !d.partial);
  const sumDays = (f: (d: AttributionDay) => number) => completeDays.reduce((a, d) => a + f(d), 0);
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
  return { displayDays, partialDay, core, economicNet };
}
