/** Production discovery shares one native/identity snapshot with legOf and history. */
import { mapFundingContracts, type FundingContractFailure, type FundingRuleSymbol, type NativeFundingContract } from './contract-identity';
import { safeHistoryErrorDetail } from './history-collection';
import { createOfficialPublicReader, type PublicRead } from './official-public';
import { OFFICIAL_INSTRUMENT_VENUES, readOfficialInstruments } from './official-instruments';
import { parseSymbol } from '../numbers';
import { isVenueDisabled } from '../venues';
import type { FundingHistoryLeg, FundingRuleSegment } from './history';
import type { FundingRound } from './round';

export function createOfficialFundingCatalog(opts: {
  rules: () => Promise<FundingRuleSymbol[]>;
  read?: PublicRead;
  now?: () => number;
  disabledVenues?: readonly string[];
  assets?: readonly string[];
}) {
  const read = opts.read ?? createOfficialPublicReader();
  const disabled = opts.disabledVenues ?? [];
  const assetSet = opts.assets ? new Set(opts.assets.map((a) => a.toUpperCase())) : null;
  let native: NativeFundingContract[] = [];
  // Each venue's last successful read: a failed read (often the shared public quota, busy with a
  // history round) is not a delisting, so it neither drops the venue's listings (the refresher would
  // drop their history legs with them) nor fails that round's legs. CrossEx rules still gate liveness.
  const lastRead = new Map<string, NativeFundingContract[]>();
  const lastFailure = new Map<string, FundingContractFailure>();
  return {
    async contracts(round?: FundingRound) {
      const rules = await opts.rules();
      if (!Array.isArray(rules)) throw new Error('invalid-crossex-rules');
      const activeRules = disabled.length
        ? rules.filter((r) => !isVenueDisabled(r.exchangeType, disabled))
        : rules;
      const liveRules = activeRules.filter((r) => r.businessType === 'FUTURE' && r.state === 'live'
        && (r.delistTime === '0' || r.delistTime == null));
      const gateContracts = [...new Set(
        liveRules
          .filter((r) => r.exchangeType === 'GATE')
          .map((r) => parseSymbol(r.symbol))
          .filter((p) => p.business === 'FUTURE' && p.quote === 'USDT' && (!assetSet || assetSet.has(p.base.toUpperCase())))
          .map((p) => `${p.base}_USDT`),
      )];
      const venues = [...new Set(liveRules.map((r) => r.exchangeType))];
      const results = await Promise.allSettled(
        venues.map((venue) => readOfficialInstruments(venue, read, round, venue === 'GATE' ? gateContracts : undefined)),
      );
      results.forEach((r, i) => {
        const venue = venues[i]!;
        if (r.status === 'fulfilled') lastRead.set(venue, r.value);
        else if (OFFICIAL_INSTRUMENT_VENUES.includes(venue)) {
          lastFailure.set(venue, { at: (opts.now ?? Date.now)(), detail: safeHistoryErrorDetail(r.reason) });
        }
      });
      native = venues.flatMap((venue) => lastRead.get(venue) ?? []);
      const discovery = mapFundingContracts(activeRules, native);
      for (const rejection of discovery.rejected) {
        const venue = activeRules.find((r) => r.symbol === rejection.symbol)?.exchangeType;
        const index = venues.indexOf(venue ?? '');
        if (index >= 0 && results[index]?.status === 'rejected') {
          rejection.reason = OFFICIAL_INSTRUMENT_VENUES.includes(venue!) ? 'native-source-failed' : 'native-source-unwired';
        }
      }
      return lastFailure.size ? { ...discovery, failures: Object.fromEntries(lastFailure) } : discovery;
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
