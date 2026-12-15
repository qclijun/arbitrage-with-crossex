import { add, decimal, exact, mul, plainDecimal } from '../../../core/funding/exact';
import { evaluateRotationEconomics } from '../../../core/funding/rotate-economics';
import { simulateRotationBorrow } from '../../../core/funding/rotate-borrow';
import { simulateRotationMargin } from '../../../core/funding/rotate-margin';
import {
  changedLegOrderSides,
  pickDefaultRotateLeadLeg,
  sizeRotation,
} from '../../../core/funding/rotate-sizing';
import type { RotateLeadLeg } from '../../../core/funding/rotate-types';
import type { Side } from '../../../core/funding/scenario';
import { formatRestPrice } from '../../../core/numbers';
import type { AdmissionState } from '../../../engine/admission';
import { entrySpreadBp } from '../../../engine/entry-spread';
import type { SliceView } from '../../../engine/slices';
import type { LegSpec } from '../../../engine/types';
import { entryMedianOf } from '../book-samples/median';
import { defaultEntryFloorBp } from '../entry-floor';
import type { Blocker } from '../gates';
import type { RotateEvidence } from './evidence';
import {
  buildTargetSliceOptions,
  checkRotatePositionsAndReconcile,
  collectRotateFlags,
  maxDecimal,
  midOfBook,
  spreadBpOfBook,
  toEngineLegSpec,
  toRuleInput,
  validateRotateSourceSlice,
  type RotateExecutionTimeHint,
  type RotateLedgerView,
} from './judge-helpers';
import {
  rotateCurrencyOf,
  type RotatePreviewContent,
  type RotatePreviewRequest,
} from './request';

export { buildTargetSliceOptions, type RotateExecutionTimeHint, type RotateLedgerView };

export interface RotateDealPlan {
  a: LegSpec;
  b: LegSpec;
  oldDealLeg: 'A' | 'B';
  newDealLeg: 'A' | 'B';
  leadLeg: RotateLeadLeg;
  qty: string;
  price: string | null;
  timeoutSec: number;
  newLegLeverage: string;
  fromSliceId: string;
  targetMode: 'new' | 'add';
  targetSliceId: string | null;
  shortContract: string;
  longContract: string;
  observed: Record<string, string>;
}

export interface RotateJudgement {
  content: RotatePreviewContent;
  blockers: Blocker[];
  plan: RotateDealPlan | null;
}

