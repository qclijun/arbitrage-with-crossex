/** Official instrument descriptions; current funding intervals are never historical rules. */
import { createHash } from 'node:crypto';
import { FUNDING_ASSETS } from '../coins';
import type { NativeFundingContract } from './contract-identity';
import type { PublicRead } from './official-public';
import type { FundingRound } from './round';

type Row = Record<string, unknown>;
function rows(value: unknown): Row[] {
  if (!Array.isArray(value) || value.some((r) => !r || typeof r !== 'object' || Array.isArray(r))) throw new Error('invalid-instruments');
  return value as Row[];
}
function listed(value: unknown, evidence: string): NativeFundingContract['listing'] {
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^\d+$/.test(String(value))) return null;
  const at = Number(value);
  return Number.isSafeInteger(at) && at > 0 ? { at, evidence } : null;
}

export const OFFICIAL_INSTRUMENT_VENUES = ['BINANCE', 'ASTER', 'OKX', 'BYBIT', 'HYPERLIQUID', 'GATE', 'LIGHTER', 'KRAKEN', 'DERIBIT'];
export const GATE_CONTRACT_URL = (contract: string): string =>
  `https://api.gateio.ws/api/v4/futures/usdt/contracts/${encodeURIComponent(contract)}`;
export const DEFAULT_GATE_CONTRACTS: readonly string[] = FUNDING_ASSETS.map((asset) => `${asset}_USDT`);
const INSTRUMENT_TIMEOUT_MS = 10_000;
export async function readOfficialInstruments(
  venue: string,
  read: PublicRead,
  round?: FundingRound,
  contracts?: readonly string[],
): Promise<NativeFundingContract[]> {
  if (venue === 'GATE') {
    const wanted = contracts ?? DEFAULT_GATE_CONTRACTS;
    if (!wanted.length) return [];
    if (round) round.gateContractList = wanted;
    const fetch = () => Promise.all(wanted.map(async (contract) => {
      const row = await read(venue, GATE_CONTRACT_URL(contract), AbortSignal.timeout(INSTRUMENT_TIMEOUT_MS));
      if (!row || typeof row !== 'object' || Array.isArray(row) || (row as Row).name !== contract) {
        throw new Error('invalid-instruments');
      }
      return row as Row;
    }));
    const data = await (round ? round.gateContracts(fetch, (value) => {
      // Reject incomplete payloads before caching on the round, allowing the feed its independent retry.
      if (!rows(value).length) throw new Error('empty-instrument-response');
    }) : fetch());
    const records = rows(data);
    if (!records.length) throw new Error('empty-instrument-response');
    const out: NativeFundingContract[] = [];
    for (const r of records) {
      // USDT-settled `direct` contracts are linear; Gate writes create_time in seconds.
      if (typeof r.name !== 'string' || !r.name.endsWith('_USDT') || r.type !== 'direct') continue;
      const evidence = `GET ${GATE_CONTRACT_URL(r.name)}#${createHash('sha256').update(JSON.stringify(r)).digest('hex')}`;
      const created = Number.isSafeInteger(r.create_time) ? (r.create_time as number) * 1000 : null;
      out.push({
        venue,
        contractId: r.name,
        base: r.name.slice(0, -5),
        quote: 'USDT',
        linear: true,
        live: r.status === 'trading' && r.in_delisting !== true,
        listing: listed(created, evidence),
        evidence,
      });
    }
    return out;
  }
  let url: string;
  switch (venue) {
    case 'BINANCE': url = 'https://fapi.binance.com/fapi/v1/exchangeInfo'; break;
    case 'ASTER': url = 'https://fapi.asterdex.com/fapi/v3/exchangeInfo'; break;
    case 'OKX': url = 'https://www.okx.com/api/v5/public/instruments?instType=SWAP'; break;
    case 'BYBIT': url = 'https://api.bybit.com/v5/market/instruments-info?category=linear&limit=1000'; break;
    case 'HYPERLIQUID': url = 'https://api.hyperliquid.xyz/info'; break;
    case 'LIGHTER': url = 'https://mainnet.zklighter.elliot.ai/api/v1/orderBooks'; break;
    case 'KRAKEN': url = 'https://futures.kraken.com/derivatives/api/v3/instruments'; break;
    case 'DERIBIT': url = 'https://www.deribit.com/api/v2/public/get_instruments?currency=USDC&kind=future'; break;
    default: throw new Error('no-official-instrument-source');
  }
  const out: NativeFundingContract[] = [];
  const cursors = new Set<string>();
  for (let page = 0; page < 10; page += 1) {
    const body = venue === 'HYPERLIQUID' ? { type: 'meta' } : undefined;
    const data = await read(venue, url, AbortSignal.timeout(INSTRUMENT_TIMEOUT_MS), body) as any;
    const evidence = `${body ? 'POST' : 'GET'} ${url}${body ? ` ${JSON.stringify(body)}` : ''}#${createHash('sha256').update(JSON.stringify(data)).digest('hex')}`;
    if ((venue === 'OKX' && data?.code !== '0') || (venue === 'BYBIT' && data?.retCode !== 0)
      || (venue === 'LIGHTER' && data?.code !== 200) || (venue === 'KRAKEN' && data?.result !== 'success')
      || (venue === 'DERIBIT' && data?.error !== undefined)) throw new Error('instrument-api-error');
    const records = rows(venue === 'OKX' ? data.data : venue === 'BYBIT' ? data.result?.list
      : venue === 'HYPERLIQUID' ? data?.universe
        : venue === 'LIGHTER' ? data?.order_books : venue === 'KRAKEN' ? data?.instruments
          : venue === 'DERIBIT' ? data?.result : data?.symbols);
    if (!records.length && page === 0) throw new Error('empty-instrument-response');
    for (const r of records) {
      if (venue === 'BINANCE' || venue === 'ASTER') {
        // Each quote's perpetual is its own record (BTCUSDT, BTCUSDC); which quotes map is nativeFundingId's review.
        if (typeof r.symbol !== 'string' || typeof r.baseAsset !== 'string' || typeof r.quoteAsset !== 'string'
          || r.marginAsset !== r.quoteAsset || r.contractType !== 'PERPETUAL'
          || r.underlyingType !== 'COIN') continue;
        out.push({ venue, contractId: r.symbol, base: r.baseAsset, quote: r.quoteAsset, linear: true,
          live: r.status === 'TRADING', listing: listed(r.onboardDate, evidence), evidence });
      } else if (venue === 'OKX') {
        if (typeof r.instId !== 'string' || typeof r.ctValCcy !== 'string' || r.instType !== 'SWAP'
          || r.ctType !== 'linear' || r.settleCcy !== 'USDT') continue;
        out.push({ venue, contractId: r.instId, base: r.ctValCcy, quote: 'USDT', linear: true,
          live: r.state === 'live', listing: listed(r.listTime, evidence), evidence });
      } else if (venue === 'BYBIT') {
        if (typeof r.symbol !== 'string' || typeof r.baseCoin !== 'string' || r.contractType !== 'LinearPerpetual'
          || r.quoteCoin !== 'USDT' || r.settleCoin !== 'USDT') continue;
        out.push({ venue, contractId: r.symbol, base: r.baseCoin, quote: 'USDT', linear: true,
          live: r.status === 'Trading', listing: listed(r.launchTime, evidence), evidence });
      } else if (venue === 'HYPERLIQUID') {
        if (typeof r.name !== 'string' || r.name.includes(':') || !Number.isSafeInteger(r.szDecimals)) continue;
        out.push({ venue, contractId: r.name, base: r.name, quote: 'USDC', linear: true,
          live: r.isDelisted !== true, listing: null, evidence });
      } else if (venue === 'LIGHTER') {
        // Perps settle in USDC; spot books are written BASE/QUOTE.
        if (typeof r.symbol !== 'string' || r.symbol.includes('/') || r.market_type !== 'perp') continue;
        out.push({ venue, contractId: r.symbol, base: r.symbol, quote: 'USDC', linear: true,
          live: r.status === 'active' && r.is_frozen !== true, listing: listed(r.created_at, evidence), evidence });
      } else if (venue === 'KRAKEN') {
        // PF_ perps are linear multi-collateral, one base unit, margined and settled in USD. The record
        // names the base as listed (PF_XBTUSD writes base BTC); `tradeable` alone includes past markets.
        if (typeof r.symbol !== 'string' || !r.symbol.startsWith('PF_') || r.type !== 'flexible_futures'
          || typeof r.base !== 'string' || r.quote !== 'USD' || r.contractSize !== 1) continue;
        out.push({ venue, contractId: r.symbol, base: r.base, quote: 'USD', linear: true,
          live: r.tradeable === true && r.suspended === false,
          listing: listed(typeof r.openingDate === 'string' ? Date.parse(r.openingDate) : null, evidence), evidence });
      } else if (venue === 'DERIBIT') {
        // USDC-settled linear perpetuals only; the name must be exactly BASE_USDC-PERPETUAL.
        if (typeof r.base_currency !== 'string' || r.instrument_name !== `${r.base_currency}_USDC-PERPETUAL` || r.kind !== 'future'
          || r.settlement_period !== 'perpetual' || r.instrument_type !== 'linear' || r.quote_currency !== 'USDC'
          || r.settlement_currency !== 'USDC') continue;
        out.push({ venue, contractId: r.instrument_name, base: r.base_currency, quote: 'USDC', linear: true,
          live: r.is_active === true && r.state === 'open', listing: listed(r.creation_timestamp, evidence), evidence });
      }
    }
    const next: unknown = venue === 'BYBIT' ? data.result?.nextPageCursor : '';
    if (next === '' || next == null) return out;
    if (typeof next !== 'string' || cursors.has(next)) throw new Error('instrument-pagination-stalled');
    cursors.add(next);
    const nextUrl = new URL(url);
    nextUrl.searchParams.set('cursor', next);
    url = nextUrl.toString();
  }
  throw new Error('instrument-page-limit');
}
