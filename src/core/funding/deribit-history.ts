/**
 * Deribit linear USDC perpetual settled funding history
 * (`GET /api/v2/public/get_funding_rate_history`, 1 h). Probed 2026-11-19:
 * returns `{ jsonrpc: '2.0', result: [{ timestamp, interest_1h, interest_8h, index_price, prev_index_price }] }`
 * ascending on exact UTC hours in `(start_timestamp, end_timestamp]`, capped at
 * 744 rows (31 d) keeping the newest rows up to `end_timestamp`. Only `interest_1h`
 * is additive on the hourly index-notional basis (ticket 05); `interest_8h` is
 * never used. Evidence: .scratch/funding-usdc-kraken-deribit/evidence/deribit-settled-history.md.
 */
import { createHash } from 'node:crypto';
import { FUNDING_ASSETS } from '../coins';
import { HistoryRateLimitError, type FundingHistorySource, type HistoryCall, type HistorySourcePage } from './history-collector';
import { DERIBIT_HISTORY_API, deribitRate, deribitTimestamp } from './history-sources';
import type { PublicRead } from './official-public';

const HOUR = 3_600_000;
/** 30 days (720 h) stays strictly below Deribit's 744-row (31 d) per-call cap. */
const MAX_SPAN_MS = 720 * HOUR;
const LIMIT = 744;
const HOST = 'https://www.deribit.com';
const DERIBIT_CONTRACT_IDS: readonly string[] = FUNDING_ASSETS.map((coin) => `${coin}_USDC-PERPETUAL`);

type Context = Awaited<ReturnType<FundingHistorySource['context']>>;

function isRateLimited(data: any): boolean {
  return data?.error?.code === 10028 || data?.error?.message === 'too_many_requests';
}

export function deribitHistorySource(read: PublicRead,
  context: (contractId: string, call: HistoryCall) => Context | Promise<Context>): FundingHistorySource {
  const listedAt = new Map<string, number | null>();
  return {
    venue: 'DERIBIT', api: DERIBIT_HISTORY_API, version: 'official-v1',
    // A 30-day segment fits in one single call below Deribit's 744-row cap.
    maxSegmentDays: 30,
    async context(contractId, call) {
      if (!DERIBIT_CONTRACT_IDS.includes(contractId)) return null;
      const native = await context(contractId, call);
      listedAt.set(contractId, native?.listing?.at ?? null);
      return native;
    },
    async page(contractId, range, cursor, call): Promise<HistorySourcePage> {
      if (!DERIBIT_CONTRACT_IDS.includes(contractId) || !Number.isSafeInteger(range.start)
        || !Number.isSafeInteger(range.end) || range.start >= range.end
        || range.start % 1_000 || range.end % 1_000) throw new Error('invalid-history-range');
      if (cursor !== null && !/^\d+$/.test(cursor)) throw new Error('invalid-history-range');
      const end = cursor === null ? range.end : Number(cursor);
      if (!Number.isSafeInteger(end) || end <= range.start || end > range.end) throw new Error('invalid-history-range');
      const start = Math.max(range.start, end - MAX_SPAN_MS);

      const url = new URL(`${HOST}${DERIBIT_HISTORY_API}`);
      for (const [key, value] of Object.entries({ instrument_name: contractId, start_timestamp: start, end_timestamp: end })) {
        url.searchParams.set(key, String(value));
      }
      const data: any = await call(`GET ${url}`, (signal) => read('DERIBIT', url.toString(), signal));
      if (isRateLimited(data)) throw new HistoryRateLimitError('official-rate-limit');
      if (data?.error !== undefined || !Array.isArray(data?.result)
        || data.result.some((r: unknown) => !r || typeof r !== 'object' || Array.isArray(r))) throw new Error('invalid-history-page');
      if (data.result.length > LIMIT) throw new Error('pagination-stalled');

      let previous: number | null = null;
      const times: number[] = [];
      const rows = (data.result as Array<Record<string, unknown>>).map((row): Record<string, unknown> => {
        if (row.instrument_name !== undefined && row.instrument_name !== contractId) throw new Error('history-contract-mismatch');
        const t = deribitTimestamp(row.timestamp);
        if (t === null) throw new Error('invalid-history-time');
        if (deribitRate(row.interest_1h) === null) throw new Error('invalid-history-rate');
        if (t <= start || t > end) throw new Error('history-outside-request');
        if (previous !== null && t <= previous) throw new Error(t === previous ? 'history-duplicate' : 'invalid-history-order');
        previous = t;
        times.push(t);
        return {
          instrument_name: contractId,
          timestamp: t,
          interest_1h: row.interest_1h,
          ...(row.interest_8h !== undefined ? { interest_8h: row.interest_8h } : {}),
          ...(row.index_price !== undefined ? { index_price: row.index_price } : {}),
          ...(row.prev_index_price !== undefined ? { prev_index_price: row.prev_index_price } : {}),
        };
      });

      const listing = listedAt.get(contractId) ?? null;
      if (!rows.length && end - start > HOUR && (listing === null || listing < end)) throw new Error('history-page-empty');
      const done = start <= range.start || (listing !== null && start <= listing);
      return {
        rows,
        firstAt: times[0] ?? null,
        lastAt: times.at(-1) ?? null,
        done,
        cursor: done ? null : String(start),
        rawHash: createHash('sha256').update(JSON.stringify(data)).digest('hex'),
      };
    },
  };
}
