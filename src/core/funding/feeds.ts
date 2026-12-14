/**
 * Per-venue PUBLIC funding-rate feeds for the perp-vs-perp funding view. CrossEx
 * exposes no funding data, so — like the order books in `estimate/books.ts` —
 * each venue's public endpoint is read directly. Binance requests only the
 * configured funding assets; other venues use their bulk endpoints.
 * Parsers are pure and drop rows they can't read; a venue whose feed fails is
 * reported by the caller, never guessed.
 */
import axios from 'axios';
import { backgroundBookRequestOptions } from '../estimate/books';
import { FUNDING_ASSETS } from '../coins';
import { FundingFeedError } from './feed-errors';
import { DEFAULT_GATE_CONTRACTS, GATE_CONTRACT_URL } from './official-instruments';
import type { FundingRound } from './round';

export interface VenueFundingRate {
  /** The venue-native base exactly as CrossEx lists it (kPEPE, 1000PEPE, SHIB1000). */
  base: string;
  /** The contract's quote. Each quote is its own contract and book, never an alias of another. */
  quote: string;
  /** The venue's own contract ID (BTCUSDT, ETH-USDT-SWAP, kPEPE): the key its settled history uses. */
  contractId: string;
  /** Current-period rate, a fraction per funding interval. */
  rate: number;
  /** The same rate as an exact decimal, as the venue wrote it. */
  rateText: string;
  intervalHours: number;
  /** Mark price of one venue contract unit, when the feed carries it. */
  markPrice: number | null;
  /** Unix ms of the next settlement, when the feed says. */
  nextFundingTime: number | null;
  /** Per-contract rate cap as an exact decimal fraction, when published (Binance fundingInfo). */
  rateCap?: string;
  /** Per-contract rate floor as an exact decimal fraction, when published (Binance fundingInfo). */
  rateFloor?: string;
}

/** Bulk feeds are much larger than a book; give them more than the 2.5 s book budget. */
const FEED_TIMEOUT_MS = 10_000;

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const positive = (v: unknown): number | null => {
  const n = num(v);
  return n !== null && n > 0 ? n : null;
};
const rows = (v: unknown): Array<Record<string, unknown>> =>
  Array.isArray(v) ? v.filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null) : [];

