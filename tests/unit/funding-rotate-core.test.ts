import { describe, expect, it } from 'vitest';
import {
  commonLotStep,
  pickDefaultRotateLeadLeg,
  sizeRotation,
} from '../../src/core/funding/rotate-sizing';
import { simulateRotationBorrow } from '../../src/core/funding/rotate-borrow';
import { simulateRotationMargin } from '../../src/core/funding/rotate-margin';
import { evaluateRotationEconomics, evaluateSampledRotationEconomics } from '../../src/core/funding/rotate-economics';
import { filterAndRankRotationCandidates } from '../../src/core/funding/rotate-ranking';
import type { RotateRuleInput } from '../../src/core/funding/rotate-types';

const rule = (symbol: string, overrides: Partial<RotateRuleInput> = {}): RotateRuleInput => ({
  symbol,
  state: 'live',
  businessType: 'FUTURE',
  lotSize: '0.01',
  minSize: '0.01',
  minNotional: '10',
  tickSize: '0.1',
  maxMarketSize: '100',
  maxLimitSize: '200',
  ...overrides,
});

describe('rotate-sizing', () => {
  it('computes lcm common lot step across incompatible decimal lots', () => {
    expect(commonLotStep('0.002', '0.003')).toBe('0.006');
    expect(commonLotStep('0.1', '0.01')).toBe('0.1');
    expect(commonLotStep('0', '0.01')).toBeNull();
  });

  it('floors quantity to common lot step and enforces asymmetric reducible cap', () => {
    const res = sizeRotation({
      requestedQty: '1.25',
      sourceQty: '2',
      maxRotatableQty: '1.5',
      oldRule: rule('OKX_FUTURE_ETH_USDT', { lotSize: '0.2', minSize: '0.2' }),
      newRule: rule('BINANCE_FUTURE_ETH_USDT', { lotSize: '0.3', minSize: '0.3' }),
      execution: 'maker',
      leadLeg: 'new',
      refPrices: { old: '2000', new: '2000' },
    });
    expect(res.commonStep).toBe('0.6');
    expect(res.qty).toBe('1.2');
    expect(res.rounding).toContain('1.2');
    expect(res.blockers).toEqual([]);
    expect(res.remnantWarnings).toEqual([]);

    const capped = sizeRotation({
      requestedQty: '1.8',
      sourceQty: '2',
      maxRotatableQty: '1.5',
      oldRule: rule('OKX_FUTURE_ETH_USDT', { lotSize: '0.1', minSize: '0.1' }),
      newRule: rule('BINANCE_FUTURE_ETH_USDT', { lotSize: '0.1', minSize: '0.1' }),
      execution: 'maker',
      leadLeg: 'new',
      refPrices: { old: '2000', new: '2000' },
    });
    expect(capped.blockers.map((b) => b.code)).toContain('quantity-exceeds-reducible');
  });

  it('emits non-blocking orange remnant warning when remaining slice falls below minSize or minNotional', () => {
    const belowMinSize = sizeRotation({
      requestedQty: '0.9',
      sourceQty: '1',
      maxRotatableQty: '1',
      oldRule: rule('OKX_FUTURE_ETH_USDT', { lotSize: '0.1', minSize: '0.2', minNotional: '5' }),
      newRule: rule('BINANCE_FUTURE_ETH_USDT', { lotSize: '0.1', minSize: '0.1', minNotional: '5' }),
      execution: 'maker',
      leadLeg: 'old',
      refPrices: { old: '2000', new: '2000' },
    });
    expect(belowMinSize.qty).toBe('0.9');
    expect(belowMinSize.blockers).toEqual([]);
    expect(belowMinSize.remnantWarnings).toHaveLength(1);
    expect(belowMinSize.remnantWarnings[0]!.code).toBe('old-slice-remnant-unclosable');

    const belowMinNotional = sizeRotation({
      requestedQty: '0.99',
      sourceQty: '1',
      maxRotatableQty: '1',
      oldRule: rule('OKX_FUTURE_ETH_USDT', { lotSize: '0.01', minSize: '0.01', minNotional: '25' }),
      newRule: rule('BINANCE_FUTURE_ETH_USDT', { lotSize: '0.01', minSize: '0.01', minNotional: '10' }),
      execution: 'both-taker',
      leadLeg: 'old',
      refPrices: { old: '2000', new: '2000' },
    });
    expect(belowMinNotional.qty).toBe('0.99');
    expect(belowMinNotional.blockers).toEqual([]);
    expect(belowMinNotional.remnantWarnings.map((w) => w.code)).toContain('old-slice-remnant-unclosable');
  });

  it('picks default maker leg by slowest venue (>=300ms), then fees, then wider spread', () => {
    expect(pickDefaultRotateLeadLeg({
      oldExecMs: 120,
      newExecMs: 520,
      oldMakerFee: '0.0002',
      oldTakerFee: '0.0005',
      newMakerFee: '0.0002',
      newTakerFee: '0.0005',
      oldSpreadBp: '2',
      newSpreadBp: '1',
    })).toBe('new');

    expect(pickDefaultRotateLeadLeg({
      oldExecMs: 100,
      newExecMs: 150,
      oldMakerFee: '0.00018',
      oldTakerFee: '0.00042',
      newMakerFee: '0.00018',
      newTakerFee: '0.00042',
      oldSpreadBp: '1.2',
      newSpreadBp: '3.5',
    })).toBe('new');
  });
});

