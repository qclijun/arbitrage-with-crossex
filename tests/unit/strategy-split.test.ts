import { describe, expect, it } from 'vitest';
import { buildStrategySplit, coinOfSymbol, residualKind } from '../../scripts/strategy_split';
import { buildWindowReport, type AccountRow, type LedgerRow } from '../../scripts/attribute_carry_core';

const NOW = 1_800_000_000;
const HOUR = 3600;
const ROOT = 'a'.repeat(40);
const marketAcc = (tokenId: string) => `0x${ROOT}0002${tokenId}000001`;

const position = (positionId: string, symbol: string, qty: number, marginUsd = 100) =>
  ({ positionId, symbol, qty, marginUsd });

describe('coin of a contract symbol', () => {
  it('names the base coin', () => {
    expect(coinOfSymbol('GATE_FUTURE_BTC_USDT')).toBe('BTC');
    expect(coinOfSymbol('LIGHTER_FUTURE_DOGE_USDC')).toBe('DOGE');
  });

  it('refuses a symbol that carries no coin', () => {
    expect(coinOfSymbol('ETH')).toBeNull();
    expect(coinOfSymbol('ETH_USDT_EXTRA')).toBeNull();
  });
});

describe('fixed versus floating quantity', () => {
  const slices = (qty: number, createdAtSec: number) => [{
    contract: 'HYPERLIQUID_FUTURE_ETH_USDC', side: 'short' as const, qty, createdAtSec,
  }];

  it('puts a coin with no Boros leg entirely in the floating book', () => {
    const split = buildStrategySplit({
      positions: [position('p1', 'LIGHTER_FUTURE_DOGE_USDC', -10)],
      slices: [{ contract: 'LIGHTER_FUTURE_DOGE_USDC', side: 'short', qty: 10, createdAtSec: NOW - 9 * HOUR }],
      borosCoins: [],
    });
    expect(split.share('LIGHTER_FUTURE_DOGE_USDC', 'short', NOW)).toBe(1);
    expect(split.share('LIGHTER_FUTURE_DOGE_USDC', 'short', NOW - 10 * HOUR)).toBe(0);
    expect(residualKind(split, 'DOGE')).toBe('unknown');
    expect(split.problems).toEqual([]);
  });

  it('splits a contract two constructions share by the slice size at settlement time', () => {
    // OKX ETH holds 3.988 the Boros hedge locked earlier plus 1.795 opened as a
    // two-leg slice; a settlement before the slice belongs entirely to the hedge.
    const split = buildStrategySplit({
      positions: [position('p-jobx', 'OKX_FUTURE_ETH_USDT', 5.783)],
      slices: [{ contract: 'OKX_FUTURE_ETH_USDT', side: 'long', qty: 1.795, createdAtSec: NOW - 2 * 24 * HOUR }],
      borosCoins: ['ETH'],
    });
    expect(split.share('OKX_FUTURE_ETH_USDT', 'long', NOW)).toBeCloseTo(1.795 / 5.783, 12);
    expect(split.share('OKX_FUTURE_ETH_USDT', 'long', NOW - 3 * 24 * HOUR)).toBe(0);
    expect(residualKind(split, 'ETH')).toBe('fixed');
  });

  it('reports slices that outgrow the venue position instead of inventing quantity', () => {
    const split = buildStrategySplit({
      positions: [position('p1', 'LIGHTER_FUTURE_BTC_USDC', -0.031)],
      slices: [{ contract: 'LIGHTER_FUTURE_BTC_USDC', side: 'short', qty: 0.05, createdAtSec: NOW - HOUR }],
      borosCoins: [],
    });
    expect(split.share('LIGHTER_FUTURE_BTC_USDC', 'short', NOW)).toBe(1);
    expect(split.problems.join(' ')).toMatch(/slices hold/);
  });

  it('reports a slice with no open position as unplaceable', () => {
    const split = buildStrategySplit({
      positions: [],
      slices: [{ contract: 'BYBIT_FUTURE_DOGE_USDT', side: 'long', qty: 1499, createdAtSec: NOW - HOUR }],
      borosCoins: [],
    });
    expect(split.problems.join(' ')).toMatch(/no open position/);
    expect(split.share('BYBIT_FUTURE_DOGE_USDT', 'long', NOW)).toBe(0);
  });
});

