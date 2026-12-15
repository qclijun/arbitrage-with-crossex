import type { CrossexAccount, Symbol as RuleSymbol } from 'gate-api';
import { add, decimal, div, exact, mul, plainDecimal, sign, sub } from '../../../core/funding/exact';
import { legKey, type HistoryLegKey } from '../../../core/funding/history-cache';
import type { FundingMarketView } from '../../../core/funding/market';
import { evaluateSampledRotationEconomics } from '../../../core/funding/rotate-economics';
import { simulateRotationBorrow } from '../../../core/funding/rotate-borrow';
import { simulateRotationMargin } from '../../../core/funding/rotate-margin';
import { classifyRotationCategory } from '../../../core/funding/rotate-ranking';
import { maxRotatableBatchQty } from '../../../core/funding/rotate-sizing';
import type { RotateBorrowBucketInput, RotatePairAprInput, RotateRiskTag } from '../../../core/funding/rotate-types';
import type { FeeEvidence, Side } from '../../../core/funding/scenario';
import { parseSymbol } from '../../../core/numbers';
import { isVenueDisabled } from '../../../core/venues';
import { fx } from '../../../engine/fx';
import { readContractBookStats24h, readPairExitMedian7d } from '../book-samples/exit-median';
import type { BookSampleStore } from '../book-samples/store';
import type { BoardHistory } from '../board';
import { buildTargetSliceOptions, maxDecimal, toRuleInput, type RotateLedgerView } from './judge-helpers';
import type { RotateRecommendationRow } from './request';

export function pairApr(
  history: BoardHistory,
  underlying: string,
  shortLeg: HistoryLegKey | null,
  longLeg: HistoryLegKey | null,
  now: number,
): RotatePairAprInput {
  if (!shortLeg || !longLeg) return { apr30d: null, apr7d: null };
  const read = (days: 7 | 30): string | null => {
    const r = history.evaluate({ underlying, short: shortLeg, long: longLeg, days }, now);
    if (!r || !r.historyEligible || r.short.restored || r.long.restored || r.netAnnualized === null) return null;
    return r.netAnnualized;
  };
  return { apr30d: read(30), apr7d: read(7) };
}

function currentApr(market: FundingMarketView, leg: HistoryLegKey | null, side: Side): number | null {
  if (!leg) return null;
  const q = market.current.get(legKey(leg));
  if (!q || !q.intervalHours) return null;
  const apr = (Number(q.rate) * 365 * 24 * 100) / q.intervalHours;
  return Number.isFinite(apr) ? (side === 'short' ? apr : -apr) : null;
}

export interface EvaluateCandidateCtx {
  fromSliceId: string;
  underlying: string;
  maxRotatableQty: string;
  retainedSide: Side;
  retSymbol: string;
  oldSymbol: string;
  retKey: HistoryLegKey | null;
  oldKey: HistoryLegKey | null;
  oldApr: RotatePairAprInput;
  oldFees: FeeEvidence;
  retFees: FeeEvidence;
  oldRule: ReturnType<typeof toRuleInput>;
  oldDetail: { qty: string; value: string; im: string; leverage: string } | null;
  oldStats24: ReturnType<typeof readContractBookStats24h>;
  candidate: { venue: string; contractId: string; symbol?: string | null };
  rules: RuleSymbol[] | null;
  feeFor: (symbol: string) => FeeEvidence;
  account: CrossexAccount | null;
  posDetails: Map<string, { qty: string; value: string; im: string; leverage: string } | null>;
  signedPos: Map<string, string> | null;
  levMaxMap: Map<string, number> | null;
  borrowBuckets: RotateBorrowBucketInput[] | null;
  totalPortfolioNotional: number;
  byVenueNotional: Map<string, number>;
  history: BoardHistory;
  market: FundingMarketView;
  bookSamples?: Pick<BookSampleStore, 'read'>;
  ledger: RotateLedgerView;
  now: number;
}

