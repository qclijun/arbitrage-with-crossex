import { describe, expect, it } from 'vitest';
import { decide, lagTicks, project } from '../../src/engine/decide';
import { TUNING, type OrderRow } from '../../src/engine/types';
import { legSpec } from './engine-sim';
import { ctx, order, pairRow } from './engine-decide-fixtures';

describe("'best' quote mode — reprice boundaries", () => {
  // lagTicks is the pure metric; both sides are FORMATTED prices in one grid.
  const gate = (side: 'BUY' | 'SELL') => legSpec('GATE_FUTURE_ETH_USDT', side, { tick: '0.01' });
  const hlEth = (side: 'BUY' | 'SELL') => legSpec('HYPERLIQUID_FUTURE_ETH_USDC', side, { tick: '0.01' });

  it('counts whole ticks of lag on a non-HL contract; a more-aggressive quote is 0, never negative', () => {
    expect(lagTicks('2499.98', '2500', gate('BUY'))).toBe(2);
    expect(lagTicks('2499.99', '2500', gate('BUY'))).toBe(1);
    expect(lagTicks('2500', '2500', gate('BUY'))).toBe(0);
    expect(lagTicks('2500.05', '2500', gate('BUY'))).toBe(0); // more aggressive
    expect(lagTicks('2500.02', '2500', gate('SELL'))).toBe(2);
    expect(lagTicks('2499.98', '2500', gate('SELL'))).toBe(0); // more aggressive
  });

  it('counts HL lag in real 5-sig-fig price levels, not the recorded tick', () => {
    // ETH ~2240: recorded tick 0.01, but the smallest placeable step is 0.1.
    expect(lagTicks('2239.9', '2240', hlEth('BUY'))).toBe(1);
    expect(lagTicks('2239.8', '2240', hlEth('BUY'))).toBe(2);
    expect(lagTicks('2240.2', '2240', hlEth('SELL'))).toBe(2);
    // A recorded tick coarser than the sig-fig step still wins (BTC tick 1 at 61717).
    expect(lagTicks('61715', '61717', legSpec('HYPERLIQUID_FUTURE_BTC_USDC', 'BUY', { tick: '1' }))).toBe(2);
    // Sub-1 price: 5 sig figs of 0.012345 is a 0.000001 step.
    expect(lagTicks('0.012343', '0.012345', legSpec('HYPERLIQUID_FUTURE_X_USDC', 'BUY', { tick: '0.0000001' }))).toBe(2);
  });

  it('measures HL lag across a power of ten on the best-price side', () => {
    // Best 10000 has step 1: a 0.1 move up from 9999.9 is zero whole levels.
    expect(lagTicks('9999.9', '10000', hlEth('BUY'))).toBe(0);
    expect(lagTicks('9998', '10000', hlEth('BUY'))).toBe(2);
    // Best 9999.9 has step 0.1; a SELL resting at 10000 is one level behind.
    expect(lagTicks('10000', '9999.9', hlEth('SELL'))).toBe(1);
    expect(lagTicks('10000', '9999.8', hlEth('SELL'))).toBe(2);
  });

  // A resting maker placed by a 'best' deal: its price IS the intent (placement
  // wrote it back), so the re-peg branch does not fire and only the lag metric
  // decides. The lag comes from the book moving away from that resting price.
  const restingAt = (price: string): OrderRow => order({ state: 'OPEN', price });

  it('does NOT reprice below the two-tick threshold', () => {
    const pair = pairRow({ a: gate('BUY'), pricePolicy: 'best', limitPrice: '2499.99', lastMakerPlacementAt: 0 });
    const p = project(pair, [restingAt('2499.99')]);
    const a = decide(pair, p, 60_000, { ...ctx, bestA: '2500' });
    expect(a).toEqual({ type: 'idle', reason: 'maker resting' });
  });

  it('DOES reprice at exactly two ticks of lag', () => {
    const pair = pairRow({ a: gate('BUY'), pricePolicy: 'best', limitPrice: '2499.98', lastMakerPlacementAt: 0 });
    const p = project(pair, [restingAt('2499.98')]);
    const a = decide(pair, p, 60_000, { ...ctx, bestA: '2500' });
    expect(a).toMatchObject({ type: 'cancel', reprice: 'best-quote' });
  });

  it('HL ETH ~2240: one real level (0.1) of lag is held, two levels (0.2) reprice', () => {
    const at = (px: string) => {
      const pair = pairRow({ a: hlEth('BUY'), pricePolicy: 'best', limitPrice: px, lastMakerPlacementAt: 0 });
      return decide(pair, project(pair, [restingAt(px)]), 60_000, { ...ctx, bestA: '2240' });
    };
    expect(at('2239.9')).toEqual({ type: 'idle', reason: 'maker resting' });
    expect(at('2239.8')).toMatchObject({ type: 'cancel', reprice: 'best-quote' });
  });

  it('does NOT reprice before the minimum interval since the last maker PLACEMENT', () => {
    const pair = pairRow({ a: gate('BUY'), pricePolicy: 'best', limitPrice: '2499.98', lastMakerPlacementAt: 0 });
    const p = project(pair, [restingAt('2499.98')]);
    const a = decide(pair, p, TUNING.REPRICE_MIN_INTERVAL_MS - 1, { ...ctx, bestA: '2500' });
    expect(a).toEqual({ type: 'idle', reason: 'maker resting' });
  });

  it('DOES reprice at/after the minimum interval since the last maker placement', () => {
    expect(TUNING.REPRICE_MIN_INTERVAL_MS).toBe(60_000); // ticket 01: 20 cycles ≈ the 30-min maker window
    const pair = pairRow({ a: gate('BUY'), pricePolicy: 'best', limitPrice: '2499.98', lastMakerPlacementAt: 0 });
    const p = project(pair, [restingAt('2499.98')]);
    expect(decide(pair, p, TUNING.REPRICE_MIN_INTERVAL_MS, { ...ctx, bestA: '2500' })).toMatchObject({ type: 'cancel', reprice: 'best-quote' });
  });

  it('NEVER cancels a quote at the best or more aggressive merely to chase', () => {
    for (const px of ['2500', '2500.01', '2500.5']) {
      const pair = pairRow({ pricePolicy: 'best', limitPrice: px, lastMakerPlacementAt: 0 });
      const p = project(pair, [restingAt(px)]);
      expect(decide(pair, p, 60_000, { ...ctx, bestA: '2500' }).type).toBe('idle');
    }
  });

  it('does not reprice when the book is not quotable (no fresh best)', () => {
    const pair = pairRow({ a: gate('BUY'), pricePolicy: 'best', limitPrice: '2499.98', lastMakerPlacementAt: 0 });
    const p = project(pair, [restingAt('2499.98')]);
    expect(decide(pair, p, 60_000, { ...ctx, bestA: null })).toEqual({
      type: 'idle',
      reason: 'maker resting',
    });
  });

  it('does not reprice once the 20-cycle quota is exhausted — the last quote stays live', () => {
    const pair = pairRow({
      a: gate('BUY'),
      pricePolicy: 'best',
      limitPrice: '2499.98',
      lastMakerPlacementAt: 0,
      postOnlyRejects: 0,
      bookOutageStartedAt: 0,
      repriceCount: TUNING.MAX_REPRICE_CYCLES,
    });
    const p = project(pair, [restingAt('2499.98')]);
    expect(decide(pair, p, 60_000, { ...ctx, bestA: '2500' })).toEqual({
      type: 'idle',
      reason: 'maker resting',
    });
  });

  it('a formatted-lag comparison never livelocks: a quote already AT the formatted best is lag 0', () => {
    // At a magnitude where the 5-sig-fig cap gives up several ticks, the resting
    // price the engine actually placed is the FORMATTED one. Comparing that
    // formatted price against the formatted best is lag 0, so it does not chase
    // forever the way an unformatted-vs-formatted comparison would.
    const hl = 'HYPERLIQUID_FUTURE_ETH_USDC';
    const pair = pairRow({
      a: legSpec(hl, 'BUY', { tick: '0.01' }),
      pricePolicy: 'best',
      limitPrice: '61717',
      lastMakerPlacementAt: 0,
      postOnlyRejects: 0,
      bookOutageStartedAt: 0,
    });
    const p = project(pair, [restingAt('61717')]); // what formatRestPrice produced
    expect(decide(pair, p, 60_000, { ...ctx, bestA: '61717' })).toEqual({ type: 'idle', reason: 'maker resting' });
  });

  it('book outage: under BOOK_OUTAGE_CANCEL_MS the maker is preserved (idle, explainable)', () => {
    const start = 100_000;
    const pair = pairRow({ pricePolicy: 'best', bookOutageStartedAt: start, lastMakerPlacementAt: 0 });
    const p = project(pair, [restingAt('2500')]);
    const a = decide(pair, p, start + TUNING.BOOK_OUTAGE_CANCEL_MS - 1, {
      ...ctx,
      bestA: null,
      bookOutageObservedAt: start + TUNING.BOOK_OUTAGE_CANCEL_MS - 1,
    });
    expect(a.type).toBe('idle');
    expect((a as { reason: string }).reason).toMatch(/book unavailable/i);
  });

  it('book outage: at BOOK_OUTAGE_CANCEL_MS the maker cancel is requested', () => {
    const start = 100_000;
    const pair = pairRow({ pricePolicy: 'best', bookOutageStartedAt: start, lastMakerPlacementAt: 0 });
    const p = project(pair, [restingAt('2500')]);
    const a = decide(pair, p, start + TUNING.BOOK_OUTAGE_CANCEL_MS, {
      ...ctx,
      bestA: null,
      bookOutageObservedAt: start + TUNING.BOOK_OUTAGE_CANCEL_MS,
    });
    // Not a reprice: a pause cancel must NOT draw the reprice quota (spec).
    expect(a).toMatchObject({ type: 'cancel' });
    expect((a as { reprice?: boolean }).reprice).toBeUndefined();
  });

  it('book outage: NO cancel is possible when the whole venue is unreachable (no observable)', () => {
    const start = 100_000;
    const pair = pairRow({ pricePolicy: 'best', bookOutageStartedAt: start, lastMakerPlacementAt: 0 });
    const p = project(pair, [restingAt('2500')]);
    // bookOutageObservedAt null is the loop's certification that order-status
    // reads FAILED this tick: the cancel's own outcome would be unknown, so the
    // one correct action is none — never a guess, never a resend.
    const a = decide(pair, p, start + 10 * TUNING.BOOK_OUTAGE_CANCEL_MS, { ...ctx, bestA: null });
    expect(a).toEqual({ type: 'idle', reason: 'maker resting' });
  });

  it('book outage: an already-initiated cancel is re-confirmed idempotently', () => {
    const start = 100_000;
    const pair = pairRow({ pricePolicy: 'best', bookOutageStartedAt: start, lastMakerPlacementAt: 0 });
    const p = project(pair, [order({ state: 'OPEN', price: '2500', cancelRequested: 1 })]);
    const a = decide(pair, p, start + 1_000, { ...ctx, bestA: null, bookOutageObservedAt: start + 1_000 });
    expect(a).toMatchObject({ type: 'cancel' }); // retried, not swallowed by the pause
  });
});
