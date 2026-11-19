/** Kraken public historical funding rates fixture (`GET /derivatives/api/v4/historicalfundingrates`). */
import { KRAKEN_PERPS } from '../../src/core/funding/contract-evidence';
import { mapFundingContracts } from '../../src/core/funding/contract-identity';
import { KRAKEN_HISTORY_API } from '../../src/core/funding/history-sources';
import type { FundingContractListing } from '../../src/core/funding/market';
import type { PublicRead } from '../../src/core/funding/official-public';

const H = 3_600_000;
const D = 24 * H;
/** Hourly relative rates back from cutoff: +0.000024, 0, -0.000006. Every 3 h nets 0.000018. */
export const KRAKEN_ROWS = [
  { rel: 0.000024, abs: 1.5 },
  { rel: 0, abs: 0 },
  { rel: -0.000006, abs: -0.375 },
] as const;

export const krakenListing = {
  at: Date.parse('2022-03-22T13:15:36Z'),
  evidence: 'GET https://futures.kraken.com/derivatives/api/v3/instruments#fixture openingDate',
};

/**
 * Unpaginated ascending hourly history per `PF_*USD` contract (~370 d back from `cutoff`).
 * `fundingRate` holds large absolute USD amounts; only `relativeFundingRate` is the hourly fraction.
 */
export function krakenHistory(cutoff: number, opts: { fail?: (url: URL) => boolean; drop?: number | number[] } = {}) {
  const requests: string[] = [];
  let newest = cutoff;
  const dropped = new Set(Array.isArray(opts.drop) ? opts.drop : opts.drop !== undefined ? [opts.drop] : []);
  const start = cutoff - 370 * D;
  const read: PublicRead = async (venue, raw) => {
    requests.push(raw);
    const url = new URL(raw);
    if (venue !== 'KRAKEN' || url.pathname !== KRAKEN_HISTORY_API) throw new Error(`unexpected ${raw}`);
    if (opts.fail?.(url)) throw new Error('official-http-502');
    const symbol = url.searchParams.get('symbol');
    if (!symbol || !Object.values(KRAKEN_PERPS).includes(symbol)) {
      return { result: 'error', error: 'invalidArgument', serverTime: new Date(newest).toISOString() };
    }
    const rates: Array<{ timestamp: string; fundingRate: number; relativeFundingRate: number }> = [];
    for (let at = start; at <= newest; at += H) {
      if (dropped.has(at)) continue;
      const idx = (((cutoff - at) / H) % 3 + 3) % 3;
      const row = KRAKEN_ROWS[idx]!;
      rates.push({
        timestamp: new Date(at).toISOString().replace('.000Z', 'Z'),
        fundingRate: row.abs,
        relativeFundingRate: row.rel,
      });
    }
    return { result: 'success', serverTime: new Date(newest + 60_000).toISOString(), rates };
  };
  return { read, requests, settle: (at: number) => { newest = at; } };
}

export function krakenFundingListing(coin: keyof typeof KRAKEN_PERPS): FundingContractListing {
  const contractId = KRAKEN_PERPS[coin]!;
  const product = {
    venue: 'KRAKEN',
    base: coin,
    quote: 'USD',
    contractId,
    linear: true,
    live: true,
    listing: krakenListing,
    evidence: 'synthetic official Kraken instrument',
  };
  return mapFundingContracts([{
    symbol: `KRAKEN_FUTURE_${coin}_USD`,
    exchangeType: 'KRAKEN',
    businessType: 'FUTURE',
    state: 'live',
    delistTime: '0',
  }], [product]).listings[0]!;
}