export function judgeRotate(input: {
  req: RotatePreviewRequest;
  sourceSlice: SliceView | null;
  ev: RotateEvidence;
  ledger: RotateLedgerView;
  admission: AdmissionState;
  globalLocks: { plainDealLock: string | null; transferSettling: boolean };
  executionTime?: Record<'old' | 'new', RotateExecutionTimeHint | null>;
}): RotateJudgement {
  const { req, sourceSlice, ev, ledger, admission, globalLocks, executionTime } = input;
  const blockers: Blocker[] = [];
  const push = (code: string, message: string) => blockers.push({ code, message });

  if (!admission.open) push('admission-closed', `new funding opens/rotations are not admitted (${admission.reason})`);
  if (globalLocks.plainDealLock) push('run-lock', globalLocks.plainDealLock);
  if (globalLocks.transferSettling) push('transfer-settling', 'a gate transfer is settling; try again in a few seconds');

  const changedSide: Side = req.retainedSide === 'short' ? 'long' : 'short';
  const newSymbol = req.newLeg.symbol.toUpperCase();
  const {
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
  } = validateRotateSourceSlice({
    fromSliceId: req.fromSliceId,
    retainedSide: req.retainedSide,
    changedSide,
    newSymbol,
    newLegContractId: req.newLeg.contractId,
    provenNewLeg: ev.legs.new,
    sourceSlice,
    ledger,
    blockers,
  });

  const feesObj = (ev.costs.old.fees.status === 'known' && ev.costs.new.fees.status === 'known' && ev.costs.retained.fees.status === 'known')
    ? {
        oldMaker: ev.costs.old.fees.maker,
        oldTaker: ev.costs.old.fees.taker,
        newMaker: ev.costs.new.fees.maker,
        newTaker: ev.costs.new.fees.taker,
      }
    : null;

  const autoLeadLeg = pickDefaultRotateLeadLeg({
    oldExecMs: executionTime?.old?.medianMs ?? null,
    newExecMs: executionTime?.new?.medianMs ?? null,
    oldMakerFee: feesObj?.oldMaker ?? null,
    oldTakerFee: feesObj?.oldTaker ?? null,
    newMakerFee: feesObj?.newMaker ?? null,
    newTakerFee: feesObj?.newTaker ?? null,
    oldSpreadBp: spreadBpOfBook(ev.costs.old.book),
    newSpreadBp: spreadBpOfBook(ev.costs.new.book),
  });
  const leadLeg: RotateLeadLeg = req.leadLeg ?? autoLeadLeg;

  const oldRule = oldSymbol ? toRuleInput(oldSymbol, ev.rules) : null;
  const newRule = toRuleInput(newSymbol, ev.rules);
  const retRule = retainedSymbol ? toRuleInput(retainedSymbol, ev.rules) : null;

  const oldMid = midOfBook(ev.costs.old.book);
  const newMid = midOfBook(ev.costs.new.book);
  const retMid = midOfBook(ev.costs.retained.book);

  const sizing = oldSymbol && retainedSymbol
    ? sizeRotation({
        requestedQty: req.quantity,
        sourceQty: sourceSliceQty,
        maxRotatableQty,
        changedSide,
        oldRule,
        newRule,
        retainedRule: retRule,
        retainedSourceQty: sourceSlice?.legs.find((l) => l.side === req.retainedSide)?.qty,
        execution: req.execution,
        leadLeg,
        refPrices: { old: oldMid, new: newMid, retained: retMid },
      })
    : {
        qty: null,
        commonStep: null,
        rounding: null,
        oldSpec: null,
        newSpec: null,
        remnantWarnings: [],
        blockers: [],
      };
  for (const b of sizing.blockers) push(b.code, b.message);

  // Maker price resolution
  const leadSpec = leadLeg === 'old' ? sizing.oldSpec : sizing.newSpec;
  const leadBook = leadLeg === 'old' ? ev.costs.old.book : ev.costs.new.book;
  let resolvedMakerPrice: string | null = null;
  if (req.execution === 'maker') {
    const bestTouch = leadBook.status === 'known' && leadSpec
      ? (leadSpec.side === 'BUY' ? leadBook.bids[0]?.[0] : leadBook.asks[0]?.[0]) ?? null
      : null;
    const rawPrice = req.makerPrice ?? bestTouch;
    if (rawPrice !== null && leadSpec) {
      resolvedMakerPrice = formatRestPrice(Number(rawPrice), leadSpec.side, leadSpec.contract, leadSpec.tick);
    } else if (sizing.oldSpec && sizing.newSpec) {
      push('maker-price-unknown', 'no maker price: the maker book could not be read');
    }
  }

  // Fees, leverage limits, FX
  for (const [k, label] of [['old', oldSymbol], ['new', newSymbol], ['retained', retainedSymbol]] as const) {
    if (label && ev.costs[k].fees.status !== 'known') {
      push('fees-unknown', `${label} account fee rate is unknown`);
    }
  }
  const levMax = ev.leverageMax?.get(newSymbol);
  if (levMax === undefined || !(levMax > 0)) push('leverage-unknown', `${newSymbol} leverage limit could not be read`);
  else if (Number(req.newLegLeverage) > levMax) push('leverage-above-maximum', `${newSymbol} allows at most ${levMax}x`);
  if (!ev.leverage) push('leverage-unread', 'current leverage could not be read (signed read failed)');
  if (ev.fx === null) push('fx-unknown', 'no par rate for these contract quotes');

  const currentNewLeverage = ev.leverage?.[newSymbol] != null ? String(ev.leverage[newSymbol]) : null;

  checkRotatePositionsAndReconcile({
    oldSymbol,
    newSymbol,
    retainedSymbol,
    changedSide,
    retainedSide: req.retainedSide,
    sizedQty: sizing.qty,
    positions: ev.positions,
    openOrders: ev.openOrders,
    ledger,
    blockers,
  });

  // Target slice options for Ticket 03 (newShortContract, newLongContract)
  const shortContract = changedSide === 'short' ? newSymbol : retainedSymbol;
  const longContract = changedSide === 'long' ? newSymbol : retainedSymbol;
  const targetMeta = oldSymbol && retainedSymbol
    ? buildTargetSliceOptions({ fromSliceId: req.fromSliceId, shortContract, longContract, positions: ev.positions, ledger })
    : { options: [], defaultTargetMode: 'new' as const, defaultTargetSliceId: null };
  const targetMode: 'new' | 'add' = req.targetMode ?? targetMeta.defaultTargetMode;
  const targetSliceId = targetMode === 'add' ? (req.targetSliceId ?? targetMeta.defaultTargetSliceId) : null;
  if (targetMode === 'add') {
    const picked = targetMeta.options.find((o) => o.sliceId === targetSliceId);
    if (!picked || !picked.eligible) {
      push('target-slice-ineligible', `target slice ${targetSliceId ?? '<none>'} cannot accept add (${picked?.disabledReason ?? 'not-found'})`);
    }
  }

  // Borrow simulation (pure Exact decimal math — never emit float exponents)
  const evalQtyEx = exact(sizing.qty ?? req.quantity);
  const oldMidEx = oldMid ? exact(oldMid) : null;
  const newMidEx = newMid ? exact(newMid) : null;
  const retMidEx = retMid ? exact(retMid) : null;
  const feeRateEx = (f: typeof ev.costs.old.fees, isMaker: boolean) =>
    f.status === 'known' ? exact(isMaker ? f.maker : f.taker) : null;
  const oldRateEx = feeRateEx(ev.costs.old.fees, req.execution === 'maker' && leadLeg === 'old');
  const newRateEx = feeRateEx(ev.costs.new.fees, req.execution === 'maker' && leadLeg === 'new');
  const oldFeeNumEst = evalQtyEx && oldMidEx && oldRateEx ? decimal(mul(mul(evalQtyEx, oldMidEx), oldRateEx), 12) : '0';
  const newFeeNumEst = evalQtyEx && newMidEx && newRateEx ? decimal(mul(mul(evalQtyEx, newMidEx), newRateEx), 12) : '0';
  const notionalEst = evalQtyEx && retMidEx ? decimal(mul(evalQtyEx, retMidEx), 12) : (plainDecimal(0) ?? '0');

  const borrow = oldSymbol && retainedSymbol && oldMid && newMid && retMid && ev.costs.old.fees.status === 'known' && ev.costs.new.fees.status === 'known'
    ? simulateRotationBorrow({
        buckets: ev.buckets,
        oldLeg: { venue: oldParsed!.exchange, quote: oldParsed!.quote, side: changedSide, feeUsd: oldFeeNumEst, notionalUsd: notionalEst },
        newLeg: { venue: newVenue, quote: newParsed.quote, side: changedSide, feeUsd: newFeeNumEst, notionalUsd: notionalEst },
        retainedLeg: { venue: retParsed!.exchange, quote: retParsed!.quote, side: req.retainedSide, feeUsd: '0', notionalUsd: notionalEst },
      })
    : { status: 'unknown' as const, reason: 'borrow buckets or prices unavailable' };
  if (borrow.status !== 'known') push('borrow-unknown', borrow.reason);

  const economics = sizing.qty && oldSymbol && retainedSymbol
    ? evaluateRotationEconomics({
        qty: sizing.qty,
        changedSide,
        execution: req.execution,
        leadLeg,
        makerPrice: resolvedMakerPrice,
        oldBook: ev.costs.old.book,
        newBook: ev.costs.new.book,
        retainedBook: ev.costs.retained.book,
        oldFees: ev.costs.old.fees,
        newFees: ev.costs.new.fees,
        retainedFees: ev.costs.retained.fees,
        oldPairApr: ev.oldPairApr,
        newPairApr: ev.newPairApr,
        oldExit7dMedBp: ev.oldExit7dMedBp,
        newExit7dMedBp: ev.newExit7dMedBp,
        flatAnnualInterestDeltaUsd: borrow.status === 'known' ? borrow.flat.annualInterestDeltaUsd : null,
      })
    : { status: 'unknown' as const, reason: 'rotation quantity or contracts invalid' };
  if (economics.status !== 'known') push('economics-unknown', economics.reason);

  const oldDetail = oldSymbol ? (ev.positionDetails?.get(oldSymbol) ?? null) : null;
  const newDetail = ev.positionDetails?.get(newSymbol) ?? null;
  let entryReserveUsd: string | null = null;
  if (economics.status === 'known') {
    const feeSum = decimal(add(exact(economics.oldFeeUsd)!, exact(economics.newFeeUsd)!), 4);
    entryReserveUsd = maxDecimal('0', maxDecimal(economics.transitionCostUsd, feeSum));
  }

  const margin = simulateRotationMargin({
    marginBalanceUsd: ev.account?.marginBalance ?? null,
    initialMarginUsd: ev.account?.initialMargin ?? null,
    availableMarginUsd: ev.account?.availableMargin ?? null,
    oldPosition: oldDetail ? { qty: oldDetail.qty, initialMarginUsd: oldDetail.initialMargin } : null,
    existingNewPosition: newDetail ? {
      qty: newDetail.qty,
      positionValueUsd: newDetail.positionValue,
      initialMarginUsd: newDetail.initialMargin,
      leverage: newDetail.leverage,
    } : null,
    rotateQty: sizing.qty,
    newNotionalUsd: economics.status === 'known' ? economics.notionalUsd : null,
    newLegLeverage: req.newLegLeverage,
    entryReserveUsd,
    execution: req.execution,
    leadLeg,
    maxClipQty: null,
  });
  if (margin.status === 'UNKNOWN') push('margin-unknown', margin.reason ?? 'IM simulation unknown');
  if (margin.status === 'BLOCKED') push('im-floor-breach', margin.reason ?? 'IM below 1.05 floor or insufficient available margin');

  // Entry spread & default floor
  const leadOrderSide = changedLegOrderSides(changedSide)[leadLeg === 'old' ? 'oldSide' : 'newSide'];
  const hedgeSpec = leadLeg === 'old' ? sizing.newSpec : sizing.oldSpec;
  const hedgeExecPrice = economics.status === 'known'
    ? (leadLeg === 'old' ? economics.newExecPrice : economics.oldExecPrice)
    : null;
  const spreadBp = entrySpreadBp(leadOrderSide, resolvedMakerPrice ?? (economics.status === 'known' ? (leadLeg === 'old' ? economics.oldExecPrice : economics.newExecPrice) : null), hedgeExecPrice);
  const entryMedian = entryMedianOf(ev.spreadHistoryByMaker[leadLeg], leadOrderSide, sizing.qty);
  const entryFloorBp = req.entryFloorBp ?? defaultEntryFloorBp(
    spreadBp,
    entryMedian.status === 'known' ? entryMedian.medianBp : null,
    { tick: hedgeSpec?.tick, price: hedgeExecPrice },
  );

  const { riskTags, warnings } = collectRotateFlags({
    retainedSymbol,
    newSymbol,
    currentNewLeverage,
    newLegLeverage: req.newLegLeverage,
    remnantWarnings: sizing.remnantWarnings,
    economics,
    borrow,
    margin,
  });

  const feeSummary = (k: 'old' | 'new' | 'retained') =>
    ev.costs[k].fees.status === 'known' ? { maker: ev.costs[k].fees.maker, taker: ev.costs[k].fees.taker } : null;

  const { oldSide, newSide } = changedLegOrderSides(changedSide);
  const content: RotatePreviewContent = {
    fromSliceId: req.fromSliceId,
    targetMode,
    targetSliceId,
    targetSliceOptions: targetMeta.options,
    defaultTargetMode: targetMeta.defaultTargetMode,
    defaultTargetSliceId: targetMeta.defaultTargetSliceId,
    underlying,
    retainedSide: req.retainedSide,
    changedSide,
    candidateId: JSON.stringify([underlying, shortContract, longContract]),
    legs: {
      old: {
        venue: oldParsed?.exchange ?? '',
        contractId: ev.legs.old?.contractId ?? null,
        symbol: oldSymbol,
        side: oldSide,
        role: leadLeg === 'old' ? 'maker' : 'hedge',
        reducible: oldReducible,
      },
      new: {
        venue: newVenue,
        contractId: ev.legs.new?.contractId ?? req.newLeg.contractId,
        symbol: newSymbol,
        side: newSide,
        role: leadLeg === 'new' ? 'maker' : 'hedge',
        leverage: req.newLegLeverage,
        currentLeverage: currentNewLeverage,
      },
      retained: {
        venue: retParsed?.exchange ?? '',
        contractId: ev.legs.retained?.contractId ?? null,
        symbol: retainedSymbol,
        side: req.retainedSide,
        reducible: retainedReducible,
      },
    },
    sourceSliceQty,
    maxRotatableQty,
    quantityInput: req.quantity,
    quantity: sizing.qty,
    commonStep: sizing.commonStep,
    rounding: sizing.rounding,
    execution: req.execution,
    leadLeg,
    makerPricing: req.execution === 'both-taker' ? 'none' : req.makerPrice === null ? 'best' : 'fixed',
    makerPrice: resolvedMakerPrice,
    timeoutSec: req.timeoutSec,
    onExpiry: req.execution === 'both-taker' ? 'immediate-taker' : 'convert-to-taker',
    entrySpreadBp: spreadBp,
    entryMedian,
    entryFloorBp,
    currency: rotateCurrencyOf([oldSymbol || newSymbol, newSymbol, retainedSymbol || newSymbol]),
    fees: { old: feeSummary('old'), new: feeSummary('new'), retained: feeSummary('retained') },
    fx: ev.fx === null ? 'unknown' : ev.fx.length ? `parity:${[...new Set(ev.fx.flatMap((r) => [r.from, r.to]))].sort().join('=')}` : 'none',
    economics,
    borrow,
    margin,
    remnantWarnings: sizing.remnantWarnings,
    riskTags,
    warnings,
  };

  let plan: RotateDealPlan | null = null;
  if (
    blockers.length === 0 &&
    sizing.qty &&
    sizing.oldSpec &&
    sizing.newSpec &&
    ev.positions &&
    (req.execution === 'both-taker' || resolvedMakerPrice !== null)
  ) {
    const oldLegSpec = toEngineLegSpec(sizing.oldSpec, true);
    const newLegSpec = toEngineLegSpec(sizing.newSpec, false);
    const a = leadLeg === 'old' ? oldLegSpec : newLegSpec;
    const b = leadLeg === 'old' ? newLegSpec : oldLegSpec;
    plan = {
      a,
      b,
      oldDealLeg: leadLeg === 'old' ? 'A' : 'B',
      newDealLeg: leadLeg === 'new' ? 'A' : 'B',
      leadLeg,
      qty: sizing.qty,
      price: resolvedMakerPrice,
      timeoutSec: req.timeoutSec,
      newLegLeverage: req.newLegLeverage,
      fromSliceId: req.fromSliceId,
      targetMode,
      targetSliceId,
      shortContract,
      longContract,
      observed: Object.fromEntries([oldSymbol, newSymbol, retainedSymbol].map((c) => [c, ev.positions!.get(c) ?? '0'])),
    };
  }

  return { content, blockers, plan };
}