describe('rotate-borrow', () => {
  it('applies Hyperliquid 10,000 USDC exemption and CROSSEX/USDT fallback across flat and ±10% shocks', () => {
    const res = simulateRotationBorrow({
      buckets: [
        { venue: 'HYPERLIQUID', coin: 'USDC', equity: '-9900', borrow: '9900', ratePerYear: '0.12' },
        { venue: 'CROSSEX', coin: 'USDT', equity: '-100', borrow: '100', ratePerYear: '0.15' },
        { venue: 'OKX', coin: 'USDT', equity: '400', borrow: '0', ratePerYear: '0.18' },
      ],
      oldLeg: { venue: 'OKX', quote: 'USDT', side: 'long', feeUsd: '5', notionalUsd: '10000' },
      newLeg: { venue: 'HYPERLIQUID', quote: 'USDC', side: 'long', feeUsd: '2', notionalUsd: '10000' },
      retainedLeg: { venue: 'BYBIT', quote: 'USDT', side: 'short', feeUsd: '0', notionalUsd: '10000' },
    });
    expect(res.status).toBe('known');
    if (res.status !== 'known') throw new Error('expected known');
    // Flat: HL USDC borrow goes 9900 -> 9902, still inside 10,000 free borrow => 0 extra annual interest!
    expect(Number(res.flat.debtDeltaUsd)).toBeCloseTo(2, 6);
    expect(Number(res.flat.annualInterestDeltaUsd)).toBeCloseTo(0, 6);
    // Down10 (-10%): new long HL loses 1000 + 2 fee => HL borrow goes 9900 -> 10902 (902 charged above 10,000!)
    // Retained short BYBIT falls back to CROSSEX/USDT and gains +1000 (repays 100 borrow).
    expect(Number(res.down10.annualInterestDeltaUsd)).toBeGreaterThan(90);
    // Thin high-borrow bucket check: rate >= 10% and equity < 500
    expect(res.highBorrowThinBuckets.length).toBeGreaterThan(0);
    // Up10 (+10%): retained short BYBIT -> CROSSEX/USDT loses 1000 => expands USDT debt!
    expect(res.expandsUsdtDebt).toBe(true);
    expect(Number(res.usdtDebtDeltaWorstStressUsd)).toBeGreaterThan(0);
  });

  it('returns unknown when a required borrow bucket is missing', () => {
    const res = simulateRotationBorrow({
      buckets: [
        { venue: 'HYPERLIQUID', coin: 'USDC', equity: '1000', borrow: '0', ratePerYear: '0.1' },
      ],
      oldLeg: { venue: 'OKX', quote: 'USDT', side: 'short', feeUsd: '1', notionalUsd: '1000' },
      newLeg: { venue: 'HYPERLIQUID', quote: 'USDC', side: 'short', feeUsd: '1', notionalUsd: '1000' },
      retainedLeg: { venue: 'BYBIT', quote: 'USDT', side: 'long', feeUsd: '0', notionalUsd: '1000' },
    });
    expect(res.status).toBe('unknown');
  });

  it('ignores unrelated unrated buckets while blocking when a leg bucket itself has ratePerYear null', () => {
    const ok = simulateRotationBorrow({
      buckets: [
        { venue: 'HYPERLIQUID', coin: 'USDC', equity: '1000', borrow: '0', ratePerYear: '0.1' },
        { venue: 'CROSSEX', coin: 'USDT', equity: '2000', borrow: '0', ratePerYear: '0.1' },
        { venue: 'GATE', coin: 'USDC', equity: '10', borrow: '0', ratePerYear: null },
      ],
      oldLeg: { venue: 'OKX', quote: 'USDT', side: 'short', feeUsd: '0.0000008', notionalUsd: '1000' },
      newLeg: { venue: 'HYPERLIQUID', quote: 'USDC', side: 'short', feeUsd: '1', notionalUsd: '1000' },
      retainedLeg: { venue: 'BYBIT', quote: 'USDT', side: 'long', feeUsd: '0', notionalUsd: '1000' },
    });
    expect(ok.status).toBe('known');

    const incompleteLeg = simulateRotationBorrow({
      buckets: [
        { venue: 'HYPERLIQUID', coin: 'USDC', equity: '1000', borrow: '0', ratePerYear: null },
        { venue: 'CROSSEX', coin: 'USDT', equity: '2000', borrow: '0', ratePerYear: '0.1' },
      ],
      oldLeg: { venue: 'OKX', quote: 'USDT', side: 'short', feeUsd: '1', notionalUsd: '1000' },
      newLeg: { venue: 'HYPERLIQUID', quote: 'USDC', side: 'short', feeUsd: '1', notionalUsd: '1000' },
      retainedLeg: { venue: 'BYBIT', quote: 'USDT', side: 'long', feeUsd: '0', notionalUsd: '1000' },
    });
    expect(incompleteLeg.status).toBe('unknown');
  });
});

