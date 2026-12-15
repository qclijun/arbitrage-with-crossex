import type { Symbol as RuleSymbol } from 'gate-api';
import { FUNDING_ASSETS } from '../../../core/coins';
import { add, cmp, div, exact, decimal } from '../../../core/funding/exact';
import type {
  RotateBorrowResult,
  RotateEconomicsResult,
  RotateLegSpec,
  RotateMarginResult,
  RotateRiskTag,
  RotateRuleInput,
  RotateSizingWarning,
} from '../../../core/funding/rotate-types';
import type { BookEvidence, Side } from '../../../core/funding/scenario';
import { underlyingOf } from '../../../core/funding/spreads';
import { parseSymbol } from '../../../core/numbers';
import { isVenueDisabled } from '../../../core/venues';
import { fx, fxMin, fxStr } from '../../../engine/fx';
import { sameLeverage } from '../../../engine/leverage';
import type { Reconciliation } from '../../../engine/slice-reconcile';
import type { SliceView } from '../../../engine/slices';
import type { LegSpec } from '../../../engine/types';
import { ACKNOWLEDGED } from '../acknowledged';
import type { Blocker, LedgerView } from '../gates';
import type { TargetSliceOption } from './request';

export interface RotateExecutionTimeHint {
  samples: number;
  medianMs: number;
  maxMs: number;
}

export interface RotateLedgerView extends LedgerView {
  hasActiveDeal(sliceId: string): boolean;
  reducible(sliceId: string): Record<string, { qty: string; reserved: string; reducible: string }>;
  allSlices(): SliceView[];
}

const TWO = exact('2')!;

export function midOfBook(b: BookEvidence): string | null {
  if (b.status !== 'known' || !b.bids.length || !b.asks.length) return null;
  const bid = exact(b.bids[0]![0]);
  const ask = exact(b.asks[0]![0]);
  if (!bid || !ask) return null;
  return decimal(div(add(bid, ask), TWO), 6);
}

export function spreadBpOfBook(b: BookEvidence): string | null {
  if (b.status !== 'known' || !b.bids.length || !b.asks.length) return null;
  const bid = Number(b.bids[0]![0]);
  const ask = Number(b.asks[0]![0]);
  if (!(bid > 0) || !(ask > 0) || bid > ask) return null;
  return (((ask - bid) / ((bid + ask) / 2)) * 10_000).toFixed(4);
}

export function toEngineLegSpec(spec: RotateLegSpec, reduceOnly?: boolean): LegSpec {
  return {
    contract: spec.contract,
    side: spec.side,
    lot: spec.lot,
    minSize: spec.minSize,
    minNotional: spec.minNotional,
    tick: spec.tick,
    ...(reduceOnly ? { reduceOnly: true } : {}),
  };
}

export function toRuleInput(symbol: string, rules: RuleSymbol[] | null): RotateRuleInput | null {
  const row = rules?.find((r) => r.symbol?.toUpperCase() === symbol.toUpperCase());
  if (!row) return null;
  return {
    symbol: row.symbol ?? symbol,
    state: row.state,
    businessType: row.businessType,
    lotSize: row.lotSize,
    minSize: row.minSize,
    minNotional: row.minNotional,
    tickSize: row.tickSize,
    maxMarketSize: row.maxMarketSize,
    maxLimitSize: row.maxLimitSize,
  };
}

export function maxDecimal(a: string, b: string): string {
  const ea = exact(a);
  const eb = exact(b);
  if (!ea) return b;
  if (!eb) return a;
  return cmp(ea, eb) >= 0 ? a : b;
}

export function buildTargetSliceOptions(input: {
  fromSliceId: string;
  shortContract: string;
  longContract: string;
  positions: Map<string, string> | null;
  ledger: {
    hasActiveDeal(sliceId: string): boolean;
    allSlices(): SliceView[];
    reconcile(contract: string, actual: string): Reconciliation | null;
  };
}): {
  options: TargetSliceOption[];
  defaultTargetMode: 'new' | 'add';
  defaultTargetSliceId: string | null;
} {
  const sUpper = input.shortContract.toUpperCase();
  const lUpper = input.longContract.toUpperCase();
  const options: TargetSliceOption[] = [];
  for (const slice of input.ledger.allSlices()) {
    if (slice.id === input.fromSliceId || slice.kind !== 'funding-two-leg' || slice.legs.length !== 2) continue;
    const sLeg = slice.legs.find((l) => l.side === 'short');
    const lLeg = slice.legs.find((l) => l.side === 'long');
    if (!sLeg || !lLeg) continue;
    if (sLeg.contract.toUpperCase() !== sUpper || lLeg.contract.toUpperCase() !== lUpper) continue;
    if (fx(sLeg.qty) <= 0n && fx(lLeg.qty) <= 0n) continue;

    let disabledReason: string | null = null;
    if (input.ledger.hasActiveDeal(slice.id)) {
      disabledReason = 'active-deal-in-flight';
    } else if (!input.positions) {
      disabledReason = 'positions-unknown';
    } else {
      const sRec = input.ledger.reconcile(sUpper, input.positions.get(sUpper) ?? '0');
      const lRec = input.ledger.reconcile(lUpper, input.positions.get(lUpper) ?? '0');
      if (sRec?.status !== 'reconciled' || lRec?.status !== 'reconciled') {
        disabledReason = 'contract-unreconciled';
      }
    }
    options.push({
      sliceId: slice.id,
      shortContract: sUpper,
      longContract: lUpper,
      shortQty: sLeg.qty,
      longQty: lLeg.qty,
      eligible: disabledReason === null,
      disabledReason,
    });
  }
  const eligible = options.filter((o) => o.eligible);
  const defaultTargetMode: 'new' | 'add' = eligible.length === 1 ? 'add' : 'new';
  const defaultTargetSliceId = eligible.length === 1 ? eligible[0]!.sliceId : null;
  return { options, defaultTargetMode, defaultTargetSliceId };
}

