import { describe, expect, it } from 'vitest';
import { groupBook, type GroupInput, type GroupSlice } from './grouping';

// The 2026-11-29 BTC book (issue positions-slice-grouping/01): the ledger
// pairs HL with Gate, the LP alone paired HL with Bybit.
const PX = 90_000;
const perp = (venue: string, side: 'LONG' | 'SHORT', symbol: string, size: number) => ({ venue, side, symbol, size, notionalUsd: size * PX, quoteTwin: false });
const slice = (id: string, long: string, short: string, size: number): GroupSlice => ({ id, long: { venue: long, size }, short: { venue: short, size } });

const BYBIT_SLICES = [0.031, ...Array<number>(7).fill(0.033)].map((size, i) => slice(`fs-bybit-${i}`, 'BYBIT', 'LIGHTER', size));
const BOOK: GroupInput = {
  perps: [
    perp('BYBIT', 'LONG', 'BYBIT_FUTURE_BTC_USDT', 0.262),
    perp('GATE', 'LONG', 'GATE_FUTURE_BTC_USDT', 0.3564),
    perp('HYPERLIQUID', 'SHORT', 'HYPERLIQUID_FUTURE_BTC_USDC', 0.3061),
    perp('LIGHTER', 'SHORT', 'LIGHTER_FUTURE_BTC_USDC', 0.3452),
    perp('OKX', 'LONG', 'OKX_FUTURE_BTC_USDT', 0.0329),
  ],
  boros: [{
    marketId: 243,
    legs: [{ venue: 'GATE', side: 'LONG', size: 0.1224 }, { venue: 'HYPERLIQUID', side: 'SHORT', size: 0.1224 }],
    size: 0.1224,
    notionalUsd: 0.1224 * PX,
    maturity: Date.UTC(2026, 11, 25, 8) / 1000,
  }],
  restShare: 0.001,
  slices: [
    ...BYBIT_SLICES,
    slice('claim:7ca323a5', 'GATE', 'HYPERLIQUID', 0.1837),
    slice('fs-ba1043ee', 'GATE', 'LIGHTER', 0.0503),
    slice('fs-okx', 'OKX', 'LIGHTER', 0.0329),
  ],
};

const shape = (input: GroupInput) => {
  const r = groupBook(input);
  return {
    cards: r.cards
      .map((c) => `${c.kind} ${c.longVenue}/${c.shortVenue} ${c.size.toFixed(4)} boros:${c.boros.map((b) => b.marketId).join(',')} slices:${c.sliceIds?.length ?? 0}`)
      .sort(),
    ungrouped: r.ungrouped,
  };
};

describe('groupBook with the slice ledger', () => {
  it('groups claimed perps by slice and pairs only the unclaimed rest', () => {
    expect(shape(BOOK)).toEqual({
      cards: [
        'floating BYBIT/LIGHTER 0.2620 boros: slices:8',
        'floating GATE/HYPERLIQUID 0.1837 boros: slices:1',
        'floating GATE/LIGHTER 0.0503 boros: slices:1',
        'floating OKX/LIGHTER 0.0329 boros: slices:1',
        'hedged GATE/HYPERLIQUID 0.1224 boros:243 slices:0',
      ],
      ungrouped: { perps: [], boros: [] },
    });
  });

  it('never pairs across slices: each card holds the legs its slices name', () => {
    const r = groupBook(BOOK);
    const bybit = r.cards.find((c) => c.kind === 'floating' && c.longVenue === 'BYBIT')!;
    expect(bybit.perps.map((p) => [p.venue, p.side, Number(p.size.toFixed(6))])).toEqual([['BYBIT', 'LONG', 0.262], ['LIGHTER', 'SHORT', 0.262]]);
    expect(bybit.sliceIds).toEqual(BYBIT_SLICES.map((s) => s.id));
  });

  it('caps a claim at what is held and never pairs a one-legged claim across slices', () => {
    const r = groupBook({
      perps: [perp('BYBIT', 'LONG', 'B', 0.2), perp('LIGHTER', 'SHORT', 'L', 0.3), perp('GATE', 'LONG', 'G', 0.1)],
      boros: [],
      restShare: 0.001,
      slices: [slice('over', 'BYBIT', 'LIGHTER', 0.25), slice('gone', 'OKX', 'LIGHTER', 0.05)],
    });
    // 'over' owns 0.25 of Lighter, 'gone' the other 0.05 with no OKX leg: nothing is left for Gate.
    expect(r.cards.map((c) => `${c.kind} ${c.longVenue}/${c.shortVenue} ${c.size.toFixed(4)} ${c.perps.map((p) => p.size.toFixed(2)).join('/')}`)).toEqual([
      'floating BYBIT/LIGHTER 0.2000 0.20/0.25',
    ]);
    expect(r.ungrouped.perps.map((p) => `${p.venue} ${p.size.toFixed(2)}`).sort()).toEqual(['GATE 0.10', 'LIGHTER 0.05']);
  });

  it('without slices keeps the solver-only result', () => {
    const { slices: _slices, ...lpOnly } = BOOK;
    expect(groupBook(lpOnly).cards.some((c) => c.kind === 'floating')).toBe(false);
  });
});