export function evaluateRotateCandidate(ctx: EvaluateCandidateCtx): RotateRecommendationRow | null {
  const {
    fromSliceId, underlying, maxRotatableQty, retainedSide, retSymbol, oldSymbol, retKey, oldKey,
    oldApr, oldFees, retFees, oldRule, oldDetail, oldStats24, candidate, rules, feeFor,
    account, posDetails, signedPos, levMaxMap, borrowBuckets, totalPortfolioNotional, byVenueNotional,
    history, market, bookSamples, ledger, now,
  } = ctx;
  const changedSide: Side = retainedSide === 'short' ? 'long' : 'short';
  const oldParsed = parseSymbol(oldSymbol);
  const retParsed = parseSymbol(retSymbol);
  const newSymbol = candidate.symbol!.toUpperCase();
  const newParsed = parseSymbol(newSymbol);
  if (newParsed.exchange === retParsed.exchange) return null;
  if (newSymbol === oldSymbol || newSymbol === retSymbol) return null;

  const newKey: HistoryLegKey = { venue: candidate.venue, contractId: candidate.contractId };
  const newRule = toRuleInput(newSymbol, rules);
  const newFees = feeFor(newSymbol);
  const newStats24 = readContractBookStats24h(bookSamples, {
    venue: newParsed.exchange,
    base: underlying,
    quote: newParsed.quote,
    nowMs: now,
  });

  const qty = fx(maxRotatableQty) > 0n
    ? maxRotatableBatchQty({ maxRotatableQty, oldRule, newRule, execution: 'both-taker', leadLeg: 'old' })
    : null;

  const oldValEx = oldDetail ? exact(oldDetail.value) : null;
  const oldQtyEx = oldDetail ? exact(oldDetail.qty) : null;
  const refPrice = oldValEx && oldQtyEx && sign(oldQtyEx) > 0 && sign(oldValEx) > 0
    ? decimal(div(oldValEx, oldQtyEx), 6)
    : (oldStats24?.medMidUsd ?? newStats24?.medMidUsd ?? null);

  const oldExit = qty
    ? readPairExitMedian7d(bookSamples, {
        base: underlying,
        shortVenue: changedSide === 'short' ? oldParsed.exchange : retParsed.exchange,
        shortQuote: changedSide === 'short' ? oldParsed.quote : retParsed.quote,
        longVenue: changedSide === 'long' ? oldParsed.exchange : retParsed.exchange,
        longQuote: changedSide === 'long' ? oldParsed.quote : retParsed.quote,
        makerSide: changedSide,
        qty,
        nowMs: now,
      })?.closeMakerExit7dMedBp ?? null
    : null;

  const newExit = qty
    ? readPairExitMedian7d(bookSamples, {
        base: underlying,
        shortVenue: changedSide === 'short' ? newParsed.exchange : retParsed.exchange,
        shortQuote: changedSide === 'short' ? newParsed.quote : retParsed.quote,
        longVenue: changedSide === 'long' ? newParsed.exchange : retParsed.exchange,
        longQuote: changedSide === 'long' ? newParsed.quote : retParsed.quote,
        makerSide: changedSide,
        qty,
        nowMs: now,
      })?.closeMakerExit7dMedBp ?? null
    : null;

  const newApr = pairApr(history, underlying, changedSide === 'short' ? newKey : retKey, changedSide === 'short' ? retKey : newKey, now);
  const qtyEx = qty ? exact(qty) : null;
  const refEx = refPrice ? exact(refPrice) : null;
  const notionalEx = qtyEx && refEx ? mul(qtyEx, refEx) : null;
  const notionalEst = notionalEx ? decimal(notionalEx, 12) : null;
  const oldTakerEx = oldFees.status === 'known' ? exact(oldFees.taker) : null;
  const newTakerEx = newFees.status === 'known' ? exact(newFees.taker) : null;
  const oldFeeEst = notionalEx && oldTakerEx ? decimal(mul(notionalEx, oldTakerEx), 12) : '0';
  const newFeeEst = notionalEx && newTakerEx ? decimal(mul(notionalEx, newTakerEx), 12) : '0';

  const borrow = notionalEst
    ? simulateRotationBorrow({
        buckets: borrowBuckets,
        oldLeg: { venue: oldParsed.exchange, quote: oldParsed.quote, side: changedSide, feeUsd: oldFeeEst, notionalUsd: notionalEst },
        newLeg: { venue: newParsed.exchange, quote: newParsed.quote, side: changedSide, feeUsd: newFeeEst, notionalUsd: notionalEst },
        retainedLeg: { venue: retParsed.exchange, quote: retParsed.quote, side: retainedSide, feeUsd: '0', notionalUsd: notionalEst },
      })
    : { status: 'unknown' as const, reason: 'size or reference price unavailable' };

  const econ = qty && refPrice
    ? evaluateSampledRotationEconomics({
        qty,
        referencePrice: refPrice,
        oldFees,
        newFees,
        retainedFees: retFees,
        oldBidAsk24hMedBp: oldStats24?.medBidAskBp ?? null,
        newBidAsk24hMedBp: newStats24?.medBidAskBp ?? null,
        oldExit7dMedBp: oldExit,
        newExit7dMedBp: newExit,
        oldPairApr: oldApr,
        newPairApr: newApr,
        flatAnnualInterestDeltaUsd: borrow.status === 'known' ? borrow.flat.annualInterestDeltaUsd : null,
      })
    : { status: 'unknown' as const, reason: 'size or reference price unavailable' };

  const newDetail = posDetails.get(newSymbol) ?? null;
  const maxLev = levMaxMap?.get(newSymbol);
  const effectiveLev = newDetail
    ? String(Math.min(Number(newDetail.leverage), maxLev ?? Number(newDetail.leverage)))
    : oldDetail && maxLev
      ? String(Math.min(Number(oldDetail.leverage), maxLev))
      : maxLev ? String(Math.min(5, maxLev)) : null;

  const reserveEst = econ.status === 'known'
    ? maxDecimal('0', maxDecimal(econ.transitionCostUsd, decimal(add(exact(econ.oldFeeUsd)!, exact(econ.newFeeUsd)!), 4)))
    : null;

  const margin = simulateRotationMargin({
    marginBalanceUsd: account?.marginBalance ?? null,
    initialMarginUsd: account?.initialMargin ?? null,
    availableMarginUsd: account?.availableMargin ?? null,
    oldPosition: oldDetail ? { qty: oldDetail.qty, initialMarginUsd: oldDetail.im } : null,
    existingNewPosition: newDetail ? {
      qty: newDetail.qty,
      positionValueUsd: newDetail.value,
      initialMarginUsd: newDetail.im,
      leverage: newDetail.leverage,
    } : null,
    rotateQty: qty,
    newNotionalUsd: econ.status === 'known' ? econ.notionalUsd : notionalEst,
    newLegLeverage: effectiveLev,
    entryReserveUsd: reserveEst,
    execution: 'both-taker',
    leadLeg: 'old',
  });

  const riskTags: RotateRiskTag[] = [];
  if (isVenueDisabled(retParsed.exchange)) riskTags.push('retained-venue-disabled');
  if (borrow.status === 'known' && borrow.highBorrowThinBuckets.length) riskTags.push('high-borrow-thin-bucket');
  if (borrow.status === 'known' && borrow.expandsUsdtDebt) riskTags.push('expands-usdt-debt');
  if (margin.status === 'WARN' || margin.status === 'RISK_REDUCTION_ONLY') riskTags.push('im-warn-zone');
  if (econ.status === 'known' && econ.aprStatus === 'unknown') riskTags.push('apr-unknown');
  if (totalPortfolioNotional > 0 && notionalEst) {
    const afterVenue = (byVenueNotional.get(newParsed.exchange) ?? 0) + Number(notionalEst);
    if (afterVenue / totalPortfolioNotional > 0.5) riskTags.push('concentration');
  }

  const criticalMissing = econ.status !== 'known' || borrow.status !== 'known' || margin.status === 'UNKNOWN';
  const category = classifyRotationCategory({
    marginStatus: margin.status,
    aprStatus: econ.status === 'known' ? econ.aprStatus : 'unknown',
    dailyDeltaUsd: econ.status === 'known' ? econ.dailyDeltaUsd : null,
    horizonDeltaUsd: econ.status === 'known' ? (econ.periods['14']?.deltaUsd ?? null) : null,
    hasCriticalMissing: criticalMissing,
  });

  const cShort = changedSide === 'short' ? newSymbol : retSymbol;
  const cLong = changedSide === 'long' ? newSymbol : retSymbol;
  const targetMeta = buildTargetSliceOptions({
    fromSliceId,
    shortContract: cShort,
    longContract: cLong,
    positions: signedPos,
    ledger,
  });

  const retNow = currentApr(market, retKey, retainedSide);
  const newNow = currentApr(market, newKey, changedSide);
  const aprNow = retNow !== null && newNow !== null ? plainDecimal(retNow + newNow, 2) : null;

  const missingReason = econ.status !== 'known'
    ? econ.reason
    : borrow.status !== 'known'
      ? borrow.reason
      : margin.status === 'UNKNOWN'
        ? margin.reason
        : econ.aprStatus === 'unknown'
          ? 'missing 30d or 7d APR'
          : null;

  const after115 = margin.buffer115.after !== null ? exact(margin.buffer115.after) : null;
  const before115 = margin.buffer115.before !== null ? exact(margin.buffer115.before) : null;
  const bufDelta = after115 && before115 ? decimal(sub(after115, before115), 2) : null;

  return {
    candidateId: JSON.stringify([underlying, cShort, cLong]),
    underlying,
    retainedSide,
    changedSide,
    retainedLeg: { venue: retParsed.exchange, contractId: retKey?.contractId ?? null, symbol: retSymbol },
    oldLeg: { venue: oldParsed.exchange, contractId: oldKey?.contractId ?? null, symbol: oldSymbol },
    newLeg: { venue: candidate.venue, contractId: candidate.contractId, symbol: newSymbol },
    category,
    marginStatus: margin.status,
    recommendedQty: qty,
    notionalUsd: econ.status === 'known' ? econ.notionalUsd : notionalEst,
    oldApr30d: oldApr.apr30d,
    oldApr7d: oldApr.apr7d,
    newApr30d: newApr.apr30d,
    newApr7d: newApr.apr7d,
    aprNow,
    transitionCostUsd: econ.status === 'known' ? econ.transitionCostUsd : null,
    exitCostDiffUsd: econ.status === 'known' ? econ.exitCostDiffUsd : null,
    dailyDeltaUsd: econ.status === 'known' ? econ.dailyDeltaUsd : null,
    paybackStatus: econ.status === 'known' ? econ.paybackStatus : 'UNKNOWN',
    paybackDays: econ.status === 'known' ? econ.paybackDays : null,
    afterCoverage: margin.afterCoverage,
    peakCoverage: margin.peakCoverage,
    afterBuffer115Usd: margin.buffer115.after,
    buffer115DeltaUsd: bufDelta,
    riskTags,
    missingReason,
    targetSliceOptions: targetMeta.options,
    defaultTargetMode: targetMeta.defaultTargetMode,
    defaultTargetSliceId: targetMeta.defaultTargetSliceId,
  };
}