describe('rotate-margin', () => {
  const baseInput = {
    marginBalanceUsd: '1200',
    initialMarginUsd: '1000',
    availableMarginUsd: '200',
    oldPosition: { qty: '1', initialMarginUsd: '400' },
    rotateQty: '1',
    newNotionalUsd: '2000',
    newLegLeverage: '5', // newLegImUsd = 400
    entryReserveUsd: '10',
  };

  it('computes peak IM differently for new-maker, old-maker, old-taker-first, and new-taker-first', () => {
    const newMaker = simulateRotationMargin({ ...baseInput, execution: 'maker', leadLeg: 'new' });
    // peakIm = 1000 + 400 = 1400; peakCov = (1200 - 10) / 1400 = 0.85 < 1.05 => BLOCKED
    expect(newMaker.peakImUsd).toBe('1400');
    expect(newMaker.afterImUsd).toBe('1000');
    expect(newMaker.status).toBe('BLOCKED');

    const oldMaker = simulateRotationMargin({ ...baseInput, execution: 'maker', leadLeg: 'old' });
    // peakIm = max(1000, 1000) = 1000; afterCov = 1190/1000 = 1.19 >= 1.15 => PASS
    expect(oldMaker.peakImUsd).toBe('1000');
    expect(oldMaker.status).toBe('PASS');

    const newTakerCapped = simulateRotationMargin({
      ...baseInput,
      execution: 'both-taker',
      leadLeg: 'new',
      maxClipQty: '0.25', // ratio = 0.25 -> + 0.25 * 400 = +100 => peakIm = 1100
    });
    expect(newTakerCapped.peakImUsd).toBe('1100');
    // peakCov = 1190 / 1100 = 1.0818 in [1.05, 1.15) => WARN (not hard blocked!)
    expect(newTakerCapped.status).toBe('WARN');
  });

  it('allows [1.05, 1.15) as RISK_REDUCTION_ONLY when improving from below 1.15 and hard blocks < 1.05', () => {
    const improving = simulateRotationMargin({
      marginBalanceUsd: '1100',
      initialMarginUsd: '1000', // beforeCov = 1.10 (< 1.15)
      availableMarginUsd: '100',
      oldPosition: { qty: '1', initialMarginUsd: '400' },
      rotateQty: '1',
      newNotionalUsd: '1500',
      newLegLeverage: '5', // newLegIm = 300 => afterIm = 900 => afterCov = 1090/900 = 1.211
      entryReserveUsd: '10',
      execution: 'maker',
      leadLeg: 'old',
    });
    expect(improving.status).toBe('RISK_REDUCTION_ONLY');

    const blockedLowIm = simulateRotationMargin({
      marginBalanceUsd: '1040',
      initialMarginUsd: '1000',
      availableMarginUsd: '40',
      oldPosition: { qty: '1', initialMarginUsd: '400' },
      rotateQty: '1',
      newNotionalUsd: '2000',
      newLegLeverage: '5',
      entryReserveUsd: '10',
      execution: 'maker',
      leadLeg: 'old',
    });
    // peakCov = 1030 / 1000 = 1.03 < 1.05 => BLOCKED
    expect(blockedLowIm.status).toBe('BLOCKED');
  });

  it('charges pre-order leverage reduction IM delta on existingNewPosition in peakImUsd and afterImUsd', () => {
    const res = simulateRotationMargin({
      ...baseInput,
      initialMarginUsd: '1000',
      marginBalanceUsd: '2000',
      availableMarginUsd: '1000',
      existingNewPosition: { qty: '1', positionValueUsd: '2000', initialMarginUsd: '200', leverage: '10' },
      newLegLeverage: '5', // existing IM jumps from 200 to 2000/5 = 400 (+200 delta) before order!
      execution: 'maker',
      leadLeg: 'old',
    });
    // baseIm = 1000 + 200 = 1200; afterIm = 1200 - 400 + 400 = 1200; peakIm = max(1200, 1200) = 1200
    expect(res.peakImUsd).toBe('1200');
    expect(res.afterImUsd).toBe('1200');
  });
});

