import { add, cmp, decimal, div, exact, mul, sign, sub, type Exact } from './exact';
import type { BookEvidence, FeeEvidence, Level } from './scenario';
import { walk } from './scenario';
import type {
  RotateEconomicsInput,
  RotateEconomicsResult,
  RotatePairAprInput,
  RotatePaybackStatus,
} from './rotate-types';

const TEN_THOUSAND = exact('10000')!;
const TWENTY_THOUSAND = exact('20000')!;
const HUNDRED = exact('100')!;
const DAYS_IN_YEAR = exact('365')!;
const TWO = exact('2')!;
const HORIZONS = ['7', '14', '30'] as const;

interface ParsedBook {
  bids: Array<[Exact, Exact]>;
  asks: Array<[Exact, Exact]>;
  mid: Exact;
}

function parseBook(ev: BookEvidence, label: string): ParsedBook | string {
  if (ev.status !== 'known') return `${label}:book-${ev.reason}`;
  const parseLevels = (rows: Level[]): Array<[Exact, Exact]> | null => {
    const out: Array<[Exact, Exact]> = [];
    for (const [pStr, qStr] of rows) {
      const p = exact(pStr);
      const q = exact(qStr);
      if (!p || !q || sign(p) <= 0 || sign(q) <= 0) return null;
      out.push([p, q]);
    }
    return out;
  };
  const bids = parseLevels(ev.bids);
  const asks = parseLevels(ev.asks);
  if (!bids || !asks) return `${label}:book-invalid`;
  bids.sort((a, b) => cmp(b[0], a[0]));
  asks.sort((a, b) => cmp(a[0], b[0]));
  if (!bids.length || !asks.length) return `${label}:book-one-sided`;
  if (cmp(bids[0]![0], asks[0]![0]) > 0) return `${label}:book-crossed`;
  return { bids, asks, mid: div(add(bids[0]![0], asks[0]![0]), TWO) };
}

function conservativeApr(input: RotatePairAprInput): Exact | null {
  if (input.apr30d === null || input.apr7d === null) return null;
  const a30 = exact(input.apr30d);
  const a7 = exact(input.apr7d);
  if (!a30 || !a7) return null;
  return cmp(a30, a7) <= 0 ? a30 : a7;
}

function feeRate(ev: FeeEvidence, role: 'maker' | 'taker', label: string): Exact | string {
  if (ev.status !== 'known') return `${label}:fee-${ev.reason}`;
  const rate = exact(ev[role]);
  return rate ?? `${label}:fee-invalid`;
}

function execPrice(
  book: ParsedBook,
  orderSide: 'BUY' | 'SELL',
  role: 'maker' | 'taker',
  qty: Exact,
  fixedPrice: Exact | null,
  label: string,
): Exact | string {
  if (role === 'taker') {
    const walked = walk(orderSide === 'BUY' ? book.asks : book.bids, qty);
    return walked ?? `${label}:depth-insufficient`;
  }
  if (fixedPrice !== null) {
    const crosses = orderSide === 'BUY'
      ? cmp(fixedPrice, book.asks[0]![0]) >= 0
      : cmp(fixedPrice, book.bids[0]![0]) <= 0;
    if (crosses) return `${label}:maker-price-crosses-book`;
    return fixedPrice;
  }
  return orderSide === 'BUY' ? book.bids[0]![0] : book.asks[0]![0];
}

function liveTakerExitCost(
  shortBook: ParsedBook,
  longBook: ParsedBook,
  shortTaker: Exact,
  longTaker: Exact,
  qty: Exact,
  label: string,
): Exact | string {
  const shortCloseBuy = walk(shortBook.asks, qty);
  const longCloseSell = walk(longBook.bids, qty);
  if (!shortCloseBuy || !longCloseSell) return `${label}:exit-depth-insufficient`;
  const fees = add(mul(mul(qty, shortCloseBuy), shortTaker), mul(mul(qty, longCloseSell), longTaker));
  // Closing a short buys at shortCloseBuy and closing a long sells at longCloseSell: cost = buy - sell.
  const spreadCost = mul(qty, sub(shortCloseBuy, longCloseSell));
  return add(fees, spreadCost);
}

