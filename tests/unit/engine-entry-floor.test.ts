import { describe, expect, it } from 'vitest';
import { decide, project } from '../../src/engine/decide';
import { ctx, order, pairRow } from './engine-decide-fixtures';

const reason = '入场价差超出下限，暂停挂单';
describe('CONVERTING entry spread floor', () => {
  it.each([[null, '2501'], ['2500', null], [undefined, '2501'], ['2500', '0']])('fails closed when either clip quote is unavailable or invalid (%s, %s)', (entryQuoteA, entryQuoteB) => {
    const pair = pairRow({ mode: 'CONVERTING', entryFloorBp: '-100' });
    expect(decide(pair, project(pair, []), 1000, { ...ctx, entryQuoteA, entryQuoteB }))
      .toEqual({ type: 'idle', reason: '入场价差超出下限，暂停转 taker' });
  });
  it('uses SELL A as the short leg and leaves unprotected conversion unchanged', () => {
    const base = pairRow({ mode: 'CONVERTING', entryFloorBp: '0' });
    const pair = { ...base, a: { ...base.a, side: 'SELL' as const }, b: { ...base.b!, side: 'BUY' as const } };
    expect(decide(pair, project(pair, []), 1000, { ...ctx, entryQuoteA: '2499', entryQuoteB: '2500' }))
      .toMatchObject({ type: 'idle' });
    expect(decide(pair, project(pair, []), 1000, { ...ctx, entryQuoteA: '2501', entryQuoteB: '2500' }))
      .toMatchObject({ type: 'place', leg: 'A' });
    const legacy = { ...pair, entryFloorBp: null };
    expect(decide(legacy, project(legacy, []), 1000, ctx)).toMatchObject({ type: 'place', leg: 'A' });
  });
  it('pauses A clips below the floor indefinitely and resumes at equality', () => {
    const pair = pairRow({ mode: 'CONVERTING', entryFloorBp: '0' });
    const p = project(pair, []);
    expect(decide(pair, p, 999_999_999, { ...ctx, entryQuoteA: '2500', entryQuoteB: '2499' }))
      .toEqual({ type: 'idle', reason: '入场价差超出下限，暂停转 taker' });
    expect(decide(pair, p, 999_999_999, { ...ctx, entryQuoteA: '2500', entryQuoteB: '2500' }))
      .toMatchObject({ type: 'place', leg: 'A', kind: 'taker' });
  });
});
describe('OPENING entry spread floor', () => {
  it('pauses a fixed maker below its floor and accepts equality', () => {
    const pair = pairRow({ entryFloorBp: '0' });
    expect(decide(pair, project(pair, []), 1000, { ...ctx, entryQuoteB: '2499' })).toEqual({ type: 'idle', reason });
    expect(decide(pair, project(pair, []), 1000, { ...ctx, entryQuoteB: '2500' })).toMatchObject({ type: 'place', leg: 'A' });
  });
  it('cancels immediately and waits for the recovery interval and quota before resuming', () => {
    const pair = pairRow({ entryFloorBp: '0', lastMakerPlacementAt: 1000, pricePolicy: 'best', limitPrice: null });
    const maker = order({ price: '2500' });
    expect(decide(pair, project(pair, [maker]), 2000, { ...ctx, entryQuoteB: null })).toMatchObject({ type: 'cancel', order: maker });
    const closed = order({ state: 'CLOSED', cancelRequested: 1, closeReason: 'cancelled' });
    expect(decide(pair, project(pair, [closed]), 2000, { ...ctx, entryQuoteB: '2501' })).toMatchObject({ type: 'idle' });
    expect(decide(pair, project(pair, [closed]), 6000, { ...ctx, entryQuoteB: '2501' })).toMatchObject({ type: 'place' });
    const exhausted = { ...pair, entryFloorRepriceCount: 20 };
    // A spent quota stops at once, above or below the floor, carrying the cause into the report.
    for (const entryQuoteB of ['2501', '2499']) {
      expect(decide(exhausted, project(exhausted, [closed]), 6000, { ...ctx, entryQuoteB }))
        .toMatchObject({ type: 'setMode', mode: 'STOPPING', haltReason: expect.stringMatching(/below the 0 bp floor 20 times/) });
    }
  });
  it.each(['fixed', 'best'] as const)('never places for %s with an exhausted quota, still cancels, and confirms a requested cancel', (pricePolicy) => {
    const pair = pairRow({ entryFloorBp: '-1', pricePolicy, entryFloorRepriceCount: 20 });
    for (const entryQuoteB of [null, '2499']) {
      expect(decide(pair, project(pair, []), 1000, { ...ctx, entryQuoteB })).toMatchObject({ type: 'setMode', mode: 'STOPPING' });
      const maker = order({});
      expect(decide(pair, project(pair, [maker]), 1000, { ...ctx, entryQuoteB })).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
    }
    const cancelling = order({ cancelRequested: 1 });
    expect(decide(pair, project(pair, [cancelling]), 1000, { ...ctx, entryQuoteB: '2600' })).toMatchObject({ type: 'cancel' });
  });
  it('preserves a safe resting maker when the new best quote is below the floor, and computes both leg directions', () => {
    const pair = pairRow({ entryFloorBp: '0', pricePolicy: 'best', limitPrice: '2500', lastMakerPlacementAt: 0 });
    // Resting BUY at 2500 vs hedge 2501 is +4 bp (>= 0 floor): keep resting, and do not reprice to unsafe bestA=2502 (-4 bp).
    expect(decide(pair, project(pair, [order({ price: '2500' })]), 61_000, { ...ctx, bestA: '2502', entryQuoteB: '2501' }))
      .toEqual({ type: 'idle', reason: 'maker resting' });
    const sell = { ...pair, a: { ...pair.a, side: 'SELL' as const }, b: { ...pair.b!, side: 'BUY' as const } };
    expect(decide(sell, project(sell, []), 1000, { ...ctx, bestA: '2501', entryQuoteB: '2500' })).toMatchObject({ type: 'place' });
    expect(decide(sell, project(sell, []), 1000, { ...ctx, bestA: '2499', entryQuoteB: '2500' })).toEqual({ type: 'idle', reason });
  });
  it('keeps the post-only budget conversion path reachable while below the floor', () => {
    const pair = pairRow({ entryFloorBp: '0', pricePolicy: 'best', postOnlyRejects: 20 });
    expect(decide(pair, project(pair, []), 1000, { ...ctx, entryQuoteB: null })).toMatchObject({ type: 'setMode', mode: 'CONVERTING' });
  });
  it.each(['BUY', 'SELL'] as const)('cancels an unsafe resting %s immediately even when its new intent quote is safe', (side) => {
    for (const pricePolicy of ['best', 'touch'] as const) {
      const safePrice = side === 'BUY' ? '100' : '101';
      const base = pairRow({ entryFloorBp: '0', pricePolicy, limitPrice: null, lastMakerPlacementAt: 1000, repriceCount: 20 });
      const pair = { ...base, a: { ...base.a, side }, b: { ...base.b!, side: side === 'BUY' ? 'SELL' as const : 'BUY' as const } };
      const maker = order({ side, price: side === 'BUY' ? '101' : '100' });
      const prices = { ...ctx, bestA: safePrice, touchA: safePrice, entryQuoteB: '100.5' };
      expect(decide(pair, project(pair, [maker]), 2000, prices)).toMatchObject({ type: 'cancel', order: maker, reprice: 'entry-floor' });
    }
  });
});