describe('rotate-economics', () => {
  it('calculates transition cost, 7d exit diff, daily net gain, and payback days', () => {
    const res = evaluateRotationEconomics({
      qty: '1',
      changedSide: 'short',
      execution: 'maker',
      leadLeg: 'new',
      makerPrice: null,
      oldBook: { status: 'known', bids: [['1999', '2']], asks: [['2001', '2']], at: 1, basis: 'real', source: 'b' },
      newBook: { status: 'known', bids: [['2003', '2']], asks: [['2004', '2']], at: 1, basis: 'real', source: 'b' },
      retainedBook: { status: 'known', bids: [['2000', '2']], asks: [['2002', '2']], at: 1, basis: 'real', source: 'b' },
      oldFees: { status: 'known', maker: '0.0002', taker: '0.0005', at: 1, basis: 'real', source: 'f' },
      newFees: { status: 'known', maker: '0.0002', taker: '0.0005', at: 1, basis: 'real', source: 'f' },
      retainedFees: { status: 'known', maker: '0.0002', taker: '0.0005', at: 1, basis: 'real', source: 'f' },
      oldPairApr: { apr30d: '5', apr7d: '4' },
      newPairApr: { apr30d: '25', apr7d: '24' },
      oldExit7dMedBp: '-2',
      newExit7dMedBp: '1',
      flatAnnualInterestDeltaUsd: '0',
    });
    // Old short closes by BUY taker at 2001, fee = 2001 * 0.0005 = 1.0005
    // New short opens by SELL maker at 2004, fee = 2004 * 0.0002 = 0.4008
    // Basis = 1 * (2001 - 2004) = -3 (favorable!)
    expect(res.status).toBe('known');
    if (res.status !== 'known') throw new Error('expected known');
    expect(res.exitSource).toBe('7d-book-samples');
    expect(res.aprStatus).toBe('known');
    expect(Number(res.transitionCostUsd)).toBeCloseTo(1.0005 + 0.4008 - 3, 4);
    expect(Number(res.dailyDeltaUsd!)).toBeGreaterThan(1);
    expect(res.paybackStatus).toBe('IMMEDIATE');
  });

  it('falls back to live-book taker exit when 7d samples missing and marks APR UNKNOWN without blocking', () => {
    const res = evaluateRotationEconomics({
      qty: '1',
      changedSide: 'long',
      execution: 'both-taker',
      leadLeg: 'old',
      makerPrice: null,
      oldBook: { status: 'known', bids: [['1998', '5']], asks: [['2000', '5']], at: 1, basis: 'real', source: 'b' },
      newBook: { status: 'known', bids: [['2000', '5']], asks: [['2002', '5']], at: 1, basis: 'real', source: 'b' },
      retainedBook: { status: 'known', bids: [['1999', '5']], asks: [['2001', '5']], at: 1, basis: 'real', source: 'b' },
      oldFees: { status: 'known', maker: '0.0002', taker: '0.0005', at: 1, basis: 'real', source: 'f' },
      newFees: { status: 'known', maker: '0.0002', taker: '0.0005', at: 1, basis: 'real', source: 'f' },
      retainedFees: { status: 'known', maker: '0.0002', taker: '0.0005', at: 1, basis: 'real', source: 'f' },
      oldPairApr: { apr30d: '5', apr7d: '5' },
      newPairApr: { apr30d: null, apr7d: '20' },
      oldExit7dMedBp: null,
      newExit7dMedBp: null,
      flatAnnualInterestDeltaUsd: '0',
    });
    expect(res.status).toBe('known');
    if (res.status !== 'known') throw new Error('expected known');
    expect(res.exitSource).toBe('live-book-taker-fallback');
    expect(res.aprStatus).toBe('unknown');
    expect(res.dailyDeltaUsd).toBeNull();
    expect(res.paybackDays).toBeNull();
    expect(res.paybackStatus).toBe('UNKNOWN');
  });

  it('evaluates zero-live-book sampled economics for recommendations and flags missing 7d exit', () => {
    const sampled = evaluateSampledRotationEconomics({
      qty: '1',
      referencePrice: '2000',
      oldFees: { status: 'known', maker: '0.0002', taker: '0.0005', at: 1, basis: 'real', source: 'f' },
      newFees: { status: 'known', maker: '0.0002', taker: '0.0005', at: 1, basis: 'real', source: 'f' },
      retainedFees: { status: 'known', maker: '0.0002', taker: '0.0005', at: 1, basis: 'real', source: 'f' },
      oldBidAsk24hMedBp: '2',
      newBidAsk24hMedBp: '4',
      oldExit7dMedBp: '-1',
      newExit7dMedBp: '0',
      oldPairApr: { apr30d: '5', apr7d: '4' },
      newPairApr: { apr30d: '25', apr7d: '24' },
      flatAnnualInterestDeltaUsd: '0',
    });
    expect(sampled.status).toBe('known');
    if (sampled.status !== 'known') throw new Error('expected known');
    // taker fees = 2000*(0.0005+0.0005)=2.0; spread = 2000*(2+4)/20000=0.6 => transition=2.6
    expect(sampled.transitionCostUsd).toBe('2.6');
    expect(sampled.paybackStatus).toBe('FINITE');
    expect(Number(sampled.paybackDays!)).toBeGreaterThan(0);

    const missing = evaluateSampledRotationEconomics({
      qty: '1',
      referencePrice: '2000',
      oldFees: { status: 'known', maker: '0.0002', taker: '0.0005', at: 1, basis: 'real', source: 'f' },
      newFees: { status: 'known', maker: '0.0002', taker: '0.0005', at: 1, basis: 'real', source: 'f' },
      retainedFees: { status: 'known', maker: '0.0002', taker: '0.0005', at: 1, basis: 'real', source: 'f' },
      oldBidAsk24hMedBp: '2',
      newBidAsk24hMedBp: '4',
      oldExit7dMedBp: null,
      newExit7dMedBp: '0',
      oldPairApr: { apr30d: '5', apr7d: '4' },
      newPairApr: { apr30d: '25', apr7d: '24' },
      flatAnnualInterestDeltaUsd: '0',
    });
    expect(missing.status).toBe('unknown');
  });
});

