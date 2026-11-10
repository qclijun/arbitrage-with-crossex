/** Production discovery shares one native/identity snapshot with legOf and history. */
import { mapFundingContracts, type FundingRuleSymbol, type NativeFundingContract } from './contract-identity';
import { createOfficialPublicReader, type PublicRead } from './official-public';
import { OFFICIAL_INSTRUMENT_VENUES, readOfficialInstruments } from './official-instruments';
import type { FundingHistoryLeg, FundingRuleSegment } from './history';

export function createOfficialFundingCatalog(opts: { rules: () => Promise<FundingRuleSymbol[]>; read?: PublicRead }) {
  const read = opts.read ?? createOfficialPublicReader();
  let native: NativeFundingContract[] = [];
  // Each venue's last successful read: a failed read (often the shared public quota, busy with a
  // history round) is not a delisting, so it neither drops the venue's listings (the refresher would
  // drop their history legs with them) nor fails that round's legs. CrossEx rules still gate liveness.
  const lastRead = new Map<string, NativeFundingContract[]>();
  return {
    async contracts() {
      const rules = await opts.rules();
      if (!Array.isArray(rules)) throw new Error('invalid-crossex-rules');
      const venues = [...new Set(rules.filter((r) => r.businessType === 'FUTURE' && r.state === 'live'
        && (r.delistTime === '0' || r.delistTime == null)).map((r) => r.exchangeType))];
      const results = await Promise.allSettled(venues.map((venue) => readOfficialInstruments(venue, read)));
      results.forEach((r, i) => { if (r.status === 'fulfilled') lastRead.set(venues[i]!, r.value); });
      native = venues.flatMap((venue) => lastRead.get(venue) ?? []);
      const discovery = mapFundingContracts(rules, native);
      for (const rejection of discovery.rejected) {
        const venue = rules.find((r) => r.symbol === rejection.symbol)?.exchangeType;
        const index = venues.indexOf(venue ?? '');
        if (index >= 0 && results[index]?.status === 'rejected') {
          rejection.reason = OFFICIAL_INSTRUMENT_VENUES.includes(venue!) ? 'native-source-failed' : 'native-source-unwired';
        }
      }
      return discovery;
    },
    historyContext(venue: string, contractId: string): { listing: FundingHistoryLeg['listing']; rules: FundingRuleSegment[] } | null {
      const hits = (lastRead.get(venue) ?? []).filter((n) => n.contractId === contractId && n.live);
      if (hits.length !== 1) return null;
      // Current instrument descriptions do not establish historical cadence.
      // The official history source adds separately reviewed policies after
      // this native-contract check; metadata itself is never backdated.
      const rules: FundingRuleSegment[] = [];
      return { listing: hits[0]!.listing, rules };
    },
  };
}