/**
 * Pure single-leg rotation economics:
 * - Current transition cost = fees + (buyPrice - sellPrice) * qty
 * - Future exit diff = newExitCost - oldExitCost (7d book-samples median if available, else conservative live taker walk)
 * - Net daily delta & payback days (unknown if 30d/7d APR missing or flat borrow unknown)
 */
export function evaluateRotationEconomics(input: RotateEconomicsInput): RotateEconomicsResult {
  const qty = exact(input.qty);
  if (!qty || sign(qty) <= 0) return { status: 'unknown', reason: 'invalid quantity' };
  const fixedPrice = input.makerPrice ? exact(input.makerPrice) : null;
  if (input.makerPrice !== null && (!fixedPrice || sign(fixedPrice) <= 0)) {
    return { status: 'unknown', reason: 'invalid makerPrice' };
  }

  const oldBook = parseBook(input.oldBook, 'old');
  if (typeof oldBook === 'string') return { status: 'unknown', reason: oldBook };
  const newBook = parseBook(input.newBook, 'new');
  if (typeof newBook === 'string') return { status: 'unknown', reason: newBook };
  const retBook = parseBook(input.retainedBook, 'retained');
  if (typeof retBook === 'string') return { status: 'unknown', reason: retBook };

  const oldOrderSide: 'BUY' | 'SELL' = input.changedSide === 'short' ? 'BUY' : 'SELL';
  const newOrderSide: 'BUY' | 'SELL' = input.changedSide === 'short' ? 'SELL' : 'BUY';

  const oldRole: 'maker' | 'taker' = input.execution === 'maker' && input.leadLeg === 'old' ? 'maker' : 'taker';
  const newRole: 'maker' | 'taker' = input.execution === 'maker' && input.leadLeg === 'new' ? 'maker' : 'taker';

  const oldFeeRate = feeRate(input.oldFees, oldRole, 'old');
  if (typeof oldFeeRate === 'string') return { status: 'unknown', reason: oldFeeRate };
  const newFeeRate = feeRate(input.newFees, newRole, 'new');
  if (typeof newFeeRate === 'string') return { status: 'unknown', reason: newFeeRate };
  const oldTakerRate = feeRate(input.oldFees, 'taker', 'old');
  if (typeof oldTakerRate === 'string') return { status: 'unknown', reason: oldTakerRate };
  const newTakerRate = feeRate(input.newFees, 'taker', 'new');
  if (typeof newTakerRate === 'string') return { status: 'unknown', reason: newTakerRate };
  const retTakerRate = feeRate(input.retainedFees, 'taker', 'retained');
  if (typeof retTakerRate === 'string') return { status: 'unknown', reason: retTakerRate };

  const oldPrice = execPrice(oldBook, oldOrderSide, oldRole, qty, oldRole === 'maker' ? fixedPrice : null, 'old');
  if (typeof oldPrice === 'string') return { status: 'unknown', reason: oldPrice };
  const newPrice = execPrice(newBook, newOrderSide, newRole, qty, newRole === 'maker' ? fixedPrice : null, 'new');
  if (typeof newPrice === 'string') return { status: 'unknown', reason: newPrice };

  const oldTakerPrice = execPrice(oldBook, oldOrderSide, 'taker', qty, null, 'old-taker');
  if (typeof oldTakerPrice === 'string') return { status: 'unknown', reason: oldTakerPrice };
  const newTakerPrice = execPrice(newBook, newOrderSide, 'taker', qty, null, 'new-taker');
  if (typeof newTakerPrice === 'string') return { status: 'unknown', reason: newTakerPrice };

  const oldFeeUsd = mul(mul(qty, oldPrice), oldFeeRate);
  const newFeeUsd = mul(mul(qty, newPrice), newFeeRate);
  const buyPrice = oldOrderSide === 'BUY' ? oldPrice : newPrice;
  const sellPrice = oldOrderSide === 'SELL' ? oldPrice : newPrice;
  const basisCostUsd = mul(qty, sub(buyPrice, sellPrice));
  const transitionCostUsd = add(add(oldFeeUsd, newFeeUsd), basisCostUsd);

  const convBuy = oldOrderSide === 'BUY' ? oldTakerPrice : newTakerPrice;
  const convSell = oldOrderSide === 'SELL' ? oldTakerPrice : newTakerPrice;
  const conversionTransitionCostUsd = add(
    add(mul(mul(qty, oldTakerPrice), oldTakerRate), mul(mul(qty, newTakerPrice), newTakerRate)),
    mul(qty, sub(convBuy, convSell)),
  );

  const notionalUsd = mul(qty, retBook.mid);

  // Future exit cost: prefer 7d book-samples median when both pairs have it; else conservative live taker fallback.
  let oldExitCost: Exact;
  let newExitCost: Exact;
  let exitSource: '7d-book-samples' | 'live-book-taker-fallback';
  const oldExitMed = input.oldExit7dMedBp === null ? null : exact(input.oldExit7dMedBp);
  const newExitMed = input.newExit7dMedBp === null ? null : exact(input.newExit7dMedBp);
  const retMakerRate = feeRate(input.retainedFees, 'maker', 'retained');
  const oldMakerRate = feeRate(input.oldFees, 'maker', 'old');
  const newMakerRate = feeRate(input.newFees, 'maker', 'new');
  if (oldExitMed && newExitMed && typeof retMakerRate !== 'string' && typeof oldMakerRate !== 'string' && typeof newMakerRate !== 'string') {
    exitSource = '7d-book-samples';
    // Maker exit pays one maker fee + one taker fee; using conservative min maker+taker sum (matching screen_rotation.py).
    const oldMakerPlusTaker = minExact(
      add(oldMakerRate, retTakerRate),
      add(retMakerRate, oldTakerRate),
    );
    const newMakerPlusTaker = minExact(
      add(newMakerRate, retTakerRate),
      add(retMakerRate, newTakerRate),
    );
    oldExitCost = div(mul(notionalUsd, sub(mul(oldMakerPlusTaker, TEN_THOUSAND), oldExitMed)), TEN_THOUSAND);
    newExitCost = div(mul(notionalUsd, sub(mul(newMakerPlusTaker, TEN_THOUSAND), newExitMed)), TEN_THOUSAND);
  } else {
    exitSource = 'live-book-taker-fallback';
    const oldLive = input.changedSide === 'short'
      ? liveTakerExitCost(oldBook, retBook, oldTakerRate, retTakerRate, qty, 'old-exit')
      : liveTakerExitCost(retBook, oldBook, retTakerRate, oldTakerRate, qty, 'old-exit');
    if (typeof oldLive === 'string') return { status: 'unknown', reason: oldLive };
    const newLive = input.changedSide === 'short'
      ? liveTakerExitCost(newBook, retBook, newTakerRate, retTakerRate, qty, 'new-exit')
      : liveTakerExitCost(retBook, newBook, retTakerRate, newTakerRate, qty, 'new-exit');
    if (typeof newLive === 'string') return { status: 'unknown', reason: newLive };
    oldExitCost = oldLive;
    newExitCost = newLive;
  }

  const exitCostDiff = sub(newExitCost, oldExitCost);
  const incrementalCost = add(transitionCostUsd, exitCostDiff);

  const oldApr = conservativeApr(input.oldPairApr);
  const newApr = conservativeApr(input.newPairApr);
  const flatInt = input.flatAnnualInterestDeltaUsd === null ? null : exact(input.flatAnnualInterestDeltaUsd);
  const carry = buildCarrySummary({
    notionalUsd,
    transitionCostUsd,
    oldExitCost,
    newExitCost,
    oldApr,
    newApr,
    flatInt,
  });

  return {
    status: 'known',
    oldExecPrice: decimal(oldPrice, 6),
    newExecPrice: decimal(newPrice, 6),
    retainedMidPrice: decimal(retBook.mid, 6),
    notionalUsd: decimal(notionalUsd, 2),
    oldFeeUsd: decimal(oldFeeUsd, 4),
    newFeeUsd: decimal(newFeeUsd, 4),
    basisCostUsd: decimal(basisCostUsd, 4),
    transitionCostUsd: decimal(transitionCostUsd, 4),
    conversionTransitionCostUsd: decimal(conversionTransitionCostUsd, 4),
    oldExitCostUsd: decimal(oldExitCost, 4),
    newExitCostUsd: decimal(newExitCost, 4),
    exitCostDiffUsd: decimal(exitCostDiff, 4),
    exitSource,
    incrementalCostUsd: decimal(incrementalCost, 4),
    ...carry,
  };
}

