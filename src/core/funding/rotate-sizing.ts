import { fx, fxFloorToStep, fxMul, fxStr } from '../../engine/fx';
import { add, cmp, exact, mul, sign, sub } from './exact';
import type {
  RotateExecution,
  RotateLeadLeg,
  RotateLegSpec,
  RotateRuleInput,
  RotateSide,
  RotateSizingBlocker,
  RotateSizingResult,
  RotateSizingWarning,
} from './rotate-types';

/** Canonical non-negative decimal rule string (up to 12 decimals); null when invalid. */
export function rotateRuleDecimal(v: unknown): string | null {
  const text = typeof v === 'number' && Number.isFinite(v) ? String(v) : v;
  if (typeof text !== 'string' || !/^\d+(\.\d{1,12})?$/.test(text)) return null;
  return fxStr(fx(text));
}

const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));

/** Least common multiple of two positive lot sizes using fixed-point bigint arithmetic. */
export function commonLotStep(lotA: string, lotB: string): string | null {
  try {
    const a = fx(lotA);
    const b = fx(lotB);
    if (a <= 0n || b <= 0n) return null;
    return fxStr((a / gcd(a, b)) * b);
  } catch {
    return null;
  }
}

function parseRule(
  rule: RotateRuleInput | null,
  side: 'BUY' | 'SELL',
  out: RotateSizingBlocker[],
): RotateLegSpec | null {
  if (!rule) {
    out.push({ code: 'rules-unknown', message: 'contract rules could not be read' });
    return null;
  }
  const symbol = rule.symbol.toUpperCase();
  if (rule.state !== 'live' || rule.businessType !== 'FUTURE') {
    out.push({ code: 'rules-not-tradable', message: `${symbol} is ${rule.state ?? 'unknown'} ${rule.businessType ?? 'unknown'}` });
    return null;
  }
  const lot = rotateRuleDecimal(rule.lotSize);
  const minSize = rotateRuleDecimal(rule.minSize);
  const tick = rotateRuleDecimal(rule.tickSize);
  const minNotional = rule.minNotional == null ? '0' : rotateRuleDecimal(rule.minNotional);
  if (!lot || fx(lot) <= 0n || minSize === null || minNotional === null || !tick || fx(tick) <= 0n) {
    out.push({ code: 'rules-invalid', message: `${symbol} has unusable size rules` });
    return null;
  }
  return {
    contract: symbol,
    side,
    lot,
    minSize,
    minNotional,
    tick,
    maxMarketSize: rule.maxMarketSize == null ? null : rotateRuleDecimal(rule.maxMarketSize),
    maxLimitSize: rule.maxLimitSize == null ? null : rotateRuleDecimal(rule.maxLimitSize),
  };
}

/** Order direction for each changed leg: closing a short buys, closing a long sells, and vice versa. */
export function changedLegOrderSides(changedSide: RotateSide): { oldSide: 'BUY' | 'SELL'; newSide: 'BUY' | 'SELL' } {
  return changedSide === 'short'
    ? { oldSide: 'BUY', newSide: 'SELL' }
    : { oldSide: 'SELL', newSide: 'BUY' };
}

function checkRemnant(
  code: RotateSizingWarning['code'],
  label: string,
  remaining: bigint,
  spec: RotateLegSpec,
  refPrice: string | null,
  warnings: RotateSizingWarning[],
): void {
  if (remaining <= 0n) return;
  const belowMinSize = remaining < fx(spec.minSize);
  const minNotionalFx = fx(spec.minNotional);
  let belowMinNotional = false;
  if (minNotionalFx > 0n && refPrice !== null) {
    try {
      const rp = fx(refPrice);
      if (rp > 0n && fxMul(remaining, rp) < minNotionalFx) belowMinNotional = true;
    } catch {
      belowMinNotional = false;
    }
  }
  if (belowMinSize || belowMinNotional) {
    warnings.push({
      code,
      remainingQty: fxStr(remaining),
      minSize: spec.minSize,
      minNotional: spec.minNotional,
      message: `${label} ${spec.contract} remaining ${fxStr(remaining)} falls below minSize ${spec.minSize} or minNotional ${spec.minNotional}`,
    });
  }
}

