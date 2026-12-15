import type { CrossexAccount, Symbol as RuleSymbol } from 'gate-api';
import { plainDecimal } from '../../../core/funding/exact';
import { bookEvidence, feeEvidence, type LegCostEvidence } from '../../../core/funding/cost-evidence';
import type { HistoryLegKey } from '../../../core/funding/history-cache';
import { stableParityRates } from '../../../core/funding/pair-valuation';
import { bucketsFrom, type Bucket, type RateLike } from '../../../core/rebalance/plan';
import type { FxRate, Side } from '../../../core/funding/scenario';
import type { RotateBorrowBucketInput, RotatePairAprInput } from '../../../core/funding/rotate-types';
import { parseSymbol } from '../../../core/numbers';
import { signedPositions } from '../../livePositions';
import { readPairExitMedian7d } from '../book-samples/exit-median';
import { readSpreadHistory, type SpreadHistory } from '../book-samples/median';
import type { BookSampleStore } from '../book-samples/store';
import { raceAbort, type FundingPorts } from '../evidence';
import type { BoardHistory } from '../board';

export interface LivePositionDetail {
  symbol: string;
  qty: string;
  side: Side;
  initialMargin: string;
  positionValue: string;
  leverage: string;
  maxLeverage: string | null;
}

export interface RotateEvidencePorts {
  legOf: FundingPorts['legOf'];
  reads: FundingPorts['reads'];
  bookSamples?: Pick<BookSampleStore, 'read'>;
  historyEvaluate?: Pick<BoardHistory, 'evaluate'>;
  readInterestRates?: () => Promise<RateLike[]>;
}

export interface RotateEvidence {
  readAt: number;
  rules: RuleSymbol[] | null;
  leverageMax: Map<string, number> | null;
  leverage: Record<string, unknown> | null;
  costs: Record<'old' | 'new' | 'retained', LegCostEvidence>;
  account: CrossexAccount | null;
  buckets: RotateBorrowBucketInput[] | null;
  positions: Map<string, string> | null;
  positionDetails: Map<string, LivePositionDetail | null> | null;
  openOrders: Set<string> | null;
  fx: FxRate[] | null;
  oldPairApr: RotatePairAprInput;
  newPairApr: RotatePairAprInput;
  oldExit7dMedBp: string | null;
  newExit7dMedBp: string | null;
  spreadHistoryByMaker: Record<'old' | 'new', SpreadHistory | null>;
  legs: Record<'old' | 'new' | 'retained', HistoryLegKey | null>;
}

const orNull = <T>(p: Promise<T>, signal?: AbortSignal): Promise<T | null> => raceAbort(p, signal).catch(() => null);

function parsePositionDetails(body: unknown): Map<string, LivePositionDetail | null> {
  if (!Array.isArray(body)) throw new Error('positions came back unreadable');
  const out = new Map<string, LivePositionDetail | null>();
  for (const raw of body as Array<Record<string, unknown>>) {
    const symbol = typeof raw.symbol === 'string' ? raw.symbol.toUpperCase() : '';
    if (!symbol) continue;
    const rawQty = String(raw.positionQty ?? '0').trim();
    const posSide = String(raw.positionSide ?? '').toUpperCase();
    const numQty = Number(rawQty);
    if (!Number.isFinite(numQty) || numQty === 0) continue;
    if (out.has(symbol)) {
      out.set(symbol, null);
      continue;
    }
    const isShort = posSide === 'SHORT' || (posSide !== 'LONG' && numQty < 0);
    const absQty = rawQty.startsWith('-') ? rawQty.slice(1) : rawQty;
    const rawVal = raw.positionValue == null ? '' : String(raw.positionValue).trim();
    const absVal = rawVal.startsWith('-') ? rawVal.slice(1) : rawVal;
    const initialMargin = raw.initialMargin == null ? '' : String(raw.initialMargin).trim();
    const leverage = raw.leverage == null ? '' : String(raw.leverage).trim();
    const maxLeverage = raw.maxLeverage == null ? null : String(raw.maxLeverage).trim();
    out.set(symbol, {
      symbol,
      qty: absQty,
      side: isShort ? 'short' : 'long',
      initialMargin,
      positionValue: absVal,
      leverage,
      maxLeverage,
    });
  }
  return out;
}

function readOpenOrders(body: unknown): Set<string> {
  if (!Array.isArray(body)) throw new Error('open orders came back unreadable');
  return new Set((body as Array<{ symbol?: string }>).map((o) => (o.symbol ?? '').toUpperCase()));
}

export function toBorrowInputs(account: CrossexAccount, rates: RateLike[]): RotateBorrowBucketInput[] {
  const buckets: Bucket[] = bucketsFrom(account as never, rates, {});
  return buckets.map((b) => ({
    venue: b.venue,
    coin: b.coin,
    equity: plainDecimal(b.equity) ?? '0',
    borrow: plainDecimal(b.borrow) ?? '0',
    ratePerYear: b.ratePerYear === null ? null : plainDecimal(b.ratePerYear),
  }));
}

function readAprPair(
  history: Pick<BoardHistory, 'evaluate'> | undefined,
  underlying: string,
  shortLeg: HistoryLegKey | null,
  longLeg: HistoryLegKey | null,
  now: number,
): RotatePairAprInput {
  if (!history || !shortLeg || !longLeg) return { apr30d: null, apr7d: null };
  const read = (days: 7 | 30): string | null => {
    const r = history.evaluate({ underlying, short: shortLeg, long: longLeg, days }, now);
    if (!r || !r.historyEligible || r.short.restored || r.long.restored || r.netAnnualized === null) return null;
    return r.netAnnualized;
  };
  return { apr30d: read(30), apr7d: read(7) };
}

