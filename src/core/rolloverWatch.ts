import { materialBorosLeg, MIN_ORDER_VALUE_USD, type RiskBorosPosition } from './risk';
import type { BorosRollSimulation } from './boros/orders';
import { normalizeVenue } from './boros/venue';
import type { BorosRollSimulateResponse } from '../../web/src/api/types';

/** Monitor policy for read-only roll previews; never an execution approval. */
export const ROLL_POLICY = { exitTolerance: 0.005, entryTolerance: 0.0025, gasMinimumUsd: 2, maxProbes: 6,
  probeDecimals: 3, windowDays: 14 } as const;

export type WatchSimulation = BorosRollSimulateResponse & { venue?: BorosRollSimulation | null };
export const watchFinite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
export const sameWatchSize = (v: unknown, size: number) => watchFinite(v) && Math.abs(v - size) <= 1e-9;

/** A row of GET /api/boros/pair/context (`markets` or `spreadMarkets`). */
export interface RollMarket {
  marketId: number; venue: string; base: string; tokenId: number; collateral: string; maturity: number;
  closeOnly: boolean; paused: boolean; spreadVenues?: readonly string[] | null;
}
export interface RollLeg { marketId: number; targetId: number; side: 'LONG' | 'SHORT' }
/** One atomic roll batch: a two-venue pair or a single spread leg. */
export interface RollGroup {
  label: string; collateral: string; oldMaturity: number; newMaturity: number; size: number; legs: RollLeg[];
  /** Σ per-leg notional of the old legs / of same-side holdings already in the targets. */
  remainingUsd: number | null; targetHeldUsd: number | null;
}
export interface RollGroupError { label: string; error: string }
export interface RollSet { maturity: number | null; groups: Array<RollGroup | RollGroupError> }

const sameIdentity = (a: RollMarket, b: RollMarket) => a.tokenId === b.tokenId && a.base.toLowerCase() === b.base.toLowerCase()
  && (a.spreadVenues ? (b.spreadVenues?.map(normalizeVenue).join('|') === a.spreadVenues.map(normalizeVenue).join('|'))
    : !b.spreadVenues && normalizeVenue(a.venue) === normalizeVenue(b.venue));
const sumOrNull = (values: Array<number | null | undefined>) =>
  values.every(watchFinite) ? (values as number[]).reduce((a, b) => a + b, 0) : null;

/**
 * The roll set comes from live positions, not an approved plan: every material
 * leg at the nearest maturity, paired per collateral pool (long/short of equal
 * size; a spread leg stands alone), each mapped to the same market identity at
 * the earliest later maturity every leg of its batch can reach.
 */
export function rollGroups(positions: RiskBorosPosition[], markets: RollMarket[], now: number): RollSet {
  const live = positions.filter(p => materialBorosLeg(p) && watchFinite(p.maturity) && p.maturity > now && p.sizeToken > 0);
  if (!live.length) return { maturity: null, groups: [] };
  const maturity = Math.min(...live.map(p => p.maturity!));
  const byId = new Map(markets.map(m => [m.marketId, m]));
  const due = live.filter(p => p.maturity === maturity);
  const units: RiskBorosPosition[][] = [];
  const groups: RollSet['groups'] = [];
  const singles = due.filter(p => !byId.get(p.marketId)?.spreadVenues);
  units.push(...due.filter(p => byId.get(p.marketId)?.spreadVenues).map(p => [p]));
  const shorts = singles.filter(p => p.side === 'SHORT');
  for (const long of singles.filter(p => p.side === 'LONG')) {
    const i = shorts.findIndex(s => s.marketAcc === long.marketAcc && sameWatchSize(s.sizeToken, long.sizeToken));
    if (i < 0) groups.push({ label: `#${long.marketId}`, error: 'Unpaired leg: no equal-size opposite leg in the same pool' });
    else units.push([long, ...shorts.splice(i, 1)]);
  }
  for (const s of shorts) groups.push({ label: `#${s.marketId}`, error: 'Unpaired leg: no equal-size opposite leg in the same pool' });

  for (const unit of units) {
    const olds = unit.map(p => byId.get(p.marketId));
    const label = unit.map((p, i) => `${olds[i]?.base ?? p.base ?? '?'} ${olds[i]?.spreadVenues?.join('-') ?? olds[i]?.venue ?? p.venue ?? '?'} ${p.side} #${p.marketId}`).join(' / ');
    if (olds.some(m => !m)) { groups.push({ label, error: 'Held market missing from the Boros market list' }); continue; }
    const candidates = olds.map(old => markets.filter(m => m.maturity > maturity && !m.closeOnly && !m.paused && sameIdentity(old!, m)));
    const common = [...new Set(candidates[0].map(m => m.maturity))].filter(t => candidates.every(c => c.some(m => m.maturity === t))).sort((a, b) => a - b)[0];
    const targets = common === undefined ? [] : candidates.map(c => c.filter(m => m.maturity === common));
    if (!targets.length || targets.some(t => t.length !== 1)) {
      groups.push({ label, error: common === undefined ? 'No later tradable market with the same identity' : 'Ambiguous target market' });
      continue;
    }
    if (olds.some((m, i) => m!.collateral !== targets[i][0].collateral || m!.collateral !== olds[0]!.collateral)) {
      groups.push({ label, error: 'Collateral differs across legs or targets' }); continue;
    }
    const legs = unit.map((p, i) => ({ marketId: p.marketId, targetId: targets[i][0].marketId, side: p.side }));
    groups.push({ label: `${label} → ${legs.map(l => '#' + l.targetId).join(' / ')}`, collateral: olds[0]!.collateral,
      oldMaturity: maturity, newMaturity: common!, size: unit[0].sizeToken, legs,
      remainingUsd: sumOrNull(unit.map(p => p.notionalUsd)),
      targetHeldUsd: sumOrNull(legs.map(l => positions.filter(p => p.marketId === l.targetId && p.side === l.side)
        .reduce<number | null>((sum, p) => sum === null || !watchFinite(p.notionalUsd) ? null : sum + p.notionalUsd, 0))) });
  }
  return { maturity, groups };
}

