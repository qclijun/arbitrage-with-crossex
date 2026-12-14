/**
 * Production wiring of the funding opportunities (tickets 09/12/18): one
 * published history cache, its background refresher, and the background market
 * poller, shared by the read-only page and the admission routes. Production
 * supplies official sources and the corroborated contract catalog (ticket 22),
 * and the local history cache file that a restart restores from.
 */
import { nativeFundingId } from '../../core/funding/contract-evidence';
import { FUNDING_FEEDS } from '../../core/funding/feeds';
import { FundingHistoryCache, legKey, type HistoryLegKey } from '../../core/funding/history-cache';
import { createFundingHistoryRefresher, type FundingHistorySource } from '../../core/funding/history-collector';
import { captureHistory, restoredSnapshot, type HistoryPersistence, type PersistedHistory } from '../../core/funding/history-persistence';
import { createFundingMarket, readyListings, type FundingContractListing, type FundingContractsView, type FundingMarketDeps, type FundingMarketView } from '../../core/funding/market';
import { underlyingOf } from '../../core/funding/spreads';
import { FUNDING_ASSETS } from '../../core/coins';
import { parseSymbol } from '../../core/numbers';
import { isVenueDisabled } from '../../core/venues';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A listing's asset: its proven underlying, else its CrossEx symbol's base; null when neither is known. */
export function listingAsset(listing: Pick<FundingContractListing, 'underlying' | 'symbol'>): string | null {
  if (listing.underlying?.id) return listing.underlying.id.toUpperCase();
  return listing.symbol ? underlyingOf(parseSymbol(listing.symbol).base).underlying : null;
}

/** The contracts as the page, the refresher and admission see them: only the listed assets' and enabled venues'. */
export function scopeContracts(
  contracts: FundingContractsView,
  assets: readonly string[],
  disabledVenues: readonly string[] = [],
): FundingContractsView {
  if (contracts.state !== 'ready') return contracts;
  const enabled = (venue: string) => !disabledVenues.length || !isVenueDisabled(venue, disabledVenues);
  const keep = (listing: Pick<FundingContractListing, 'underlying' | 'symbol'>) => assets.includes(listingAsset(listing) ?? '');
  return {
    ...contracts,
    listings: contracts.listings.filter((l) => enabled(l.venue) && keep(l)),
    ...(contracts.rejected
      ? {
          rejected: contracts.rejected.filter(
            (r) => enabled(parseSymbol(r.symbol).exchange) && keep({ underlying: null, symbol: r.symbol }),
          ),
        }
      : {}),
  };
}

