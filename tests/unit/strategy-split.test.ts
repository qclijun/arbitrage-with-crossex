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
      hours: 24,
      nowSec: NOW,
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

  it('drops a fee from another window instead of charging it twice', () => {
    const report = buildWindowReport({
      hours: 24,
      nowSec: NOW,
      bookRows: [row({ businessId: 'p-lighter_1', change: '1' })],
      ledger: [ledgerRow({})],
      prices: { ETH: 2000, BTC: 60000 },
      split: split(),
      fills: [{ symbol: 'LIGHTER_FUTURE_DOGE_USDC', sec: NOW - 30 * HOUR, feeUsd: 9 }],
    });
    expect(report.byStrategy!.every((s) => (s.feeUsd ?? 0) === 0)).toBe(true);
  });

  it('annualises each construction on the margin it occupies', () => {
    const report = buildWindowReport({
      hours: 24,
      nowSec: NOW,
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
      hours: 24,
      nowSec: NOW,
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
      hours: 24,
      nowSec: NOW,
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