function buildCarrySummary(input: {
  notionalUsd: Exact;
  transitionCostUsd: Exact;
  oldExitCost: Exact;
  newExitCost: Exact;
  oldApr: Exact | null;
  newApr: Exact | null;
  flatInt: Exact | null;
}) {
  const { notionalUsd, transitionCostUsd, oldExitCost, newExitCost, oldApr, newApr, flatInt } = input;
  const exitCostDiff = sub(newExitCost, oldExitCost);
  const incrementalCost = add(transitionCostUsd, exitCostDiff);
  if (!oldApr || !newApr || !flatInt) {
    return {
      aprStatus: 'unknown' as const,
      oldConservativeAprPct: oldApr ? decimal(oldApr, 2) : null,
      newConservativeAprPct: newApr ? decimal(newApr, 2) : null,
      dailyDeltaUsd: null,
      paybackStatus: 'UNKNOWN' as const,
      paybackDays: null,
      periods: { '7': null, '14': null, '30': null },
    };
  }
  const oldAnnual = div(mul(notionalUsd, oldApr), HUNDRED);
  const newAnnualGross = div(mul(notionalUsd, newApr), HUNDRED);
  const newAnnual = sub(newAnnualGross, flatInt);
  const dailyDelta = div(sub(newAnnual, oldAnnual), DAYS_IN_YEAR);

  let paybackStatus: RotatePaybackStatus;
  let paybackDays: string | null = null;
  if (sign(dailyDelta) <= 0) {
    paybackStatus = 'NO_CARRY_GAIN';
  } else if (sign(incrementalCost) <= 0) {
    paybackStatus = 'IMMEDIATE';
    paybackDays = '0';
  } else {
    paybackStatus = 'FINITE';
    paybackDays = decimal(div(incrementalCost, dailyDelta), 1);
  }

  const periods = Object.fromEntries(HORIZONS.map((h) => {
    const hExact = exact(h)!;
    const hold = sub(div(mul(oldAnnual, hExact), DAYS_IN_YEAR), oldExitCost);
    const sw = sub(sub(div(mul(newAnnual, hExact), DAYS_IN_YEAR), transitionCostUsd), newExitCost);
    return [h, { holdUsd: decimal(hold, 2), switchUsd: decimal(sw, 2), deltaUsd: decimal(sub(sw, hold), 2) }];
  })) as Record<'7' | '14' | '30', { holdUsd: string; switchUsd: string; deltaUsd: string }>;

  return {
    aprStatus: 'known' as const,
    oldConservativeAprPct: decimal(oldApr, 2),
    newConservativeAprPct: decimal(newApr, 2),
    dailyDeltaUsd: decimal(dailyDelta, 4),
    paybackStatus,
    paybackDays,
    periods,
  };
}