export function createFundingServices(opts: { contracts?: FundingMarketDeps['contracts']; sources?: FundingHistorySource[];
  persistence?: HistoryPersistence; assets?: readonly string[]; disabledVenues?: readonly string[] } = {}) {
  const assets = opts.assets ?? FUNDING_ASSETS;
  const disabledVenues = opts.disabledVenues ?? [];
  const history = new FundingHistoryCache();
  const { persistence } = opts;
  // Latest round wins: a save still running when the next round publishes is followed by one more, never a queue.
  let pending: PersistedHistory | null = null;
  let saving = false;
  async function drain(): Promise<void> {
    if (saving || !persistence) return;
    saving = true;
    try {
      for (let state = pending; state; state = pending) {
        pending = null;
        try {
          await persistence.save(state);
          history.setPersistence({ lastSave: { at: Date.now(), outcome: 'saved' } });
        } catch (err) {
          // The published snapshot and page reads are unaffected; only the reason is kept.
          history.setPersistence({ lastSave: { at: Date.now(), outcome: 'failed', reason: message(err) } });
        }
      }
    } finally {
      saving = false;
    }
  }
  let started = false;
  let refresherStarted = false;
  let attempted = new Set<string>();
  function triggerRefresh(): void {
    if (!refresherStarted) return;
    void refresher.runOnce().then(() => {
      if (refresherStarted && listings().some((l) => !attempted.has(legKey(l)))) triggerRefresh();
    });
  }
  const rawContracts = opts.contracts;
  const marketContracts: FundingMarketDeps['contracts'] = rawContracts && disabledVenues.length
    ? async (round) => {
        const result = await rawContracts(round);
        const enabled = (venue: string) => !isVenueDisabled(venue, disabledVenues);
        if (Array.isArray(result)) return result.filter((l) => enabled(l.venue));
        return {
          ...result,
          listings: result.listings.filter((l) => enabled(l.venue)),
          rejected: result.rejected.filter((r) => enabled(parseSymbol(r.symbol).exchange)),
        };
      }
    : rawContracts;
  const allMarket = createFundingMarket({
    contracts: marketContracts,
    feeds: FUNDING_FEEDS,
    onRound: () => {
      if (refresherStarted && listings().some((l) => !attempted.has(legKey(l)))) triggerRefresh();
    },
  });
  // The catalog is replaced, never mutated, so its scoped copy is made once per catalog read.
  let scoped: { from: FundingContractsView; to: FundingContractsView } | null = null;
  const contracts = () => {
    const from = allMarket.contracts();
    if (scoped?.from !== from) scoped = { from, to: scopeContracts(from, assets, disabledVenues) };
    return scoped.to;
  };
  const market = { ...allMarket, view: (): FundingMarketView => ({ ...allMarket.view(), contracts: contracts() }) };
  const listings = () => readyListings(contracts());
  const refresher = createFundingHistoryRefresher({
    inferCadence: true,
    cache: history,
    sources: opts.sources ?? [],
    // CEX archives remain serial; HL refreshes peers' recent windows before backfill.
    budget: { venueConcurrency: 1 },
    legs: async () => {
      if (contracts().state === 'cold') throw new Error('contracts-cold');
      const current = listings().map(({ venue, contractId }) => ({ venue, contractId }));
      attempted = new Set(current.map(legKey));
      return current;
    },
    retainedLegs: () => {
      const current = contracts();
      if (current.state !== 'ready') return [];
      const out: HistoryLegKey[] = [];
      for (const r of current.rejected ?? []) {
        if (r.reason !== 'native-source-failed') continue;
        const p = parseSymbol(r.symbol);
        const contractId = p.business === 'FUTURE' ? nativeFundingId(p.exchange, p.base, p.quote) : null;
        if (contractId) out.push({ venue: p.exchange, contractId });
      }
      return out;
    },
    // A feed's next settlement time catches a cadence change before history shows it.
    settlementHints: () => {
      const { current } = allMarket.view();
      return (key) => {
        const quote = current.get(legKey(key));
        return quote ? { intervalHours: quote.intervalHours, nextAt: quote.nextAt ?? null } : null;
      };
    },
    ...(persistence ? { persist: (snapshot) => {
      pending = captureHistory(snapshot);
      void drain();
    } } : {}),
  });
  let restoring: Promise<void> | null = null;
  /** Show the saved snapshot (observation only) before the first round, which reads its legs again. */
  function restore(): Promise<void> {
    if (!persistence) return Promise.resolve();
    restoring ??= persistence.load().then((result) => {
      const at = Date.now();
      if (result.outcome === 'restored') {
        history.restore(restoredSnapshot(result.state));
        history.setPersistence({ restore: { at, outcome: 'restored', legs: result.state.snapshot.legs.size } });
      } else {
        history.setPersistence({ restore: { at, outcome: result.outcome, ...(result.outcome === 'empty' ? {} : { reason: result.reason }) } });
      }
    }, (err) => history.setPersistence({ restore: { at: Date.now(), outcome: 'unavailable', reason: message(err) } }));
    return restoring;
  }
  const legOf = (symbol: string): HistoryLegKey | null => {
    const hits = listings().filter((l) => l.symbol === symbol);
    return hits.length === 1 ? { venue: hits[0]!.venue, contractId: hits[0]!.contractId } : null;
  };
  return {
    async runOnce() {
      await market.runOnce();
      return refresher.runOnce();
    },
    restore,
    opportunities: { history, market },
    funding: { history, legOf },
    start(): void {
      if (started) return;
      started = true;
      // The first history round needs the catalog, rather than publishing an
      // empty cold-start round while native instrument reads are in flight,
      // and the restored records, so it extends them instead of starting over.
      void restore().then(() => {
        if (!started) return;
        market.start();
        return market.runOnce();
      }).then(() => {
        if (!started) return;
        refresherStarted = true;
        refresher.start();
      });
    },
    stop(): void {
      started = false;
      refresherStarted = false;
      market.stop();
      refresher.stop();
    },
  };
}