export function sizeRotation(input: {
  requestedQty: string;
  sourceQty: string;
  maxRotatableQty: string;
  changedSide?: RotateSide;
  oldRule: RotateRuleInput | null;
  newRule: RotateRuleInput | null;
  retainedRule?: RotateRuleInput | null;
  retainedSourceQty?: string;
  execution: RotateExecution;
  leadLeg: RotateLeadLeg;
  refPrices: { old: string | null; new: string | null; retained?: string | null };
}): RotateSizingResult {
  const blockers: RotateSizingBlocker[] = [];
  const remnantWarnings: RotateSizingWarning[] = [];
  const { oldSide, newSide } = changedLegOrderSides(input.changedSide ?? 'short');
  const oldSpec = parseRule(input.oldRule, oldSide, blockers);
  const newSpec = parseRule(input.newRule, newSide, blockers);
  if (!oldSpec || !newSpec) {
    return { qty: null, commonStep: null, rounding: null, oldSpec, newSpec, remnantWarnings, blockers };
  }
  const commonStep = commonLotStep(oldSpec.lot, newSpec.lot);
  if (!commonStep) {
    blockers.push({ code: 'lot-incompatible', message: `lots ${oldSpec.lot} and ${newSpec.lot} share no common step` });
    return { qty: null, commonStep: null, rounding: null, oldSpec, newSpec, remnantWarnings, blockers };
  }

  let requestedFx: bigint;
  let maxFx: bigint;
  let sourceFx: bigint;
  try {
    requestedFx = fx(input.requestedQty);
    maxFx = fx(input.maxRotatableQty);
    sourceFx = fx(input.sourceQty);
  } catch {
    blockers.push({ code: 'quantity-invalid', message: 'rotation quantity must be a valid decimal string' });
    return { qty: null, commonStep, rounding: null, oldSpec, newSpec, remnantWarnings, blockers };
  }

  if (requestedFx <= 0n || maxFx <= 0n) {
    blockers.push({ code: 'quantity-non-positive', message: 'rotation quantity and reducible size must be positive' });
    return { qty: null, commonStep, rounding: null, oldSpec, newSpec, remnantWarnings, blockers };
  }
  if (requestedFx > maxFx) {
    blockers.push({
      code: 'quantity-exceeds-reducible',
      message: `requested ${fxStr(requestedFx)} exceeds max rotatable ${fxStr(maxFx)}`,
    });
  }

  const stepFx = fx(commonStep);
  const effectiveInput = requestedFx > maxFx ? maxFx : requestedFx;
  const qtyFx = fxFloorToStep(effectiveInput, stepFx);
  const rounding = qtyFx === requestedFx
    ? null
    : `floored from ${input.requestedQty} to ${fxStr(qtyFx)}: both changed legs trade in steps of ${commonStep}`;

  if (qtyFx <= 0n) {
    blockers.push({
      code: 'quantity-below-lot',
      message: `${input.requestedQty} is below common step ${commonStep}`,
    });
    return { qty: null, commonStep, rounding, oldSpec, newSpec, remnantWarnings, blockers };
  }

  const qtyText = fxStr(qtyFx);
  const entries: Array<{ key: RotateLeadLeg; spec: RotateLegSpec; refPrice: string | null }> = [
    { key: 'old', spec: oldSpec, refPrice: input.refPrices.old },
    { key: 'new', spec: newSpec, refPrice: input.refPrices.new },
  ];
  for (const { key, spec, refPrice } of entries) {
    if (qtyFx < fx(spec.minSize)) {
      blockers.push({
        code: 'quantity-below-minimum',
        message: `${qtyText} is below ${spec.contract} minimum ${spec.minSize}`,
      });
    }
    const isMaker = input.execution === 'maker' && input.leadLeg === key;
    const caps = [spec.maxMarketSize, ...(isMaker ? [spec.maxLimitSize] : [])];
    if (caps.some((c) => c !== null && fx(c) > 0n && qtyFx > fx(c))) {
      blockers.push({
        code: 'quantity-above-maximum',
        message: `${qtyText} exceeds ${spec.contract} maximum order size`,
      });
    }
    if (fx(spec.minNotional) > 0n) {
      if (!refPrice || Number(refPrice) <= 0) {
        blockers.push({
          code: 'min-notional-price-unknown',
          message: `${spec.contract} reference price unavailable for minNotional ${spec.minNotional}`,
        });
      } else {
        const qExact = exact(qtyText);
        const pExact = exact(refPrice);
        const minNotionalExact = exact(spec.minNotional);
        if (!qExact || !pExact || !minNotionalExact || cmp(mul(qExact, pExact), minNotionalExact) < 0) {
          blockers.push({
            code: 'quantity-below-min-notional',
            message: `${spec.contract} needs at least ${spec.minNotional} notional`,
          });
        }
      }
    }
  }

  checkRemnant('old-slice-remnant-unclosable', 'old slice leg', sourceFx - qtyFx, oldSpec, input.refPrices.old, remnantWarnings);
  if (input.retainedRule && input.retainedSourceQty !== undefined) {
    const tmpBlockers: RotateSizingBlocker[] = [];
    const retainedSpec = parseRule(input.retainedRule, oldSide, tmpBlockers);
    if (retainedSpec) {
      try {
        const retRem = fx(input.retainedSourceQty) - qtyFx;
        checkRemnant('retained-slice-remnant-unclosable', 'retained slice leg', retRem, retainedSpec, input.refPrices.retained ?? input.refPrices.old, remnantWarnings);
      } catch {
        // Ignore unparseable optional retained source qty
      }
    }
  }

  return { qty: qtyText, commonStep, rounding, oldSpec, newSpec, remnantWarnings, blockers };
}

