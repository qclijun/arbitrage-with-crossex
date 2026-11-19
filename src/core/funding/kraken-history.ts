/**
 * Kraken linear multi-collateral perpetual settled funding history
 * (`GET /derivatives/api/v4/historicalfundingrates`, 1 h). Probed 2026-11-19:
 * returns `{ result: 'success', serverTime, rates: [{ timestamp, fundingRate, relativeFundingRate }] }`
 * ascending by `timestamp` in a single unpaginated response (~366.7 d).
 * `fundingRate` is an absolute USD amount per contract and must never be used;
 * `relativeFundingRate` is the hourly index-notional fraction (in [-0.005, +0.005]).
 * Settled-rate evidence: .scratch/funding-usdc-kraken-deribit/evidence/kraken-settled-history.md.
 */
import { createHash } from 'node:crypto';
import { KRAKEN_PERPS } from './contract-evidence';
import { snapshotCutoff } from './history';
import { HistoryRateLimitError, type FundingHistorySource, type HistoryCall, type HistorySourcePage } from './history-collector';
import { KRAKEN_HISTORY_API, krakenRate, krakenTimestamp } from './history-sources';
import type { PublicRead } from './official-public';

const HOUR = 3_600_000;
const LIMIT = 10_000;
const HOST = 'https://futures.kraken.com';
const KRAKEN_CONTRACT_IDS: readonly string[] = Object.values(KRAKEN_PERPS);

type Context = Awaited<ReturnType<FundingHistorySource['context']>>;

function isRateLimited(data: any): boolean {
  return data?.error === 'apiLimitExceeded' || (Array.isArray(data?.errors) && data.errors.includes('apiLimitExceeded'));
}

export function krakenHistorySource(read: PublicRead, now: () => number,
  context: (contractId: string, call: HistoryCall) => Context | Promise<Context>): FundingHistorySource {
  const listedAt = new Map<string, number | null>();
  return {
    venue: 'KRAKEN', api: KRAKEN_HISTORY_API, version: 'official-v1',
    async context(contractId, call) {
      if (!KRAKEN_CONTRACT_IDS.includes(contractId)) return null;
      const native = await context(contractId, call);
      listedAt.set(contractId, native?.listing?.at ?? null);
      return native;
    },
    async page(contractId, range, cursor, call): Promise<HistorySourcePage> {
      if (!KRAKEN_CONTRACT_IDS.includes(contractId) || !Number.isSafeInteger(range.start)
        || !Number.isSafeInteger(range.end) || range.start >= range.end
        || range.start % 1_000 || range.end % 1_000) throw new Error('invalid-history-range');
      if (cursor !== null) throw new Error('pagination-stalled');
      const url = new URL(`${HOST}${KRAKEN_HISTORY_API}`);
      url.searchParams.set('symbol', contractId);
      const data: any = await call(`GET ${url}`, (signal) => read('KRAKEN', url.toString(), signal));
      if (isRateLimited(data)) throw new HistoryRateLimitError('official-rate-limit');
      if (data?.result !== 'success' || !Array.isArray(data.rates)
        || data.rates.some((r: unknown) => !r || typeof r !== 'object' || Array.isArray(r))) throw new Error('invalid-history-page');
      if (data.symbol !== undefined && data.symbol !== contractId) throw new Error('history-contract-mismatch');
      if (data.rates.length > LIMIT) throw new Error('pagination-stalled');

      const listing = listedAt.get(contractId) ?? null;
      const maxTime = Math.max(range.end, snapshotCutoff(now()));
      const minTime = listing !== null ? Math.floor(listing / HOUR) * HOUR : -Infinity;
      let previous: number | null = null;
      let oldest: number | null = null;
      const times: number[] = [];
      const rows: Array<Record<string, unknown>> = [];

      for (const row of data.rates as Array<Record<string, unknown>>) {
        if (row.symbol !== undefined && row.symbol !== contractId) throw new Error('history-contract-mismatch');
        const t = krakenTimestamp(row.timestamp);
        if (t === null) throw new Error('invalid-history-time');
        if (krakenRate(row.relativeFundingRate) === null) throw new Error('invalid-history-rate');
        if (t > maxTime || t < minTime) throw new Error('history-outside-request');
        if (previous !== null && t <= previous) throw new Error(t === previous ? 'history-duplicate' : 'invalid-history-order');
        previous = t;
        oldest ??= t;
        if (t > range.start && t <= range.end) {
          times.push(t);
          rows.push({
            symbol: contractId,
            timestamp: row.timestamp,
            relativeFundingRate: row.relativeFundingRate,
            ...(row.fundingRate !== undefined ? { fundingRate: row.fundingRate } : {}),
          });
        }
      }

      if (!rows.length && (oldest === null || oldest > range.start) && (listing === null || listing < range.end)) {
        throw new Error('history-page-empty');
      }
      return {
        rows,
        firstAt: times[0] ?? null,
        lastAt: times.at(-1) ?? null,
        done: true,
        cursor: null,
        rawHash: createHash('sha256').update(JSON.stringify(data)).digest('hex'),
      };
    },
  };
}