export interface SampledRotationEconomicsInput {
  qty: string;
  referencePrice: string;
  oldFees: FeeEvidence;
  newFees: FeeEvidence;
  retainedFees: FeeEvidence;
  oldBidAsk24hMedBp: string | null;
  newBidAsk24hMedBp: string | null;
  oldExit7dMedBp: string | null;
  newExit7dMedBp: string | null;
  oldPairApr: RotatePairAprInput;
  newPairApr: RotatePairAprInput;
  flatAnnualInterestDeltaUsd: string | null;
}

/**
 * Sampled-book rotation economics for zero-live-call Ticket 03 recommendations:
 * each changed leg pays taker fee + half of its 24h median bid-ask spread,
 * plus 7d median exit cost difference and borrow-interest-adjusted carry.
 */
export function evaluateSampledRotationEconomics(input: SampledRotationEconomicsInput) {
  const qty = exact(input.qty);
  const price = exact(input.referencePrice);
  if (!qty || !price || sign(qty) <= 0 || sign(price) <= 0) {
    return { status: 'unknown' as const, reason: 'invalid quantity or referencePrice' };
  }
  const oldTaker = feeRate(input.oldFees, 'taker', 'old');
  if (typeof oldTaker === 'string') return { status: 'unknown' as const, reason: oldTaker };
  const newTaker = feeRate(input.newFees, 'taker', 'new');
  if (typeof newTaker === 'string') return { status: 'unknown' as const, reason: newTaker };
  const retTaker = feeRate(input.retainedFees, 'taker', 'retained');
  if (typeof retTaker === 'string') return { status: 'unknown' as const, reason: retTaker };
  const oldMaker = feeRate(input.oldFees, 'maker', 'old');
  const newMaker = feeRate(input.newFees, 'maker', 'new');
  const retMaker = feeRate(input.retainedFees, 'maker', 'retained');
  if (typeof oldMaker === 'string' || typeof newMaker === 'string' || typeof retMaker === 'string') {
    return { status: 'unknown' as const, reason: 'maker fee unknown' };
  }

  const oldBidAsk = input.oldBidAsk24hMedBp === null ? null : exact(input.oldBidAsk24hMedBp);
  const newBidAsk = input.newBidAsk24hMedBp === null ? null : exact(input.newBidAsk24hMedBp);
  const oldExitMed = input.oldExit7dMedBp === null ? null : exact(input.oldExit7dMedBp);
  const newExitMed = input.newExit7dMedBp === null ? null : exact(input.newExit7dMedBp);
  if (!oldBidAsk || !newBidAsk || !oldExitMed || !newExitMed) {
    return { status: 'unknown' as const, reason: 'missing sampled book spreads or 7d exit medians' };
  }

  const notionalUsd = mul(qty, price);
  const oldFeeUsd = mul(notionalUsd, oldTaker);
  const newFeeUsd = mul(notionalUsd, newTaker);
  const spreadUsd = div(mul(notionalUsd, add(oldBidAsk, newBidAsk)), TWENTY_THOUSAND);
  const transitionCostUsd = add(add(oldFeeUsd, newFeeUsd), spreadUsd);

  const oldMakerPlusTaker = minExact(add(oldMaker, retTaker), add(retMaker, oldTaker));
  const newMakerPlusTaker = minExact(add(newMaker, retTaker), add(retMaker, newTaker));
  const oldExitCost = div(mul(notionalUsd, sub(mul(oldMakerPlusTaker, TEN_THOUSAND), oldExitMed)), TEN_THOUSAND);
  const newExitCost = div(mul(notionalUsd, sub(mul(newMakerPlusTaker, TEN_THOUSAND), newExitMed)), TEN_THOUSAND);
  const exitCostDiff = sub(newExitCost, oldExitCost);
  const incrementalCost = add(transitionCostUsd, exitCostDiff);

  const carry = buildCarrySummary({
    notionalUsd,
    transitionCostUsd,
    oldExitCost,
    newExitCost,
    oldApr: conservativeApr(input.oldPairApr),
    newApr: conservativeApr(input.newPairApr),
    flatInt: input.flatAnnualInterestDeltaUsd === null ? null : exact(input.flatAnnualInterestDeltaUsd),
  });

  return {
    status: 'known' as const,
    notionalUsd: decimal(notionalUsd, 2),
    oldFeeUsd: decimal(oldFeeUsd, 4),
    newFeeUsd: decimal(newFeeUsd, 4),
    transitionCostUsd: decimal(transitionCostUsd, 4),
    oldExitCostUsd: decimal(oldExitCost, 4),
    newExitCostUsd: decimal(newExitCost, 4),
    exitCostDiffUsd: decimal(exitCostDiff, 4),
    incrementalCostUsd: decimal(incrementalCost, 4),
    ...carry,
  };
}

function minExact(a: Exact, b: Exact): Exact {
  return cmp(a, b) <= 0 ? a : b;
}
