/**
 * The live side of the funding opportunities page (ticket 18): the proven
 * contract list and the current-period quotes of the venues it trades, read in
 * the background into memory. The page reads `view()` only, so a browser
 * request never reaches a venue. A failed read keeps the last evidence with its
 * original time; quotes outlive no more than their own funding interval
 * (ranking.ts drops them past it).
 */
import { fundingFeedFailure, type FundingFeedFailure } from './feed-errors';
import type { VenueFundingRate } from './feeds';
import { legKey } from './history-cache';
import type { FundingContractDiscovery, FundingContractFailure, FundingMappingRejection } from './contract-identity';
import type { CurrentFundingRate, LiveFundingContract } from './ranking';
import { createFundingRound, type FundingRound } from './round';

export interface FundingContractListing extends LiveFundingContract {
  /** The CrossEx symbol trading this contract; null when that mapping is unproven. */
  symbol: string | null;
  /** Corroborating CrossEx convention and official native instrument evidence. */
  mappingEvidence?: string;
}

export type FundingContractsView =
  | { state: 'unwired' }
  | { state: 'cold'; lastAttempt: { at: number; ok: false } | null }
  | { state: 'ready'; at: number; listings: FundingContractListing[]; rejected?: FundingMappingRejection[];
    failures?: Record<string, FundingContractFailure>; lastAttempt: { at: number; ok: boolean } };

export interface MarketFeedStatus {
  venue: string;
  ok: boolean;
  /** Last successful read; its quotes are still served after a failure. */
  at: number | null;
  count: number;
  /** An error category, or `no-feed` when no public funding source is wired for the venue. */
  error: string | null;
  /** Latest failed attempt, retained after recovery until this process stops. */
  lastFailure?: FundingFeedFailure;
}

export interface FundingMarketView {
  contracts: FundingContractsView;
  /** Current-period quotes by `legKey`. */
  current: ReadonlyMap<string, CurrentFundingRate>;
  feeds: MarketFeedStatus[];
}

export interface FundingMarketDeps {
  /** Ticket 22's proven contract mapping. Absent, the market is unwired and reads nothing. */
  contracts?: (round?: FundingRound) => Promise<FundingContractListing[] | FundingContractDiscovery>;
  feeds: Record<string, (round?: FundingRound) => Promise<VenueFundingRate[]>>;
  intervalMs?: number;
  now?: () => number;
  onRound?: () => void;
}

/** The proven contracts, or none until they have been read. */
export const readyListings = (contracts: FundingContractsView): FundingContractListing[] =>
  contracts.state === 'ready' ? contracts.listings : [];

interface VenueQuotes {
  at: number;
  quotes: Map<string, CurrentFundingRate>;
}

export function createFundingMarket(deps: FundingMarketDeps) {
  const now = deps.now ?? Date.now;
  let contracts: FundingContractsView = deps.contracts ? { state: 'cold', lastAttempt: null } : { state: 'unwired' };
  const quotes = new Map<string, VenueQuotes>();
  let feeds: MarketFeedStatus[] = [];
  const failures = new Map<string, FundingFeedFailure>();
  let inflight: Promise<void> | null = null;

  async function readContracts(read: NonNullable<FundingMarketDeps['contracts']>, round: FundingRound): Promise<void> {
    try {
      const result = await read(round);
      const listings = Array.isArray(result) ? result : result.listings;
      const rejected = Array.isArray(result) ? [] : result.rejected;
      const failures = !Array.isArray(result) ? result.failures : undefined;
      const attemptedAt = now();
      const at = !Array.isArray(result) && result.readAt !== undefined ? result.readAt : attemptedAt;
      contracts = { state: 'ready', at, listings, rejected, ...(failures ? { failures } : {}), lastAttempt: { at: attemptedAt, ok: true } };
    } catch {
      const lastAttempt = { at: now(), ok: false as const };
      contracts = contracts.state === 'ready' ? { ...contracts, lastAttempt } : { state: 'cold', lastAttempt };
    }
  }

  async function readVenue(venue: string, round: FundingRound): Promise<MarketFeedStatus> {
    const prior = quotes.get(venue);
    const kept = { at: prior?.at ?? null, count: prior?.quotes.size ?? 0 };
    const failed = (failure: FundingFeedFailure): MarketFeedStatus => {
      failures.set(venue, failure);
      return { venue, ok: false, ...kept, error: failure.category, lastFailure: failure };
    };
    const feed = deps.feeds[venue];
    if (!feed) return failed({ at: now(), category: 'no-feed', reason: 'no public funding source is configured' });
    let rows: VenueFundingRate[];
    try {
      rows = await feed(round);
    } catch (err) {
      return failed(fundingFeedFailure(err, now()));
    }
    // A feed that parses to nothing is a broken feed, not a venue with no contracts.
    if (!rows.length) return failed({ at: now(), category: 'empty', reason: 'no valid funding quotes returned' });
    const at = now();
    quotes.set(venue, { at, quotes: new Map(rows.map((r) => [legKey({ venue, contractId: r.contractId }), {
      rate: r.rateText, intervalHours: r.intervalHours, at,
      ...(r.nextFundingTime !== null ? { nextAt: r.nextFundingTime } : {}),
      ...(r.rateCap !== undefined ? { rateCap: r.rateCap } : {}),
      ...(r.rateFloor !== undefined ? { rateFloor: r.rateFloor } : {}),
    }])) });
    const lastFailure = failures.get(venue);
    return { venue, ok: true, at, count: rows.length, error: null, ...(lastFailure ? { lastFailure } : {}) };
  }

  async function round(): Promise<void> {
    if (!deps.contracts) return;
    const scope = createFundingRound();
    await readContracts(deps.contracts, scope);
    if (contracts.state !== 'ready') return;
    const venues = [...new Set(contracts.listings.map((l) => l.venue))].sort();
    for (const venue of quotes.keys()) if (!venues.includes(venue)) quotes.delete(venue);
    for (const venue of failures.keys()) if (!venues.includes(venue)) failures.delete(venue);
    feeds = await Promise.all(venues.map((venue) => readVenue(venue, scope)));
    deps.onRound?.();
  }

  function runOnce(): Promise<void> {
    inflight ??= round().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  let timer: ReturnType<typeof setInterval> | null = null;

  return {
    runOnce,
    /** The contract catalog alone, without copying every quote. */
    contracts: (): FundingContractsView => contracts,
    view(): FundingMarketView {
      const current = new Map<string, CurrentFundingRate>();
      for (const venue of quotes.values()) for (const [key, quote] of venue.quotes) current.set(key, quote);
      return { contracts, current, feeds };
    },
    /** Reads now and every interval; does nothing while unwired. */
    start(): void {
      if (timer || !deps.contracts) return;
      void runOnce();
      timer = setInterval(() => void runOnce(), deps.intervalMs ?? 60_000);
      timer.unref?.();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

export type FundingMarket = ReturnType<typeof createFundingMarket>;