/** Exact decimal text of a rate: a decimal string as written, a JSON number written out without an exponent. */
function decimalText(v: unknown): string | null {
  if (typeof v === 'string') return /^-?\d+(?:\.\d+)?$/.test(v) ? v : null;
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(String(v));
  if (!m) return String(v);
  const digits = m[2] + (m[3] ?? '');
  const point = 1 + Number(m[4]);
  if (point <= 0) return `${m[1]}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return `${m[1]}${digits}${'0'.repeat(point - digits.length)}`;
  return `${m[1]}${digits.slice(0, point)}.${digits.slice(point)}`;
}

interface RateBounds {
  rateCap?: string;
  rateFloor?: string;
}

interface BinanceFundingMeta extends RateBounds {
  hours?: number;
}

/** Exact decimal text within sign: non-negative cap, non-positive floor. */
const signedBound = (v: unknown, sign: 1 | -1): string | null => {
  const text = decimalText(v);
  const n = text === null ? null : Number(text);
  return n !== null && Number.isFinite(n) && (sign > 0 ? n >= 0 : n <= 0) ? text : null;
};

/** Parses a Binance/Aster `fundingInfo` row and checks whether interval and optional bounds are valid. */
function parseBinanceInfoRow(r: Record<string, unknown>): { meta: BinanceFundingMeta; valid: boolean } {
  const h = positive(r.fundingIntervalHours);
  const rateCap = signedBound(r.adjustedFundingRateCap, 1);
  const rateFloor = signedBound(r.adjustedFundingRateFloor, -1);
  const valid = h !== null && Number.isSafeInteger(h)
    && (r.adjustedFundingRateCap === undefined || rateCap !== null)
    && (r.adjustedFundingRateFloor === undefined || rateFloor !== null);
  return {
    valid,
    meta: {
      ...(h !== null ? { hours: h } : {}),
      ...(rateCap !== null ? { rateCap } : {}),
      ...(rateFloor !== null ? { rateFloor } : {}),
    },
  };
}

function push(out: VenueFundingRate[], base: string, quote: string, contractId: string, rawRate: unknown,
  intervalHours: number | null, markPrice: unknown, next: unknown, bounds?: RateBounds): void {
  const rate = num(rawRate);
  const rateText = decimalText(rawRate);
  if (!base || rate === null || rateText === null || intervalHours === null || intervalHours <= 0) return;
  out.push({
    base, quote, contractId, rate, rateText, intervalHours, markPrice: positive(markPrice), nextFundingTime: positive(next),
    ...(bounds?.rateCap !== undefined ? { rateCap: bounds.rateCap } : {}),
    ...(bounds?.rateFloor !== undefined ? { rateFloor: bounds.rateFloor } : {}),
  });
}

/** Binance / Aster: premiumIndex (rate, mark) + fundingInfo (interval and caps per contract; 8 h default when absent).
 * Keeps only contracts in one of `quotes`; the symbol is `${base}${quote}`. */
export function parseBinanceStyle(premiumIndex: unknown, fundingInfo: unknown, quotes: readonly string[]): VenueFundingRate[] {
  const info = new Map<string, BinanceFundingMeta>();
  for (const r of rows(fundingInfo)) {
    if (typeof r.symbol !== 'string') continue;
    const { meta } = parseBinanceInfoRow(r);
    if (meta.hours !== undefined || meta.rateCap !== undefined || meta.rateFloor !== undefined) {
      info.set(r.symbol, meta);
    }
  }
  const out: VenueFundingRate[] = [];
  for (const r of rows(premiumIndex)) {
    const symbol = r.symbol;
    const quote = typeof symbol === 'string' ? quotes.find((q) => symbol.endsWith(q)) : undefined;
    if (typeof symbol !== 'string' || quote === undefined) continue;
    const meta = info.get(symbol);
    push(out, symbol.slice(0, -quote.length), quote, symbol, r.lastFundingRate,
      meta?.hours ?? 8, r.markPrice, r.nextFundingTime, meta);
  }
  return out;
}

/** OKX `funding-rate?instId=ANY`: the interval is the gap between the current and previous settlement. */
export function parseOkx(json: unknown): VenueFundingRate[] {
  const out: VenueFundingRate[] = [];
  for (const r of rows((json as { data?: unknown } | null)?.data)) {
    const m = typeof r.instId === 'string' ? /^(.+)-USDT-SWAP$/.exec(r.instId) : null;
    if (!m) continue;
    const current = num(r.fundingTime);
    const prev = num(r.prevFundingTime);
    const hours = current !== null && prev !== null && current > prev ? (current - prev) / 3_600_000 : null;
    push(out, m[1], 'USDT', m[0], r.fundingRate, hours, null, r.fundingTime);
  }
  return out;
}

/** Bybit linear tickers carry the rate, the interval and the mark in one list. */
export function parseBybit(json: unknown): VenueFundingRate[] {
  const out: VenueFundingRate[] = [];
  for (const r of rows((json as { result?: { list?: unknown } } | null)?.result?.list)) {
    if (typeof r.symbol !== 'string' || !r.symbol.endsWith('USDT')) continue;
    push(out, r.symbol.slice(0, -4), 'USDT', r.symbol, r.fundingRate, positive(r.fundingIntervalHour), r.markPrice, r.nextFundingTime);
  }
  return out;
}

/** Gate USDT futures contracts: interval in seconds, next settlement in seconds. */
export function parseGate(json: unknown): VenueFundingRate[] {
  const out: VenueFundingRate[] = [];
  for (const r of rows(json)) {
    if (typeof r.name !== 'string' || !r.name.endsWith('_USDT') || r.in_delisting === true) continue;
    const interval = positive(r.funding_interval);
    const next = positive(r.funding_next_apply);
    push(out, r.name.slice(0, -5), 'USDT', r.name, r.funding_rate, interval === null ? null : interval / 3600, r.mark_price, next === null ? null : next * 1000);
  }
  return out;
}

/** Hyperliquid metaAndAssetCtxs: `[meta, ctxs]` index-aligned; funding is hourly. */
export function parseHyperliquid(json: unknown): VenueFundingRate[] {
  if (!Array.isArray(json) || json.length < 2) return [];
  const universe = rows((json[0] as { universe?: unknown } | null)?.universe);
  const ctxs = rows(json[1]);
  const out: VenueFundingRate[] = [];
  universe.forEach((u, i) => {
    const ctx = ctxs[i];
    if (!ctx || typeof u.name !== 'string' || u.isDelisted === true) return;
    push(out, u.name, 'USDC', u.name, ctx.funding, 1, ctx.markPx, null);
  });
  return out;
}

/** Kraken perpetuals: `relativeFundingRate` is the hourly fraction; Kraken spells BTC as XBT. */
export function parseKraken(json: unknown): VenueFundingRate[] {
  const out: VenueFundingRate[] = [];
  for (const r of rows((json as { tickers?: unknown } | null)?.tickers)) {
    const m = typeof r.symbol === 'string' && r.tag === 'perpetual' ? /^PF_(.+)USD$/.exec(r.symbol) : null;
    if (!m || r.suspended === true) continue;
    push(out, m[1] === 'XBT' ? 'BTC' : m[1], 'USD', m[0], r.relativeFundingRate, 1, r.markPrice, null);
  }
  return out;
}

/** One eighth of an exact decimal, still exact: x / 8 = x × 125 / 1000. */
function eighth(text: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text)!;
  const places = (m[3] ?? '').length + 3;
  const digits = (BigInt(m[2]! + (m[3] ?? '')) * 125n).toString().padStart(places + 1, '0');
  const whole = digits.slice(0, -places);
  const fraction = digits.slice(-places).replace(/0+$/, '');
  return `${m[1]}${whole}${fraction ? `.${fraction}` : ''}`;
}

/** Lighter's funding-rates lists several exchanges; its own rows are an 8 h equivalent
 * (its Hyperliquid rows read exactly 8× Hyperliquid's hourly rate). Lighter settles
 * every hour at one eighth of it: https://docs.lighter.xyz/trading/funding */
export function parseLighter(json: unknown): VenueFundingRate[] {
  const out: VenueFundingRate[] = [];
  for (const r of rows((json as { funding_rates?: unknown } | null)?.funding_rates)) {
    if (r.exchange !== 'lighter' || typeof r.symbol !== 'string') continue;
    const text = decimalText(r.rate);
    if (text !== null) push(out, r.symbol, 'USDC', r.symbol, eighth(text), 1, null, null);
  }
  return out;
}

/** Deribit USDC book summaries: funding accrues continuously and `current_funding` is the instantaneous rate
 * quoted per 8 h, so one hour accrues exactly an eighth of it — the same hour `interest_1h` settles.
 * Inside the damper that instantaneous rate is legitimately zero. `funding_8h` is the window's projected,
 * time-weighted accumulation, not a replacement for the instantaneous quote.
 * https://support.deribit.com/hc/en-us/articles/31424939178397-Funding-Specifications */
export function parseDeribit(json: unknown): VenueFundingRate[] {
  const out: VenueFundingRate[] = [];
  for (const r of rows((json as { result?: unknown } | null)?.result)) {
    const m = typeof r.instrument_name === 'string' ? /^(.+)_USDC-PERPETUAL$/.exec(r.instrument_name) : null;
    const text = m ? decimalText(r.current_funding) : null;
    if (m && text !== null) push(out, m[1]!, 'USDC', m[0], eighth(text), 1, r.mark_price, null);
  }
  return out;
}

async function read(url: string, call: () => Promise<{ data: unknown }>): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    try {
      return (await call()).data;
    } catch (err) {
      // A pooled keep-alive tunnel (GATE_PROXY) can be closed upstream while idle; these reads are idempotent, so retry once.
      if (attempt === 1 && (err as { code?: unknown } | null)?.code === 'ECONNRESET') continue;
      throw new FundingFeedError(url, err, FEED_TIMEOUT_MS);
    }
  }
}

const getJson = (url: string) => read(url, () => axios.get(url, { ...backgroundBookRequestOptions(url), timeout: FEED_TIMEOUT_MS }));
const postJson = (url: string, body: unknown) =>
  read(url, () => axios.post(url, body, { ...backgroundBookRequestOptions(url), timeout: FEED_TIMEOUT_MS }));

async function binanceFunding(): Promise<VenueFundingRate[]> {
  const host = 'https://fapi.binance.com';
  const infoUrl = `${host}/fapi/v1/fundingInfo`;
  const quotes = FUNDING_QUOTES.BINANCE!;
  const symbols = FUNDING_ASSETS.flatMap((asset) => quotes.map((quote) => `${asset}${quote}`));
  // fundingInfo has no symbol filter. A successful read is required before applying the documented 8 h default.
  const [premium, info] = await Promise.all([
    Promise.all(symbols.map(async (symbol) => {
      const url = `${host}/fapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}`;
      return { symbol, url, data: await getJson(url) };
    })),
    getJson(infoUrl),
  ]);
  if (!Array.isArray(info)) throw new FundingFeedError(infoUrl, { code: 'INVALID_RESPONSE' });
  const relevantInfo = rows(info).filter((r) => typeof r.symbol === 'string' && symbols.includes(r.symbol));
  if (relevantInfo.some((r) => !parseBinanceInfoRow(r).valid)) {
    throw new FundingFeedError(infoUrl, { code: 'INVALID_RESPONSE' });
  }
  return premium.map(({ symbol, url, data }) => {
    const rates = parseBinanceStyle([data], relevantInfo, quotes);
    if (rates.length !== 1 || rates[0].contractId !== symbol) throw new FundingFeedError(url, { code: 'INVALID_RESPONSE' });
    return rates[0];
  });
}

/** One bulk read: per-asset tickers burst past Deribit's per-IP budget the engine's book reads share,
 * and one 429 among them failed the venue. A missing rate fails the venue, never reads as zero. */
async function deribitFunding(): Promise<VenueFundingRate[]> {
  const url = 'https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=USDC&kind=future';
  const rates = new Map(parseDeribit(await getJson(url)).map((r) => [r.contractId, r]));
  return FUNDING_ASSETS.map((asset) => {
    const rate = rates.get(`${asset}_USDC-PERPETUAL`);
    if (!rate) throw new FundingFeedError(url, { code: 'INVALID_RESPONSE' });
    return rate;
  });
}

async function binanceStyle(host: string, quotes: readonly string[]): Promise<VenueFundingRate[]> {
  const [premium, info] = await Promise.all([getJson(`${host}/fapi/v1/premiumIndex`), getJson(`${host}/fapi/v1/fundingInfo`)]);
  return parseBinanceStyle(premium, info, quotes);
}

async function gateFunding(round?: FundingRound): Promise<VenueFundingRate[]> {
  const wanted = round?.gateContractList ?? DEFAULT_GATE_CONTRACTS;
  const read = () => Promise.all(wanted.map(async (contract) => {
    const url = GATE_CONTRACT_URL(contract);
    const row = await getJson(url);
    if (!row || typeof row !== 'object' || Array.isArray(row) || (row as { name?: unknown }).name !== contract) {
      throw new FundingFeedError(url, { code: 'INVALID_RESPONSE' });
    }
    return row;
  }));
  return parseGate(await (round ? round.gateContracts(read) : read()));
}

/** Venue → public funding read. */
export const FUNDING_FEEDS: Record<string, (round?: FundingRound) => Promise<VenueFundingRate[]>> = {
  BINANCE: binanceFunding,
  ASTER: () => binanceStyle('https://fapi.asterdex.com', FUNDING_QUOTES.ASTER!),
  OKX: async () => parseOkx(await getJson('https://www.okx.com/api/v5/public/funding-rate?instId=ANY')),
  BYBIT: async () => parseBybit(await getJson('https://api.bybit.com/v5/market/tickers?category=linear')),
  GATE: gateFunding,
  HYPERLIQUID: async () => parseHyperliquid(await postJson('https://api.hyperliquid.xyz/info', { type: 'metaAndAssetCtxs' })),
  KRAKEN: async () => parseKraken(await getJson('https://futures.kraken.com/derivatives/api/v3/tickers')),
  LIGHTER: async () => parseLighter(await getJson('https://mainnet.zklighter.elliot.ai/api/v1/funding-rates')),
  DERIBIT: deribitFunding,
};

/** The quotes whose contracts each feed above prices. A venue may price several; each
 * (venue, quote) contract is a separate book with its own rate, never a stand-in for another. */
export const FUNDING_QUOTES: Record<string, readonly string[]> = {
  BINANCE: ['USDT', 'USDC'], ASTER: ['USDT'], OKX: ['USDT'], BYBIT: ['USDT'], GATE: ['USDT'],
  HYPERLIQUID: ['USDC'], LIGHTER: ['USDC'], KRAKEN: ['USD'], DERIBIT: ['USDC'],
};