export function watchRequest(address: string, group: RollGroup, size: number) {
  return { address, exit: { legs: group.legs.map(l => ({ marketId: l.marketId,
    direction: l.side === 'LONG' ? 'short' : 'long', size, slippageApr: ROLL_POLICY.exitTolerance })) },
  entry: { legs: group.legs.map(l => ({ marketId: l.targetId,
    direction: l.side.toLowerCase(), size, slippageApr: ROLL_POLICY.entryTolerance })) } };
}

export function watchPreview(sim: WatchSimulation, group: RollGroup, size: number, now: number) {
  if (!watchFinite(sim.simulatedAtMs) || sim.simulatedAtMs / 1000 > now || now - sim.simulatedAtMs / 1000 > 120
    || !Array.isArray(sim.gate?.blockers) || !Array.isArray(sim.gate?.warnings)) throw new Error('Invalid/stale batch snapshot');
  const n = group.legs.length;
  const legs = [...sim.exit.simulation.legs, ...sim.entry.simulation.legs];
  if (legs.length !== 2 * n || legs.some((l, i) => {
    const p = group.legs[i % n], close = i < n;
    const direction = close ? p.side === 'LONG' ? 'short' : 'long' : p.side.toLowerCase();
    return l.marketId !== (close ? p.marketId : p.targetId) || l.direction !== direction
      || !sameWatchSize(Math.abs(l.sizing.deltaSize), size) || l.sizing.orderSide !== direction
      || !sameWatchSize(l.slippageApr, close ? ROLL_POLICY.exitTolerance : ROLL_POLICY.entryTolerance);
  }) || sim.exit.simulation.collateral !== group.collateral || sim.entry.simulation.collateral !== group.collateral
    || Math.abs(sim.simulatedAtMs / 1000 + sim.entry.simulation.secondsToMaturity - group.newMaturity) > 120
    || Math.abs(sim.simulatedAtMs / 1000 + sim.exit.simulation.secondsToMaturity - group.oldMaturity) > 120) {
    throw new Error('Roll plan, size, tolerance or maturity mismatch');
  }
  const depths = legs.map(l => ['ok', 'insufficient-depth'].includes(l.bookStatus) && watchFinite(l.sizeWithinTolerance)
    && l.sizeWithinTolerance >= 0 ? l.sizeWithinTolerance : null);
  const depth = depths.every(watchFinite) ? Math.min(...depths) : null;
  const venue = sim.venue, margin = sim.gate.margin;
  const venueComplete = Boolean(venue && ['Succeed', 'Refused'].includes(venue.status) && venue.orders.length === 2 * n
    && venue.orders.every((o, i) => o.marketId === legs[i].marketId && o.action === (i < n ? 'close' : 'open')));
  const ready = !venueComplete ? null : venue!.status === 'Refused' || sim.gate.blockers.length > 0 ? false
    : !watchFinite(sim.gasBalanceUsd) || !watchFinite(margin.availableAfter) || !watchFinite(margin.availableAfterExit)
      || !watchFinite(margin.need) || !watchFinite(margin.shortfall) || depth === null
      || !legs.every(l => watchFinite(l.execApr) && watchFinite(l.midApr) && l.midApr !== 0) ? null
      : venue!.orders.every(o => o.filled && sameWatchSize(o.matchedSize, size) && !o.error)
        && sim.gasBalanceUsd >= ROLL_POLICY.gasMinimumUsd && margin.availableAfter >= 0 && margin.shortfall === 0
        && depth + 1e-9 >= size && legs.every(l => Math.abs(l.execApr! - l.midApr!) <= l.slippageApr + 1e-12);
  return { ready, depth, coverage: depth === null ? null : Math.min(1, depth / size), venueComplete, legs };
}

/** A bounded candidate search; largest verified candidate is not a global maximum.
 * The probe grid is advisory, not a venue lot size or an approved trial size.
 */
export function nextWatchProbe(upper: number, previous: number | null, price: number | null) {
  if (!watchFinite(price) || price <= 0) return null;
  const grid = 10 ** ROLL_POLICY.probeDecimals;
  const size = Math.floor((previous === null ? upper : previous / 2) * grid) / grid;
  return size > 0 && size * price >= MIN_ORDER_VALUE_USD ? size : null;
}

/** What the hedge perps earn if the batch is NOT re-locked: each Boros SHORT leg
 * sits on a short perp (receives that funding), each LONG on a long perp (pays). */
export function floatingCarryApr(group: Pick<RollGroup, 'legs'>, floatingApr: (marketId: number) => number | null | undefined) {
  const rates = group.legs.map(l => floatingApr(l.marketId));
  return rates.every(watchFinite) ? group.legs.reduce((sum, l, i) => sum + (l.side === 'SHORT' ? 1 : -1) * (rates[i] as number), 0) : null;
}