describe('rotate-ranking', () => {
  it('excludes UNKNOWN candidates from high-priority actionable sort and keeps only shared retained leg', () => {
    const items = [
      { id: 'u', category: 'UNKNOWN' as const, dailyDeltaUsd: '99' },
      { id: 'b', category: 'BLOCKED' as const, dailyDeltaUsd: '50' },
      { id: 'w', category: 'WARN' as const, dailyDeltaUsd: '10' },
      { id: 'p', category: 'PASS' as const, dailyDeltaUsd: '5' },
      { id: 'i', category: 'IMPROVING' as const, dailyDeltaUsd: '4' },
    ];
    const ranked = filterAndRankRotationCandidates(items);
    expect(ranked.map((x) => x.id)).toEqual(['i', 'p', 'w', 'b', 'u']);

    const badRef = sizeRotation({
      requestedQty: '1',
      sourceQty: '1',
      maxRotatableQty: '1',
      oldRule: rule('OKX_FUTURE_ETH_USDT', { minNotional: '10' }),
      newRule: rule('BINANCE_FUTURE_ETH_USDT', { minNotional: '10' }),
      execution: 'both-taker',
      leadLeg: 'old',
      refPrices: { old: 'NaN', new: '2000' },
    });
    expect(badRef.blockers.map((b) => b.code)).toContain('min-notional-price-unknown');
  });
});
