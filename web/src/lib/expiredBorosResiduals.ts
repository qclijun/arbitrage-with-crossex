import { MIN_ORDER_VALUE_USD } from './risk';
import { parseDecimal18 } from '../../../src/core/boros/decimal18';

const SCALE18 = 1_000_000_000_000_000_000n;

interface BorosLeg {
  maturity?: number | null;
  sizeBase?: string | null;
  notionalUsdExact?: string | null;
  spreadVenues?: readonly unknown[] | null;
  base?: string | null;
  side?: string | null;
  venue?: string | null;
  marketId?: number | null;
}

export type ExpiredSourceState = 'verified' | 'mismatch' | 'unknown';

function legSourceKeys(leg: BorosLeg): string[] | null {
  if (!leg.base || (leg.side !== 'LONG' && leg.side !== 'SHORT')) return null;
  if (leg.spreadVenues == null) {
    return leg.venue && /^[A-Z0-9]+$/.test(leg.venue) ? [`${leg.base}:${leg.venue}:${leg.side}`] : null;
  }
  if (leg.spreadVenues.length !== 2 || !leg.spreadVenues.every(v => typeof v === 'string' && /^[A-Z0-9]+$/.test(v))
    || leg.spreadVenues[0] === leg.spreadVenues[1]) return null;
  return [`${leg.base}:${leg.spreadVenues[0]}:${leg.side}`, `${leg.base}:${leg.spreadVenues[1]}:${leg.side === 'SHORT' ? 'LONG' : 'SHORT'}`];
}

/**
 * Classifies Boros legs already past maturity for `hedge.maturity_match`:
 * true when every expired leg's perpetual funding sources are verified
 * covered/closed/floating or when balanced ordinary residuals stay within
 * the minimum order value; false on funding mismatch; null when unverified.
 */
export function expiredBorosResiduals(
  boros: readonly BorosLeg[],
  now: number,
  borosComplete: boolean,
  sourceStates?: ReadonlyMap<string, ExpiredSourceState>,
) {
  const expired = boros.filter(b => b.maturity! <= now);
  const details = expired.map(leg => {
    const date = new Date(leg.maturity! * 1000);
    const maturity = Number.isFinite(date.getTime()) ? date.toISOString() : String(leg.maturity);
    return { label: `${leg.base} ${leg.venue} #${leg.marketId} ${leg.side}`, value: leg.sizeBase ?? null,
      unit: leg.base ?? '', reason: `到期 ${maturity}；名义价值 ${leg.notionalUsdExact ?? 'UNKNOWN'} USD` };
  });
  if (!borosComplete) return { maturityMatch: null, usedFundingEvidence: false, reason: 'Incomplete Boros position maturities', details };
  if (!expired.length) return { maturityMatch: true, usedFundingEvidence: false, reason: '', details };
  const expiredGroups = new Map<string, bigint>();
  let expiredUsd = 0n;
  let valuationComplete = true;
  let ordinary = true;
  for (const leg of expired) {
    const size = parseDecimal18(leg.sizeBase);
    const usd = parseDecimal18(leg.notionalUsdExact);
    if (usd === null || usd < 0n) valuationComplete = false;
    else expiredUsd += usd;
    if (size === null || leg.spreadVenues?.length) { ordinary = false; continue; }
    const key = `${leg.base}:${leg.maturity}`;
    expiredGroups.set(key, (expiredGroups.get(key) ?? 0n) + (leg.side === 'LONG' ? size : -size));
  }
  const balanced = ordinary && [...expiredGroups.values()].every(size => size === 0n);
  const dustOk = balanced && valuationComplete && expiredUsd <= BigInt(MIN_ORDER_VALUE_USD) * SCALE18;
  let hasMismatch = false;
  let hasUnknown = !sourceStates;
  if (sourceStates) {
    for (const leg of expired) {
      const keys = legSourceKeys(leg);
      if (!keys) { hasUnknown = true; continue; }
      for (const key of keys) {
        const st = sourceStates.get(key) ?? 'unknown';
        if (st === 'mismatch') hasMismatch = true;
        else if (st !== 'verified') hasUnknown = true;
      }
    }
  }
  if (hasMismatch) {
    return { maturityMatch: false, usedFundingEvidence: true,
      reason: 'Expired Boros position leaves perpetual funding coverage unmatched or mismatched', details };
  }
  if (!hasUnknown) return { maturityMatch: true, usedFundingEvidence: true, reason: '', details };
  if (dustOk) return { maturityMatch: true, usedFundingEvidence: false, reason: '', details };
  if (!sourceStates) {
    return { maturityMatch: !balanced || expiredUsd > BigInt(MIN_ORDER_VALUE_USD) * SCALE18 ? false : null,
      usedFundingEvidence: false, reason: 'Incomplete funding maturities or expired position USD valuations', details };
  }
  return { maturityMatch: null, usedFundingEvidence: true,
    reason: 'Expired Boros positions exist and current perpetual/slice funding coverage is unverified', details };
}