describe('byStrategy in a window report', () => {
  const row = (patch: Partial<AccountRow>): AccountRow => ({
    statementType: 'FUNDING_FEE',
    exchangeType: 'LIGHTER',
    coin: 'USDT',
    change: '0',
    createTime: String((NOW - 60) * 1000),
    ...patch,
  });
  const ledgerRow = (patch: Partial<LedgerRow>): LedgerRow => ({
    id: 's1', marketAcc: marketAcc('02'), timeSec: NOW - 60, settlementToken: '0', ...patch,
  });

  const split = () => buildStrategySplit({
    positions: [
      position('p-lighter', 'LIGHTER_FUTURE_DOGE_USDC', -100),
      position('p-bybit', 'BYBIT_FUTURE_DOGE_USDT', 100),
      position('p-okx', 'OKX_FUTURE_ETH_USDT', 5),
    ],
    slices: [
      { contract: 'LIGHTER_FUTURE_DOGE_USDC', side: 'short', qty: 100, createdAtSec: NOW - 48 * HOUR },
      { contract: 'BYBIT_FUTURE_DOGE_USDT', side: 'long', qty: 100, createdAtSec: NOW - 48 * HOUR },
      { contract: 'OKX_FUTURE_ETH_USDT', side: 'long', qty: 1, createdAtSec: NOW - 48 * HOUR },
    ],
    borosCoins: ['ETH'],
    borosMargin: { ETH: 40 },
  });

  it('places each dollar on a coin and a construction without changing the totals', () => {
    const report = buildWindowReport({
      fromSec: NOW - 24 * 3600,
      toSec: NOW,
      bookRows: [
        row({ businessId: 'p-lighter_1', change: '4' }),
        row({ businessId: 'p-bybit_1', exchangeType: 'CROSSEX', change: '-1' }),
        row({ businessId: 'p-okx_1', exchangeType: 'CROSSEX', change: '-2' }),
        row({ statementType: 'TRADING_FEE', change: '-0.3' }),
      ],
      ledger: [ledgerRow({ settlementToken: '0.001' })],
      prices: { ETH: 2000, BTC: 60000 },
      split: split(),
      fills: [{ symbol: 'LIGHTER_FUTURE_DOGE_USDC', sec: NOW - 60, feeUsd: 0.3 }],
    });
    const byKind = new Map(report.byStrategy!.map((s) => [`${s.base}|${s.kind}`, s]));
    expect(byKind.get('DOGE|floating')!.fundingUsd).toBeCloseTo(3, 12);
    expect(byKind.get('DOGE|floating')!.feeUsd).toBeCloseTo(-0.3, 12);
    // OKX is 1/5 floating, so 4/5 of its -2 is the Boros hedge.
    expect(byKind.get('ETH|fixed')!.fundingUsd).toBeCloseTo(-1.6, 12);
    expect(byKind.get('ETH|fixed')!.borosUsd).toBeCloseTo(2, 12);
    expect(byKind.get('ETH|floating')!.fundingUsd).toBeCloseTo(-0.4, 12);
    expect(report.byStrategy!.reduce((a, s) => a + s.fundingUsd, 0)).toBeCloseTo(report.funding.usd, 12);
    expect(report.byStrategy!.reduce((a, s) => a + (s.feeUsd ?? 0), 0)).toBeCloseTo(report.tradingFee.usd, 12);
    expect(report.strategyGap).toBeNull();
  });

  it('applies both fill window edges when allocating fees', () => {
    const report = buildWindowReport({
      fromSec: NOW - 24 * 3600,
      toSec: NOW,
      bookRows: [
        row({ businessId: 'p-lighter_1', change: '1' }),
        row({ statementType: 'TRADING_FEE', change: '-1' }),
      ],
      ledger: [ledgerRow({})],
      prices: { ETH: 2000, BTC: 60000 },
      split: split(),
      fills: [
        { symbol: 'LIGHTER_FUTURE_DOGE_USDC', sec: NOW - 30 * HOUR, feeUsd: 9 },
        { symbol: 'LIGHTER_FUTURE_DOGE_USDC', sec: NOW, feeUsd: 1 },
        { symbol: 'LIGHTER_FUTURE_DOGE_USDC', sec: NOW + 1, feeUsd: 8 },
      ],
    });
    const doge = report.byStrategy!.find((s) => s.base === 'DOGE' && s.kind === 'floating')!;
    expect(doge.feeUsd).toBe(-1);
    expect(report.byStrategy!.reduce((a, s) => a + (s.feeUsd ?? 0), 0)).toBe(-1);
  });

  it('annualises each construction on the margin it occupies', () => {
    const report = buildWindowReport({
      fromSec: NOW - 24 * 3600,
      toSec: NOW,
      bookRows: [
        row({ businessId: 'p-lighter_1', change: '2' }),
        row({ businessId: 'p-okx_1', exchangeType: 'CROSSEX', change: '-1' }),
      ],
      ledger: [ledgerRow({ settlementToken: '0' })],
      prices: { ETH: 2000, BTC: 60000 },
      split: split(),
      fills: [],
    });
    const byKind = new Map(report.byStrategy!.map((s) => [`${s.base}|${s.kind}`, s]));
    // DOGE: two positions at 100 USD margin each, all floating.
    expect(byKind.get('DOGE|floating')!.marginUsd).toBe(200);
    // ETH: OKX holds 5 at 100 USD margin, 1/5 floating; Boros adds its own margin.
    expect(byKind.get('ETH|fixed')!.marginUsd).toBeCloseTo(80 + 40, 12);
    expect(byKind.get('ETH|floating')!.marginUsd).toBeCloseTo(20, 12);
    const annual = byKind.get('DOGE|floating')!.annualizedOnMargin!;
    expect(annual).toBeCloseTo((2 * 365) / 200, 12);
  });

  it('leaves a fixed construction unpriced when Boros margin is missing', () => {
    const report = buildWindowReport({
      fromSec: NOW - 24 * 3600,
      toSec: NOW,
      bookRows: [row({ businessId: 'p-okx_1', exchangeType: 'CROSSEX', change: '-1' })],
      ledger: [ledgerRow({ settlementToken: '0' })],
      prices: { ETH: 2000, BTC: 60000 },
      split: buildStrategySplit({
        positions: [position('p-okx', 'OKX_FUTURE_ETH_USDT', 5)],
        slices: [],
        borosCoins: ['ETH'],
        borosMargin: null,
      }),
      fills: [],
    });
    const fixed = report.byStrategy!.find((s) => s.kind === 'fixed')!;
    expect(fixed.marginUsd).toBeNull();
    expect(fixed.annualizedOnMargin).toBeNull();
    expect(fixed.netUsd).not.toBeNull();
    expect(report.strategyGap).toMatch(/Boros 保证金/);
  });

  it('says why the split is missing rather than reporting zeros', () => {
    const report = buildWindowReport({
      fromSec: NOW - 24 * 3600,
      toSec: NOW,
      bookRows: [row({ change: '1' })],
      ledger: [ledgerRow({})],
      prices: { ETH: 2000, BTC: 60000 },
      splitGap: 'terminal down',
    });
    expect(report.byStrategy).toBeNull();
    expect(report.strategyGap).toBe('terminal down');
    expect(report.funding.usd).toBe(1);
  });
});

