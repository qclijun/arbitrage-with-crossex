/** Production discovery shares one native/identity snapshot with legOf and history. */
import { mapFundingContracts, type FundingContractFailure, type FundingContractDiscovery, type FundingRuleSymbol, type NativeFundingContract } from './contract-identity';
import { safeHistoryErrorDetail } from './history-collection';
import { createOfficialPublicReader, type PublicRead } from './official-public';
import { OFFICIAL_INSTRUMENT_VENUES, readOfficialInstruments } from './official-instruments';
import type { FundingHistoryLeg, FundingRuleSegment } from './history';
import type { FundingRound } from './round';

export type OfficialFundingCatalog = ReturnType<typeof createOfficialFundingCatalog>;

export const CATALOG_TTL_MS = 300_000;
export const OPEN_CATALOG_FRESH_MS = 120_000;
export interface CatalogFreshnessBlocker { code: 'catalog-stale' | 'catalog-refresh-failed'; message: string }
interface Snapshot<T> { value: T; at: number }

export function createOfficialFundingCatalog(opts: { rules: () => Promise<FundingRuleSymbol[]>; read?: PublicRead; now?: () => number }) {
  const read = opts.read ?? createOfficialPublicReader();
  const now = opts.now ?? Date.now;
  let rules: Snapshot<FundingRuleSymbol[]> | null = null;
  let rulesInflight: Promise<FundingRuleSymbol[]> | null = null;
  const venueInflight = new Map<string, Promise<boolean>>();
  // Each source's last successful read: failure is not delisting and never re-stamps its evidence.
  const lastRead = new Map<string, Snapshot<NativeFundingContract[]>>();
  const lastAttemptFailed = new Set<string>();
  const lastFailure = new Map<string, FundingContractFailure>();
  const fresh = <T>(snapshot: Snapshot<T> | null | undefined): boolean =>
    snapshot !== null && snapshot !== undefined && now() - snapshot.at < CATALOG_TTL_MS;
  const staleForOpen = <T>(snapshot: Snapshot<T> | null | undefined): boolean =>
    !snapshot || now() - snapshot.at > OPEN_CATALOG_FRESH_MS;
  const venuesOf = (rows: FundingRuleSymbol[]) => [...new Set(rows.filter((r) => r.businessType === 'FUTURE' && r.state === 'live'
    && (r.delistTime === '0' || r.delistTime == null)).map((r) => r.exchangeType))];

  async function fetchRules(): Promise<FundingRuleSymbol[]> {
    if (rulesInflight) return rulesInflight;
    const attempt = (async () => {
      const value = await opts.rules();
      if (!Array.isArray(value)) throw new Error('invalid-crossex-rules');
      rules = { value, at: now() };
      return value;
    })();
    rulesInflight = attempt;
    try {
      return await attempt;
    } finally {
      if (rulesInflight === attempt) rulesInflight = null;
    }
  }

  async function readRules(): Promise<FundingRuleSymbol[]> {
    if (fresh(rules)) return rules!.value;
    const prior = rules;
    try {
      return await fetchRules();
    } catch (err) {
      if (prior) return prior.value;
      throw err;
    }
  }

  async function refreshVenue(venue: string, round?: FundingRound): Promise<boolean> {
    const prior = venueInflight.get(venue);
    if (prior) return prior;
    const attempt = (async () => {
      try {
        const value = await readOfficialInstruments(venue, read, round);
        lastRead.set(venue, { value, at: now() });
        lastAttemptFailed.delete(venue);
        return true;
      } catch (err) {
        lastAttemptFailed.add(venue);
        if (OFFICIAL_INSTRUMENT_VENUES.includes(venue)) {
          lastFailure.set(venue, { at: now(), detail: safeHistoryErrorDetail(err) });
        }
        return false;
      }
    })();
    venueInflight.set(venue, attempt);
    try {
      return await attempt;
    } finally {
      if (venueInflight.get(venue) === attempt) venueInflight.delete(venue);
    }
  }

  function discovery(rows: FundingRuleSymbol[], venues: string[]): FundingContractDiscovery {
    const native = venues.flatMap((venue) => lastRead.get(venue)?.value ?? []);
    const out = mapFundingContracts(rows, native);
    for (const rejection of out.rejected) {
      const venue = rows.find((r) => r.symbol === rejection.symbol)?.exchangeType;
      if (venue && venues.includes(venue) && lastAttemptFailed.has(venue)) {
        rejection.reason = OFFICIAL_INSTRUMENT_VENUES.includes(venue) ? 'native-source-failed' : 'native-source-unwired';
      }
    }
    const sourceTimes = [rules!.at, ...venues.flatMap((venue) => {
      const at = lastRead.get(venue)?.at;
      return at === undefined ? [] : [at];
    })];
    return { ...out, readAt: Math.min(...sourceTimes), ...(lastFailure.size ? { failures: Object.fromEntries(lastFailure) } : {}) };
  }

  function freshnessBlockers(requiredVenues: readonly string[]): CatalogFreshnessBlocker[] {
    const stale = [
      ...(staleForOpen(rules) ? ['RULES'] : []),
      ...[...new Set(requiredVenues)].filter((venue) => staleForOpen(lastRead.get(venue))),
    ];
    return stale.length ? [{ code: 'catalog-stale', message: `catalog is stale for ${stale.join(', ')}` }] : [];
  }

  return {
    async contracts(round?: FundingRound) {
      const rows = await readRules();
      const venues = venuesOf(rows);
      await Promise.all(venues.map((venue) => fresh(lastRead.get(venue)) ? Promise.resolve(true) : refreshVenue(venue, round)));
      return discovery(rows, venues);
    },
    /** The latest in-memory mapping, including a just-refreshed admission source; never performs IO. */
    snapshot(): FundingContractDiscovery | null {
      return rules ? discovery(rules.value, venuesOf(rules.value)) : null;
    },
    freshnessBlockers,
    async ensureFresh(requiredVenues: readonly string[]): Promise<{ blockers: CatalogFreshnessBlocker[] }> {
      const venues = [...new Set(requiredVenues)];
      const failed: string[] = [];
      const tasks: Array<Promise<void>> = [];
      if (staleForOpen(rules)) tasks.push(fetchRules().then(() => {}, () => { failed.push('RULES'); }));
      for (const venue of venues) {
        if (staleForOpen(lastRead.get(venue))) {
          tasks.push(refreshVenue(venue).then((ok) => { if (!ok) failed.push(venue); }));
        }
      }
      await Promise.all(tasks);
      if (failed.length) {
        return { blockers: [{ code: 'catalog-refresh-failed', message: `catalog refresh failed for ${failed.sort().join(', ')}` }] };
      }
      return { blockers: freshnessBlockers(venues) };
    },
    historyContext(venue: string, contractId: string): { listing: FundingHistoryLeg['listing']; rules: FundingRuleSegment[] } | null {
      const hits = (lastRead.get(venue)?.value ?? []).filter((n) => n.contractId === contractId && n.live);
      if (hits.length !== 1) return null;
      // Current instrument descriptions do not establish historical cadence.
      // The official history source adds separately reviewed policies after
      // this native-contract check; metadata itself is never backdated.
      const rules: FundingRuleSegment[] = [];
      return { listing: hits[0]!.listing, rules };
    },
  };
}
