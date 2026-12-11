/** The slice ledger's side of deriveAsset: which perp pairs a slice owns,
 * and the floating unit a card shows for them (issue positions-slice-grouping/01). */
import { isQuoteTwin, parseSymbol } from '../../../../src/core/numbers';
import type { AssetPerpOpen } from '../../api/types';
import type { SlicesResponse } from '../../lib/fundingApplicability';
import type { PerpOnlyPair, UnpairedPerp } from './assetModel';
import type { GroupCard, GroupSlice } from './grouping';

export type LedgerSlice = GroupSlice & { reducible: number };

/** Only funding-two-leg slices claim perp pairs; a boros-hedge slice's perps
 * keep pairing with their Boros legs through the solver. A slice with no leg
 * held in this book is left out. A slice naming a USDC twin contract (the
 * reviewed Binance USDC perps the funding page trades) claims that twin perp
 * exactly as it claims a primary one — the twin flag travels with the leg so
 * grouping keeps it out of the Boros solver but inside its own floating card. */
export function ledgerSlices(slices: SlicesResponse['slices'], perps: AssetPerpOpen[], unit: 'base' | 'usd'): LedgerSlice[] {
  const held = (contract: string, side: 'LONG' | 'SHORT') =>
    perps.find((l) => l.side === side && l.symbol.toUpperCase() === contract.toUpperCase());
  const inUnit = (l: AssetPerpOpen, qty: string) => Number(qty) * (unit === 'base' ? 1 : l.notionalUsd / l.qty);
  return slices.flatMap((s) => {
    const long = s.legs.find((l) => l.side === 'long');
    const short = s.legs.find((l) => l.side === 'short');
    const pl = long && held(long.contract, 'LONG');
    const ps = short && held(short.contract, 'SHORT');
    // One held leg is enough: the slice still owns it (grouping keeps it loose).
    const priced = pl ?? ps;
    if (s.kind !== 'funding-two-leg' || s.legs.length !== 2 || !long || !short || !priced) return [];
    const reducible = Math.min(Number(s.reducible[long.leg]?.reducible ?? 0), Number(s.reducible[short.leg]?.reducible ?? 0));
    const legOf = (l: typeof long, p: AssetPerpOpen | undefined) => {
      const { exchange, quote } = parseSymbol(l.contract.toUpperCase());
      return {
        venue: p?.venue ?? exchange,
        size: inUnit(p ?? priced, l.qty),
        // From the held perp when there is one; from the contract itself when
        // the leg is not held (closed, or excluded), so an unheld twin leg can
        // never claim the venue's primary-contract perp instead.
        quoteTwin: p?.quoteTwin ?? isQuoteTwin(exchange, quote),
      };
    };
    return [{ id: s.id, long: legOf(long, pl), short: legOf(short, ps), reducible }];
  });
}

/** A 'floating' card as a perp-only unit with nothing missing: it has no
 * Boros leg by design. */
export function floatingUnit(card: GroupCard, long: UnpairedPerp, short: UnpairedPerp, ledger: LedgerSlice[]): PerpOnlyPair {
  return {
    partKey: `${long.symbol}:${short.symbol}:floating`,
    longVenue: card.longVenue,
    shortVenue: card.shortVenue,
    long,
    short,
    size: card.size,
    unit: long.unit,
    notionalUsd: long.notionalUsd + short.notionalUsd,
    imUsd: long.imUsd + short.imUsd,
    longYu: null,
    shortYu: null,
    missingLong: 0,
    missingShort: 0,
    blockedLong: false,
    blockedShort: false,
    excludedNetsLong: [],
    excludedNetsShort: [],
    otherWay: [],
    offerMaturity: null,
    slices: (card.sliceIds ?? []).map((id) => ({ id, reducible: ledger.find((s) => s.id === id)?.reducible ?? 0 })),
  };
}