/** Maximum batch size <= maxRotatableQty permitted by common lot step and venue caps (for recommendations). */
export function maxRotatableBatchQty(input: {
  maxRotatableQty: string;
  oldRule: RotateRuleInput | null;
  newRule: RotateRuleInput | null;
  execution: RotateExecution;
  leadLeg: RotateLeadLeg;
}): string | null {
  const blockers: RotateSizingBlocker[] = [];
  const oldSpec = parseRule(input.oldRule, 'BUY', blockers);
  const newSpec = parseRule(input.newRule, 'SELL', blockers);
  if (!oldSpec || !newSpec) return null;
  const step = commonLotStep(oldSpec.lot, newSpec.lot);
  if (!step) return null;
  try {
    let cap = fx(input.maxRotatableQty);
    for (const [key, spec] of [['old', oldSpec], ['new', newSpec]] as const) {
      if (spec.maxMarketSize && fx(spec.maxMarketSize) > 0n && fx(spec.maxMarketSize) < cap) {
        cap = fx(spec.maxMarketSize);
      }
      if (input.execution === 'maker' && input.leadLeg === key && spec.maxLimitSize && fx(spec.maxLimitSize) > 0n && fx(spec.maxLimitSize) < cap) {
        cap = fx(spec.maxLimitSize);
      }
    }
    const qty = fxFloorToStep(cap, fx(step));
    if (qty <= 0n || qty < fx(oldSpec.minSize) || qty < fx(newSpec.minSize)) return null;
    return fxStr(qty);
  } catch {
    return null;
  }
}

/**
 * Default Maker leg choice for rotation (Ticket 02):
 * 1. Slower venue (>= 300ms difference in median execution time) rests as Maker.
 * 2. Else lower combined (maker + peer taker) fee rate wins Maker.
 * 3. Else wider live bid-ask spread in bp rests as Maker.
 * 4. Tie-breaker: 'old' (reduces peak IM).
 */
export function pickDefaultRotateLeadLeg(input: {
  oldExecMs: number | null;
  newExecMs: number | null;
  oldMakerFee: string | null;
  oldTakerFee: string | null;
  newMakerFee: string | null;
  newTakerFee: string | null;
  oldSpreadBp: string | null;
  newSpreadBp: string | null;
}): RotateLeadLeg {
  if (input.oldExecMs !== null && input.newExecMs !== null) {
    const diff = input.newExecMs - input.oldExecMs;
    if (Math.abs(diff) >= 300) return diff > 0 ? 'new' : 'old';
  }
  const om = input.oldMakerFee ? exact(input.oldMakerFee) : null;
  const ot = input.oldTakerFee ? exact(input.oldTakerFee) : null;
  const nm = input.newMakerFee ? exact(input.newMakerFee) : null;
  const nt = input.newTakerFee ? exact(input.newTakerFee) : null;
  if (om && ot && nm && nt) {
    const oldMakerTotal = add(om, nt);
    const newMakerTotal = add(nm, ot);
    const diff = sub(newMakerTotal, oldMakerTotal);
    const eps = exact('0.000000000001')!;
    if (sign(diff) < 0 && cmp(sub(oldMakerTotal, newMakerTotal), eps) > 0) return 'new';
    if (sign(diff) > 0 && cmp(diff, eps) > 0) return 'old';
  }
  const os = input.oldSpreadBp ? exact(input.oldSpreadBp) : null;
  const ns = input.newSpreadBp ? exact(input.newSpreadBp) : null;
  if (os && ns && cmp(ns, os) !== 0) {
    return cmp(ns, os) > 0 ? 'new' : 'old';
  }
  return 'old';
}