export function collectRotateFlags(input: {
  retainedSymbol: string;
  newSymbol: string;
  currentNewLeverage: string | null;
  newLegLeverage: string;
  remnantWarnings: RotateSizingWarning[];
  economics: RotateEconomicsResult;
  borrow: RotateBorrowResult;
  margin: RotateMarginResult;
}): { riskTags: RotateRiskTag[]; warnings: string[] } {
  const retExchange = input.retainedSymbol ? parseSymbol(input.retainedSymbol).exchange : null;
  const riskTags: RotateRiskTag[] = [];
  const warnings: string[] = [...ACKNOWLEDGED];
  if (retExchange && isVenueDisabled(retExchange)) {
    riskTags.push('retained-venue-disabled');
    warnings.push(`retained-venue-disabled:${input.retainedSymbol}`);
  }
  if (input.currentNewLeverage !== null && !sameLeverage(input.currentNewLeverage, input.newLegLeverage)) {
    warnings.push(`leverage-change:${input.newSymbol}:${input.currentNewLeverage}->${input.newLegLeverage}`);
  }
  for (const w of input.remnantWarnings) warnings.push(w.code);
  if (input.economics.status === 'known' && input.economics.exitSource === 'live-book-taker-fallback') {
    riskTags.push('exit-live-fallback');
    warnings.push('exit-cost-live-fallback');
  }
  if (input.economics.status === 'known' && input.economics.aprStatus === 'unknown') {
    riskTags.push('apr-unknown');
    warnings.push('apr-unknown');
  }
  if (input.borrow.status === 'known') {
    if (input.borrow.highBorrowThinBuckets.length) {
      riskTags.push('high-borrow-thin-bucket');
      warnings.push('high-borrow-thin-bucket');
    }
    if (input.borrow.expandsUsdtDebt) {
      riskTags.push('expands-usdt-debt');
      warnings.push('expands-usdt-debt');
    }
  }
  if (input.margin.status === 'WARN' || input.margin.status === 'RISK_REDUCTION_ONLY') {
    riskTags.push('im-warn-zone');
    warnings.push(input.margin.status === 'RISK_REDUCTION_ONLY' ? 'im-risk-reduction-only' : 'im-warn-zone');
  }
  return { riskTags, warnings };
}

const SIGN: Record<Side, 1n | -1n> = { short: -1n, long: 1n };