describe('a slice redeemed inside the window', () => {
  /* The 11-29 BTC case: 0.1837 was adopted as a floating pair on 11-27 and
     closed on 11-29 while the 0.1224 fixed hedge stayed put. The slice now
     holds 0, and reading that current size backwards would hand both its
     funding and its closing fee to the fixed book. */
  const OPENED = NOW - 20 * HOUR;
  const BORN = NOW - 19 * HOUR;
  const CLOSED = NOW - 2 * HOUR;
  const REDEEMED = 0.1837;
  const LEGACY = 0.0503;
  const FIXED = 0.1224; // 0.1727 still held minus the 0.0503 legacy slice

  // Booked by the engine a moment after the fill, inside the same second.
  const events = [
    { ms: BORN * 1000, delta: REDEEMED },
    { ms: CLOSED * 1000 + 999, delta: -REDEEMED },
  ];
  const AT_MS = BORN * 1000;

  const splitWith = (withMovements = true) => buildStrategySplit({
    positions: [position('p-gate', 'GATE_FUTURE_BTC_USDT', FIXED + LEGACY)],
    slices: [
      { contract: 'GATE_FUTURE_BTC_USDT', side: 'long', qty: LEGACY, createdAtSec: OPENED },
      {
        contract: 'GATE_FUTURE_BTC_USDT', side: 'long', qty: 0, createdAtSec: BORN,
        ...(withMovements ? { events } : {}),
      },
    ],
    borosCoins: ['BTC'],
    borosMargin: { BTC: 30 },
  });

  it('counts the redeemed quantity as floating only while it was booked', () => {
    const split = splitWith();
    // Before it was adopted only the legacy slice floats.
    expect(split.share('GATE_FUTURE_BTC_USDT', 'long', BORN - HOUR))
      .toBeCloseTo(LEGACY / (LEGACY + FIXED), 12);
    // While it was held it is floating, next to the legacy slice.
    expect(split.share('GATE_FUTURE_BTC_USDT', 'long', BORN + HOUR))
      .toBeCloseTo((LEGACY + REDEEMED) / (LEGACY + REDEEMED + FIXED), 12);
    // After the redemption only the legacy slice floats.
    expect(split.share('GATE_FUTURE_BTC_USDT', 'long', CLOSED + HOUR))
      .toBeCloseTo(LEGACY / (LEGACY + FIXED), 12);
  });

  it('uses the slice quantity at a past window right edge for margin', () => {
    const toSec = BORN + HOUR;
    const report = buildWindowReport({
      fromSec: BORN,
      toSec,
      bookRows: [],
      ledger: [{ id: 's-btc', marketAcc: marketAcc('01'), timeSec: toSec, settlementToken: '0' }],
      prices: { ETH: 2000, BTC: 60000 },
      split: splitWith(),
      fills: [],
    });
    const byKind = new Map(report.byStrategy!.map((s) => [`${s.base}|${s.kind}`, s]));
    const floatingShare = (LEGACY + REDEEMED) / (LEGACY + REDEEMED + FIXED);
    expect(byKind.get('BTC|floating')!.marginUsd).toBeCloseTo(100 * floatingShare, 12);
    expect(byKind.get('BTC|fixed')!.marginUsd).toBeCloseTo(100 * (1 - floatingShare) + 30, 12);
  });

  it('does not charge the closing fee to the fixed book', () => {
    const report = buildWindowReport({
      fromSec: NOW - 24 * 3600,
      toSec: NOW,
      bookRows: [
        { statementType: 'FUNDING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '-2', createTime: String((BORN + HOUR) * 1000), businessId: 'p-gate_1' },
        { statementType: 'TRADING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '-4', createTime: String((NOW - 3 * HOUR) * 1000) },
      ],
      ledger: [{ id: 's-btc', marketAcc: marketAcc('01'), timeSec: NOW - 60, settlementToken: '0.0001' }],
      prices: { ETH: 2000, BTC: 60000 },
      split: splitWith(),
      fills: [{ symbol: 'GATE_FUTURE_BTC_USDT', sec: NOW - 3 * HOUR, feeUsd: 4 }],
    });
    const byKind = new Map(report.byStrategy!.map((s) => [`${s.base}|${s.kind}`, s]));
    const floatingShare = (LEGACY + REDEEMED) / (LEGACY + REDEEMED + FIXED);
    // The fee is booked while the leg was still floating.
    expect(byKind.get('BTC|floating')!.feeUsd).toBeCloseTo(-4 * floatingShare, 12);
    expect(byKind.get('BTC|fixed')!.feeUsd).toBeCloseTo(-4 * (1 - floatingShare), 12);
    expect(byKind.get('BTC|floating')!.fundingUsd).toBeCloseTo(-2 * floatingShare, 12);
    expect(byKind.get('BTC|fixed')!.fundingUsd).toBeCloseTo(-2 * (1 - floatingShare), 12);
    expect(byKind.get('BTC|fixed')!.borosUsd).toBeCloseTo(6, 12);
    expect(report.strategyProblems).toEqual([]);
  });

  it('charges a closing fill to the floating book even when its movement books in the same instant', () => {
    const report = buildWindowReport({
      fromSec: NOW - 24 * 3600,
      toSec: NOW,
      bookRows: [
        { statementType: 'TRADING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '-4', createTime: String(CLOSED * 1000 + 500) },
      ],
      ledger: [{ id: 's-btc', marketAcc: marketAcc('01'), timeSec: NOW - 60, settlementToken: '0' }],
      prices: { ETH: 2000, BTC: 60000 },
      split: splitWith(),
      // The fill lands 499 ms before the ledger books its own reduction.
      fills: [{ symbol: 'GATE_FUTURE_BTC_USDT', sec: CLOSED, feeUsd: 4, atMs: CLOSED * 1000 + 500, qty: REDEEMED }],
    });
    const byKind = new Map(report.byStrategy!.map((s) => [`${s.base}|${s.kind}`, s]));
    expect(byKind.get('BTC|floating')!.feeUsd).toBeCloseTo(-4, 12);
    expect(byKind.get('BTC|fixed')!.feeUsd).toBeCloseTo(0, 12);
  });

  it('charges an opening fill to the floating book it opened', () => {
    const report = buildWindowReport({
      fromSec: NOW - 24 * 3600,
      toSec: NOW,
      bookRows: [
        { statementType: 'TRADING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '-4', createTime: String(AT_MS - 500) },
      ],
      ledger: [{ id: 's-btc', marketAcc: marketAcc('01'), timeSec: NOW - 60, settlementToken: '0' }],
      prices: { ETH: 2000, BTC: 60000 },
      split: splitWith(),
      fills: [{ symbol: 'GATE_FUTURE_BTC_USDT', sec: BORN, feeUsd: 4, atMs: AT_MS - 500, qty: REDEEMED }],
    });
    const byKind = new Map(report.byStrategy!.map((s) => [`${s.base}|${s.kind}`, s]));
    const opened = (LEGACY + REDEEMED) / (LEGACY + REDEEMED + FIXED);
    expect(byKind.get('BTC|floating')!.feeUsd).toBeCloseTo(-4 * opened, 12);
    expect(byKind.get('BTC|fixed')!.feeUsd).toBeCloseTo(-4 * (1 - opened), 12);
  });

  it('falls back to the current size when the ledger movements are absent', () => {
    const split = splitWith(false);
    // Documented fallback: a redeemed leg contributes nothing, so the whole
    // window looks fixed — the CLI reports that as a warning instead.
    expect(split.share('GATE_FUTURE_BTC_USDT', 'long', BORN + HOUR))
      .toBeCloseTo(LEGACY / (LEGACY + FIXED), 12);
  });
});