export async function gatherRotateEvidence(
  ports: RotateEvidencePorts,
  input: {
    underlying: string;
    changedSide: Side;
    oldSymbol: string;
    newSymbol: string;
    retainedSymbol: string;
    qtyForSamples: string;
    currency: string;
  },
  now: () => number,
  signal?: AbortSignal,
): Promise<RotateEvidence> {
  const readAt = now();
  const { oldSymbol, newSymbol, retainedSymbol } = input;
  const symbols = [...new Set([oldSymbol, newSymbol, retainedSymbol])];
  const { reads } = ports;
  const legs = {
    old: ports.legOf(oldSymbol),
    new: ports.legOf(newSymbol),
    retained: ports.legOf(retainedSymbol),
  };

  const ratesPromise = ports.reads.interestRates
    ? ports.reads.interestRates()
    : ports.readInterestRates
      ? ports.readInterestRates()
      : Promise.reject(new Error('interestRates unavailable'));

  const readBook = (symbol: string) => {
    const { exchange, base, quote } = parseSymbol(symbol.toUpperCase());
    return raceAbort(reads.book(exchange, base, quote), signal).then(
      (res) => bookEvidence(res, exchange, readAt),
      () => ({ status: 'unknown' as const, reason: 'unexpected' }),
    );
  };

  const [rules, leverageMax, leverage, feesRows, oldBook, newBook, retBook, account, rates, rawPositions, openOrders] = await Promise.all([
    orNull(reads.rules(symbols), signal),
    orNull(reads.leverageMax([newSymbol]), signal),
    orNull(reads.leverage([newSymbol]), signal),
    orNull(reads.fees(), signal),
    readBook(oldSymbol),
    readBook(newSymbol),
    readBook(retainedSymbol),
    orNull(reads.account(), signal),
    orNull(ratesPromise, signal),
    orNull(reads.positions(), signal),
    orNull(reads.openOrders().then(readOpenOrders), signal),
  ]);

  const feeFor = (symbol: string) => feeEvidence(feesRows, symbol, { source: 'GET /crossex/fee', at: readAt });
  const [oldFees, newFees, retainedFees] = [feeFor(oldSymbol), feeFor(newSymbol), feeFor(retainedSymbol)];

  let positions: Map<string, string> | null = null;
  let positionDetails: Map<string, LivePositionDetail | null> | null = null;
  if (rawPositions !== null) {
    try {
      positions = signedPositions(rawPositions);
      positionDetails = parsePositionDetails(rawPositions);
    } catch {
      positions = null;
      positionDetails = null;
    }
  }

  const buckets = account && rates ? toBorrowInputs(account, rates) : null;
  const fx = stableParityRates(symbols.map((s) => parseSymbol(s).quote), input.currency, readAt);

  const oldPair = input.changedSide === 'short'
    ? { short: legs.old, long: legs.retained }
    : { short: legs.retained, long: legs.old };
  const newPair = input.changedSide === 'short'
    ? { short: legs.new, long: legs.retained }
    : { short: legs.retained, long: legs.new };

  const oldPairApr = readAprPair(ports.historyEvaluate, input.underlying, oldPair.short, oldPair.long, readAt);
  const newPairApr = readAprPair(ports.historyEvaluate, input.underlying, newPair.short, newPair.long, readAt);

  const pOld = parseSymbol(oldSymbol);
  const pNew = parseSymbol(newSymbol);
  const pRet = parseSymbol(retainedSymbol);

  const readExit = (s: ReturnType<typeof parseSymbol>, l: ReturnType<typeof parseSymbol>, makerSide: Side) =>
    readPairExitMedian7d(ports.bookSamples, {
      base: input.underlying,
      shortVenue: s.exchange,
      shortQuote: s.quote,
      longVenue: l.exchange,
      longQuote: l.quote,
      makerSide,
      qty: input.qtyForSamples,
      nowMs: readAt,
    })?.closeMakerExit7dMedBp ?? null;

  const oldExit7dMedBp = input.changedSide === 'short' ? readExit(pOld, pRet, 'short') : readExit(pRet, pOld, 'long');
  const newExit7dMedBp = input.changedSide === 'short' ? readExit(pNew, pRet, 'short') : readExit(pRet, pNew, 'long');

  const spreadFor = (maker: ReturnType<typeof parseSymbol>, hedge: ReturnType<typeof parseSymbol>) => {
    if (!ports.bookSamples) return null;
    try {
      return readSpreadHistory(ports.bookSamples, {
        base: input.underlying,
        makerVenue: maker.exchange,
        makerQuote: maker.quote,
        hedgeVenue: hedge.exchange,
        hedgeQuote: hedge.quote,
        nowMs: readAt,
      });
    } catch {
      return null;
    }
  };

  return {
    readAt,
    rules,
    leverageMax,
    leverage,
    costs: {
      old: { fees: oldFees, book: oldBook },
      new: { fees: newFees, book: newBook },
      retained: { fees: retainedFees, book: retBook },
    },
    account,
    buckets,
    positions,
    positionDetails,
    openOrders,
    fx,
    oldPairApr,
    newPairApr,
    oldExit7dMedBp,
    newExit7dMedBp,
    spreadHistoryByMaker: {
      old: spreadFor(pOld, pNew),
      new: spreadFor(pNew, pOld),
    },
    legs,
  };
}