export function validateRotateSourceSlice(input: {
  fromSliceId: string;
  retainedSide: Side;
  changedSide: Side;
  newSymbol: string;
  newLegContractId: string | null;
  provenNewLeg: { venue: string; contractId: string } | null;
  sourceSlice: SliceView | null;
  ledger: RotateLedgerView;
  blockers: Blocker[];
}) {
  const push = (code: string, message: string) => input.blockers.push({ code, message });
  const newParsed = parseSymbol(input.newSymbol);
  const newUnit = underlyingOf(newParsed.base);
  const newVenue = newParsed.exchange.toUpperCase();

  let oldSymbol = '';
  let retainedSymbol = '';
  let oldReducible = '0';
  let retainedReducible = '0';
  let sourceSliceQty = '0';
  let maxRotatableQty = '0';

  if (!input.sourceSlice) {
    push('unknown-slice', `unknown slice ${input.fromSliceId}`);
  } else if (input.sourceSlice.kind !== 'funding-two-leg' || input.sourceSlice.legs.length !== 2) {
    push('slice-unsupported', `slice ${input.sourceSlice.id} is not a two-leg funding-two-leg slice`);
  } else {
    const retLeg = input.sourceSlice.legs.find((l) => l.side === input.retainedSide);
    const oldLeg = input.sourceSlice.legs.find((l) => l.side === input.changedSide);
    if (!retLeg || !oldLeg) {
      push('slice-invalid-legs', `slice ${input.sourceSlice.id} lacks expected short/long legs`);
    } else {
      oldSymbol = oldLeg.contract.toUpperCase();
      retainedSymbol = retLeg.contract.toUpperCase();
      sourceSliceQty = oldLeg.qty;
      const room = input.ledger.reducible(input.sourceSlice.id);
      oldReducible = room[oldLeg.leg]?.reducible ?? '0';
      retainedReducible = room[retLeg.leg]?.reducible ?? '0';
      maxRotatableQty = fxStr(fxMin(fx(oldReducible), fx(retainedReducible)));
      if (input.ledger.hasActiveDeal(input.sourceSlice.id)) {
        push('slice-in-flight', `slice ${input.sourceSlice.id} already has an active deal in flight`);
      }
    }
  }

  const oldParsed = oldSymbol ? parseSymbol(oldSymbol) : null;
  const retParsed = retainedSymbol ? parseSymbol(retainedSymbol) : null;
  const underlying = retParsed ? underlyingOf(retParsed.base).underlying : newUnit.underlying;

  if (oldSymbol && retainedSymbol) {
    const oldUnit = underlyingOf(oldParsed!.base);
    const retUnit = underlyingOf(retParsed!.base);
    if (
      newUnit.multiplier !== 1 || oldUnit.multiplier !== 1 || retUnit.multiplier !== 1 ||
      newUnit.underlying !== retUnit.underlying || oldUnit.underlying !== retUnit.underlying ||
      !FUNDING_ASSETS.includes(retUnit.underlying)
    ) {
      push('unit-unsupported', `${input.newSymbol} does not match ${retUnit.underlying} x1 of a supported asset`);
    }
    if (newVenue === retParsed!.exchange.toUpperCase()) {
      push('same-venue-pair', `new changed leg ${newVenue} cannot share venue with retained leg ${retParsed!.exchange}`);
    }
    if (input.newSymbol === oldSymbol || input.newSymbol === retainedSymbol) {
      push('same-contract', `${input.newSymbol} must differ from both existing slice legs`);
    }
  }

  if (isVenueDisabled(newVenue)) {
    push('venue-disabled', `${newVenue} is temporarily disabled for opening`);
  }
  if (input.newLegContractId !== null) {
    const proven = input.provenNewLeg;
    if (!proven || proven.venue !== newVenue || proven.contractId !== input.newLegContractId) {
      push('symbol-unmapped', `${input.newSymbol} is not proven to trade ${newVenue} ${input.newLegContractId}`);
    }
  }

  return {
    newParsed,
    newVenue,
    oldSymbol,
    retainedSymbol,
    oldParsed,
    retParsed,
    underlying,
    oldReducible,
    retainedReducible,
    sourceSliceQty,
    maxRotatableQty,
  };
}

export function checkRotatePositionsAndReconcile(input: {
  oldSymbol: string;
  newSymbol: string;
  retainedSymbol: string;
  changedSide: Side;
  retainedSide: Side;
  sizedQty: string | null;
  positions: Map<string, string> | null;
  openOrders: Set<string> | null;
  ledger: RotateLedgerView;
  blockers: Blocker[];
}): void {
  const push = (code: string, message: string) => input.blockers.push({ code, message });
  const involved = [input.oldSymbol, input.newSymbol, input.retainedSymbol].filter(Boolean);
  const deals = involved.length ? input.ledger.activeDeals(involved) : [];
  if (deals.length) push('active-deal', `an unfinished deal already works these contracts (${deals.join(', ')})`);
  if (!input.openOrders) push('open-orders-unknown', 'open orders could not be read');
  else {
    for (const c of involved) {
      if (input.openOrders.has(c)) push('open-order', `an open order is working on ${c}`);
    }
  }
  if (!input.positions) push('positions-unknown', 'positions could not be read');
  else if (input.oldSymbol && input.retainedSymbol) {
    for (const [c, expectedSide, label] of [
      [input.oldSymbol, input.changedSide, 'old'],
      [input.retainedSymbol, input.retainedSide, 'retained'],
    ] as const) {
      const heldStr = input.positions.get(c) ?? '0';
      const heldFx = fx(heldStr);
      if (heldFx === 0n || (heldFx > 0n ? 1n : -1n) !== SIGN[expectedSide]) {
        push('position-insufficient', `${label} contract ${c} does not hold expected ${expectedSide} position`);
      } else if (input.sizedQty && (heldFx < 0n ? -heldFx : heldFx) < fx(input.sizedQty)) {
        push('position-insufficient', `${c} holds ${heldStr}, below requested ${input.sizedQty}`);
      }
      const rec = input.ledger.reconcile(c, heldStr);
      if (!rec || rec.status !== 'reconciled') {
        push('contract-unreconciled', `${c} is ${rec?.status ?? 'untracked'} in slice ledger`);
      }
    }
    const newHeldStr = input.positions.get(input.newSymbol) ?? '0';
    const newHeldFx = fx(newHeldStr);
    if (newHeldFx !== 0n && (newHeldFx > 0n ? 1n : -1n) !== SIGN[input.changedSide]) {
      push('opposite-position', `${input.newSymbol} holds ${newHeldStr}, opposite to new ${input.changedSide} leg`);
    } else {
      const newRec = input.ledger.reconcile(input.newSymbol, newHeldStr);
      if (newRec !== null && newRec.status !== 'reconciled') {
        push('contract-unreconciled', `${input.newSymbol} is ${newRec.status} in slice ledger`);
      }
    }
  }
}

export type JudgeBlocker = Blocker;
export type JudgeSide = Side;
