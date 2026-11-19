/** Deribit public funding rate history fixture (`GET /api/v2/public/get_funding_rate_history`). */
import { mapFundingContracts } from '../../src/core/funding/contract-identity';
import { DERIBIT_HISTORY_API } from '../../src/core/funding/history-sources';
import type { FundingContractListing } from '../../src/core/funding/market';
import type { PublicRead } from '../../src/core/funding/official-public';

const H = 3_600_000;
/** Hourly `interest_1h` back from cutoff: +0.000018, 0 (deadband), -0.000003. Every 3 h nets 0.000015. */
export const DERIBIT_ROWS = [0.000018, 0, -0.000003] as const;

export const deribitListing = {
  at: 1_646_824_342_000,
  evidence: 'GET https://www.deribit.com/api/v2/public/get_instruments?currency=USDC&kind=future#fixture creation_timestamp',
};

/**
 * Matches `(start_timestamp, end_timestamp]` ascending on UTC hours, keeping
 * at most the newest 744 rows (31 d) up to `end_timestamp`, as probed 2026-11-19.
 * `interest_8h` carries an unrelated sentinel so accidental use fails tests.
 */
export function deribitHistory(cutoff: number, opts: { fail?: (url: URL) => boolean; drop?: number | number[] } = {}) {
  const requests: string[] = [];
  let newest = cutoff;
  const dropped = new Set(Array.isArray(opts.drop) ? opts.drop : opts.drop !== undefined ? [opts.drop] : []);
  const read: PublicRead = async (venue, raw) => {
    requests.push(raw);
    const url = new URL(raw);
    if (venue !== 'DERIBIT' || url.pathname !== DERIBIT_HISTORY_API) throw new Error(`unexpected ${raw}`);
    if (opts.fail?.(url)) throw new Error('official-http-502');
    const start = Number(url.searchParams.get('start_timestamp'));
    const end = Number(url.searchParams.get('end_timestamp'));
    const rows: Array<{
      timestamp: number;
      index_price: number;
      prev_index_price: number;
      interest_1h: number;
      interest_8h: number;
    }> = [];
    const first = Math.floor(start / H) * H + H;
    for (let at = Math.max(first, Math.floor(deribitListing.at / H) * H + H); at <= end && at <= newest; at += H) {
      if (dropped.has(at)) continue;
      const idx = (((cutoff - at) / H) % 3 + 3) % 3;
      rows.push({
        timestamp: at,
        index_price: 62_500,
        prev_index_price: 62_450,
        interest_1h: DERIBIT_ROWS[idx]!,
        interest_8h: 0.000999,
      });
    }
    return { jsonrpc: '2.0', result: rows.slice(-744) };
  };
  return { read, requests, settle: (at: number) => { newest = at; } };
}

export function deribitFundingListing(coin: 'BTC' | 'ETH' | 'SOL' | 'XRP' | 'DOGE'): FundingContractListing {
  const contractId = `${coin}_USDC-PERPETUAL`;
  const product = {
    venue: 'DERIBIT',
    base: coin,
    quote: 'USDC',
    contractId,
    linear: true,
    live: true,
    listing: deribitListing,
    evidence: 'synthetic official Deribit instrument',
  };
  return mapFundingContracts([{
    symbol: `DERIBIT_FUTURE_${coin}_USDC`,
    exchangeType: 'DERIBIT',
    businessType: 'FUTURE',
    state: 'live',
    delistTime: '0',
  }], [product]).listings[0]!;
}
