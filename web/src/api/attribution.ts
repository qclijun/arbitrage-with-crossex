/** Daily PnL attribution read (ticket 02 server contract): one fetch per
 * range, no polling — the panel is read-only and fetches only while its tab
 * is shown, so a hidden PnL tab never triggers a collection. */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { fetchJson } from './client';

export interface AttributionDay {
  date: string;
  partial: boolean;
  funding: { usd: number; byVenue: Array<{ venue: string; usd: number }> };
  boros: {
    usdAtTime: number;
    pools: Array<{ pool: string; usdAtTime: number; events: number; unknownPrice?: boolean }>;
  };
  tradingFee: { usd: number; byVenue: Array<{ venue: string; usd: number }> };
  interest: { usd: number; byVenue: Array<{ venue: string; usd: number }> };
  netUsd: number;
  excludedTransfers: number;
  strategyUnplaced?: { fundingUsd: number; borosUsd: number; feeUsd: number; netUsd: number } | null;
  strategyTotals?: {
    fixed: { fundingUsd: number; borosUsd: number; feeUsd: number; netUsd: number };
    floating: { fundingUsd: number; feeUsd: number; netUsd: number };
  };
  economic: { tradeBasisUsd: number; fxSpreadUsd: number; internalBridgeFeesUsd: number; netUsd: number };
}

export interface DailyAttributionResponse {
  timezone: 'Asia/Taipei';
  from: string;
  to: string;
  observedAt: number;
  complete: boolean;
  partial: boolean;
  gaps: string[];
  totals: {
    core: { fundingUsd: number; borosUsd: number; tradingFeeUsd: number; interestUsd: number; netUsd: number };
    economic: { tradeBasisUsd: number; fxSpreadUsd: number; internalBridgeFeesUsd: number; netUsd: number | null };
  };
  days: AttributionDay[];
}

// Duplicated as MAX_ATTRIBUTION_DAYS in src/server/routes/attribution.ts.
// Cannot be shared: this bundle's tsconfig includes only web/src and must
// not import server modules (Fastify/Node), and the server must not import
// web code. Keep the values in sync; both sides' tests pin 31.
export const MAX_RANGE_DAYS = 31;

const DAY_MS = 86_400_000;
/** Taipei is UTC+8 year-round (no DST), so its calendar is a fixed shift. */
export function taipeiYmd(ms: number): string {
  return new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
}

export function addDaysYmd(ymd: string, days: number): string {
  return taipeiYmd(Date.parse(`${ymd}T00:00:00Z`) + days * DAY_MS);
}

/** The `days` complete Taipei calendar days ending yesterday. */
export function presetRange(days: 7 | 30, nowMs: number): { from: string; to: string } {
  const yesterday = addDaysYmd(taipeiYmd(nowMs), -1);
  return { from: addDaysYmd(yesterday, -(days - 1)), to: yesterday };
}

/** Strict YYYY-MM-DD that is a real calendar date (rejects 2026-02-31). */
export function isValidYmd(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

export type RangeValidation =
  | { ok: true; days: number }
  | { ok: false; reason: 'invalid' | 'inverted' | 'tooLong' | 'future' };

/** A Taipei inclusive range: whole days, at most 31, never after Taipei today. */
export function validateRange(from: string, to: string, nowMs: number): RangeValidation {
  if (!isValidYmd(from) || !isValidYmd(to)) return { ok: false, reason: 'invalid' };
  if (to < from) return { ok: false, reason: 'inverted' };
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
  if (days > MAX_RANGE_DAYS) return { ok: false, reason: 'tooLong' };
  if (to > taipeiYmd(nowMs)) return { ok: false, reason: 'future' };
  return { ok: true, days };
}

/** USD, two decimals, plain minus — the CLI figures the trader already reads. */
export function formatUsd(n: number): string {
  const rounded = Math.round(n * 100) / 100;
  return (Object.is(rounded, -0) ? 0 : rounded).toFixed(2);
}

export function useDailyAttribution(from: string, to: string, freshNonce: number, shown: boolean) {
  return useQuery({
    queryKey: ['attribution', 'daily', from, to, freshNonce] as const,
    queryFn: () =>
      fetchJson<DailyAttributionResponse>(
        `/attribution/daily?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${freshNonce > 0 ? '&fresh=1' : ''}`,
      ),
    enabled: shown && Boolean(from && to),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    retry: false,
    refetchInterval: false,
    refetchOnWindowFocus: false,
  });
}
