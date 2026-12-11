import { describe, expect, it } from 'vitest';
import { groupBook, type GroupInput, type GroupSlice } from './grouping';

// The 2026-11-29 BTC book (issue positions-slice-grouping/01): the ledger
// pairs HL with Gate, the LP alone paired HL with Bybit.
const PX = 90_000;
const perp = (venue: string, side: 'LONG' | 'SHORT', symbol: string, size: number, quoteTwin = false) => ({ venue, side, symbol, size, notionalUsd: size * PX, quoteTwin });
const slice = (id: string, long: string, short: string, size: number, longTwin = false): GroupSlice => ({
  id,
  long: { venue: long, size, ...(longTwin ? { quoteTwin: true } : {}) },
  short: { venue: short, size },
});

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

  // The live 2026-12 BTC book: four funding slices long the Binance USDC twin
  // against HL shorts. The twin leg is a different book from Binance USDT, so
  // it must never reach the Boros solver — but the slices naming it own it.
  const TWIN_BOOK: GroupInput = {
    perps: [
      perp('BINANCE', 'LONG', 'BINANCE_FUTURE_BTC_USDC', 0.084, true),
      perp('BYBIT', 'LONG', 'BYBIT_FUTURE_BTC_USDT', 0.021),
      perp('HYPERLIQUID', 'SHORT', 'HYPERLIQUID_FUTURE_BTC_USDC', 0.105),
    ],
    boros: [],
    restShare: 0.001,
    slices: [
      ...Array<number>(4).fill(0.021).map((size, i) => slice(`fs-twin-${i}`, 'BINANCE', 'HYPERLIQUID', size, true)),
      slice('fs-bybit', 'BYBIT', 'HYPERLIQUID', 0.021),
    ],
  };

  it('a slice naming a USDC twin claims the twin leg into its floating card', () => {
    expect(shape(TWIN_BOOK)).toEqual({
      cards: [
        'floating BINANCE/HYPERLIQUID 0.0840 boros: slices:4',
        'floating BYBIT/HYPERLIQUID 0.0210 boros: slices:1',
      ],
      ungrouped: { perps: [], boros: [] },
    });
    const twin = groupBook(TWIN_BOOK).cards.find((c) => c.longVenue === 'BINANCE')!;
    expect(twin.perps.map((p) => ({ ...p, size: Number(p.size.toFixed(6)) }))).toEqual([
      { venue: 'BINANCE', side: 'LONG', symbol: 'BINANCE_FUTURE_BTC_USDC', size: 0.084, quoteTwin: true },
      { venue: 'HYPERLIQUID', side: 'SHORT', symbol: 'HYPERLIQUID_FUTURE_BTC_USDC', size: 0.084, quoteTwin: false },
    ]);
  });

  it('twin size no slice claimed stays Ungrouped; a slice not naming the twin cannot claim it', () => {
    const r = groupBook({
      perps: [
        perp('BINANCE', 'LONG', 'BINANCE_FUTURE_BTC_USDC', 0.03, true),
        perp('HYPERLIQUID', 'SHORT', 'HYPERLIQUID_FUTURE_BTC_USDC', 0.03),
      ],
      boros: [],
      restShare: 0.001,
      slices: [slice('fs-twin', 'BINANCE', 'HYPERLIQUID', 0.021, true), slice('fs-plain', 'BINANCE', 'HYPERLIQUID', 0.009)],
    });
    // fs-twin takes 0.021 of each leg; fs-plain names the primary contract, so
    // the 0.009 twin remainder stays Ungrouped and HL's 0.009 stays loose.
    expect(r.cards.map((c) => `${c.kind} ${c.longVenue}/${c.shortVenue} ${c.size.toFixed(4)}`)).toEqual(['floating BINANCE/HYPERLIQUID 0.0210']);
    expect(r.ungrouped.perps.map((p) => `${p.venue} ${p.side} ${p.size.toFixed(4)} twin:${p.quoteTwin}`).sort()).toEqual([
      'BINANCE LONG 0.0090 twin:true',
      'HYPERLIQUID SHORT 0.0090 twin:false',
    ]);
  });

  it('a twin slice and a primary slice at one venue stay separate cards', () => {
    const r = groupBook({
      perps: [
        perp('BINANCE', 'LONG', 'BINANCE_FUTURE_BTC_USDT', 0.021),
        perp('BINANCE', 'LONG', 'BINANCE_FUTURE_BTC_USDC', 0.021, true),
        perp('HYPERLIQUID', 'SHORT', 'HYPERLIQUID_FUTURE_BTC_USDC', 0.042),
      ],
      boros: [],
      restShare: 0.001,
      slices: [slice('fs-main', 'BINANCE', 'HYPERLIQUID', 0.021), slice('fs-twin', 'BINANCE', 'HYPERLIQUID', 0.021, true)],
    });
    expect(r.cards.map((c) => c.perps.find((p) => p.side === 'LONG')!.symbol).sort()).toEqual([
      'BINANCE_FUTURE_BTC_USDC',
      'BINANCE_FUTURE_BTC_USDT',
    ]);
    expect(r.ungrouped).toEqual({ perps: [], boros: [] });
  });

  it('without slices keeps the solver-only result', () => {
    const { slices: _slices, ...lpOnly } = BOOK;
    expect(groupBook(lpOnly).cards.some((c) => c.kind === 'floating')).toBe(false);
  });
});
