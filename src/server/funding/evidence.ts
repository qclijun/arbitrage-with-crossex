/**
 * One fresh, read-only evidence round for a funding preview or acceptance
 * (ticket 12). `readAt` is when the round began: everything it returns is at
 * most as old as that, and the 10 s acceptance limit runs from it. A failed
 * read is recorded as missing (null / UNKNOWN), never filled from a cache or
 * re-stamped.
 * Nothing here writes anywhere.
 */
import type { CrossexAccount, Symbol as RuleSymbol } from 'gate-api';
import { readCostEvidence, type LegCostEvidence } from '../../core/funding/cost-evidence';
import type { HistoryAdmission, HistoryLegKey, HistoryPairRequest } from '../../core/funding/history-cache';
import { stableParityRates } from '../../core/funding/pair-valuation';
import type { FxRate, Side } from '../../core/funding/scenario';
import { parseSymbol } from '../../core/numbers';
import { signedPositions } from '../livePositions';
import { SAMPLED_BOOK_QUOTE } from './book-samples';
import { readSpreadHistory, type SpreadHistory } from './book-samples/median';
import type { BookSampleStore } from './book-samples/store';
import type { Blocker } from './gates';
import type { FundingReads } from './reads';
import { currencyOf, type PreviewRequest } from './request';

/** What the funding admission needs beyond the venue reads. */
export interface FundingPorts {
  history: { recheck(request: HistoryPairRequest & { snapshotId: string }, now: number): HistoryAdmission };
  /** The venue-native contract a CrossEx symbol trades; null when unproven. */
  legOf(symbol: string): HistoryLegKey | null;
  /** Refresh only the CrossEx rules and these venues when their catalog snapshots are too old to open. */
  ensureFresh?: (venues: readonly string[]) => Promise<Blocker[]>;
  /** Synchronous age check immediately before an acceptance write; never refreshes or performs IO. */
  catalogFreshness?: (venues: readonly string[]) => Blocker[];
  reads: FundingReads;
  /** The kept per-minute books behind the entry-spread median; absent, previews have none. */
  bookSamples?: Pick<BookSampleStore, 'read'>;
}

export interface FundingEvidence {
  readAt: number;
  history: HistoryAdmission;
  /** Each requested symbol's proven venue contract (null = unproven). */
  legs: Record<Side, HistoryLegKey | null>;
  rules: RuleSymbol[] | null;
  leverageMax: Map<string, number> | null;
  leverage: Record<string, unknown> | null;
  costs: Record<Side, LegCostEvidence>;
  account: CrossexAccount | null;
  /** Signed net per contract (upper-case). */
  positions: Map<string, string> | null;
  /** Contracts with an open venue order. */
  openOrders: Set<string> | null;
  /** Rates into the common currency (stablecoins at par); null when a quote has none. */
  fx: FxRate[] | null;
  /** The maker/hedge pair's week of book samples; null = no store or unreadable. */
  spreadHistory?: SpreadHistory | null;
}

const orNull = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);

export async function gatherEvidence(ports: FundingPorts, req: PreviewRequest, now: () => number): Promise<FundingEvidence> {
  const readAt = now();
  const symbols = [req.short.symbol, req.long.symbol];
  const { reads } = ports;
  const legs = { short: ports.legOf(req.short.symbol), long: ports.legOf(req.long.symbol) };
  const history = ports.history.recheck({
    underlying: req.underlying, days: req.windowDays, snapshotId: req.snapshotId,
    short: { venue: req.short.venue, contractId: req.short.contractId },
    long: { venue: req.long.venue, contractId: req.long.contractId },
  }, readAt);
  const [rules, leverageMax, leverage, costs, account, positions, openOrders] = await Promise.all([
    orNull(reads.rules(symbols)),
    orNull(reads.leverageMax(symbols)),
    orNull(reads.leverage(symbols)),
    readCostEvidence({ now: () => readAt, listFees: () => reads.fees(), fetchBook: reads.book },
      { short: req.short.symbol, long: req.long.symbol }),
    orNull(reads.account()),
    orNull(reads.positions().then(signedPositions)),
    orNull(reads.openOrders().then(openOrderContracts)),
  ]);
  const { readAt: _r, ...legCosts } = costs;
  const fx = stableParityRates(symbols.map((s) => parseSymbol(s).quote), currencyOf(req), readAt);
  const spreadHistory = spreadHistoryOf(ports.bookSamples, req, readAt);
  return { readAt, history, legs, rules, leverageMax, leverage, costs: legCosts, account, positions, openOrders, fx, spreadHistory };
}

// A week of samples is ~20 000 rows read on the trading loop's thread (~50 ms), and the window
// only moves once a minute: keep each pair's read for the rest of its minute, per store.
const historyCache = new WeakMap<object, { minute: number; pairs: Map<string, SpreadHistory> }>();

function spreadHistoryOf(store: FundingPorts['bookSamples'], req: PreviewRequest, readAt: number): SpreadHistory | null {
  if (!store) return null;
  const maker = parseSymbol(req[req.makerLeg].symbol);
  const hedge = parseSymbol(req[req.makerLeg === 'short' ? 'long' : 'short'].symbol);
  if (SAMPLED_BOOK_QUOTE[maker.exchange] !== maker.quote || SAMPLED_BOOK_QUOTE[hedge.exchange] !== hedge.quote) return null;
  const minute = Math.floor(readAt / 60_000);
  let cached = historyCache.get(store);
  if (cached?.minute !== minute) historyCache.set(store, cached = { minute, pairs: new Map() });
  const key = `${maker.base}|${maker.exchange}|${hedge.exchange}`;
  const hit = cached.pairs.get(key);
  if (hit) return hit;
  try {
    const history = readSpreadHistory(store, { base: maker.base, makerVenue: maker.exchange, hedgeVenue: hedge.exchange, nowMs: readAt });
    cached.pairs.set(key, history);
    return history;
  } catch {
    return null;
  }
}

function openOrderContracts(body: unknown): Set<string> {
  if (!Array.isArray(body)) throw new Error('open orders came back unreadable');
  return new Set((body as Array<{ symbol?: string }>).map((o) => (o.symbol ?? '').toUpperCase()));
}
