import { describe, expect, it } from 'vitest';
import { buildPeriodReport, type PeriodDump } from '../../scripts/attribute_period_core';
import { formatPeriodReport } from '../../scripts/attribute_period_format';

const ROOT = 'a'.repeat(40);
const marketAcc = (tokenId: string) => `0x${ROOT}0000${tokenId}000001`;

function makeBaseDump(): PeriodDump {
  const fromSec = Date.parse('2026-11-01T00:00:00+08:00') / 1000;
  const toSec = Date.parse('2026-12-01T00:00:00+08:00') / 1000;
  const hourlyEth: Array<[number, number]> = [];
  const hourlyBtc: Array<[number, number]> = [];
  for (let t = fromSec - 7200; t <= toSec + 7200; t += 3600) {
    // Gate 1h candle timestamp `t` closes at `t + 3600`: so `fromSec - 3600` is start, `toSec - 3600` is end.
    const ethPx = t <= fromSec - 3600 ? 2200 : t >= toSec - 3600 ? 1700 : 1950;
    const btcPx = t <= fromSec - 3600 ? 80000 : t >= toSec - 3600 ? 60000 : 70000;
    hourlyEth.push([t, ethPx]);
    hourlyBtc.push([t, btcPx]);
  }
  return {
    version: 1,
    observedAt: toSec + 3600,
    fromSec,
    toSec,
    bookRows: [],
    trades: [],
    positions: [],
    historyPositions: [],
    transfers: [],
    slices: [],
    slicesWithMovements: true,
    ledger: [{ id: 'pre', marketAcc: marketAcc('02'), timeSec: fromSec - 3600, settlementToken: '0' }],
    hourlyPrices: { ETH: hourlyEth, BTC: hourlyBtc },
    spotNow: { ETH: 1750, BTC: 61000 },
    borosBalanceNow: { ETH: 0.2, BTC: 0.002 },
    borosRateUpnlUsd: 5,
    truncation: { book: false, trades: false },
    fetchNotes: [],
  };
}

describe('buildPeriodReport', () => {
  it('computes dual-priced Boros settlements and zero rounding error', () => {
    const dump = makeBaseDump();
    const midSec = dump.fromSec + 15 * 86_400; // ETH = 1950 at mid
    dump.bookRows = [
      { id: 'b0', statementType: 'FUNDING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '0', balance: '1000', createTime: String(dump.fromSec * 1000) },
      { id: 'b1', statementType: 'FUNDING_FEE', exchangeType: 'HYPERLIQUID', coin: 'USDC', change: '30', balance: '30', createTime: String(midSec * 1000), businessId: 'p1_1' },
      { id: 'b2', statementType: 'FUNDING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '-10', balance: '990', createTime: String(midSec * 1000), businessId: 'p2_1' },
      { id: 'b3', statementType: 'TRADING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '-3', balance: '987', createTime: String(midSec * 1000) },
      { id: 'b4', statementType: 'INTEREST_ISOLATED', exchangeType: 'CROSSEX', coin: 'USDT', change: '-2', balance: '985', createTime: String(midSec * 1000) },
      { id: 'b5', statementType: 'TRANSFER_IN', exchangeType: 'CROSSEX', coin: 'USDT', change: '500', balance: '1485', createTime: String((midSec + 60) * 1000) },
    ];
    dump.ledger.push({ id: 'set-1', marketAcc: marketAcc('02'), timeSec: midSec, settlementToken: '0.01' });

    const r = buildPeriodReport(dump);
    expect(r.funding.usd).toBeCloseTo(20, 10);
    expect(r.boros.usdAtTime).toBeCloseTo(19.5, 6);
    expect(r.boros.usdAtEnd).toBeCloseTo(17.0, 6);
    expect(r.boros.usdAtNow).toBeCloseTo(17.5, 6);
    expect(r.netExclFeesUsd).toBeCloseTo(39.5, 6);
    expect(r.netInclFeesUsd).toBeCloseTo(34.5, 6);
    expect(r.roundingErrorUsd).toBe(0);
    expect(r.excludedTransfers).toBe(1);
    expect(r.weekly.map((w) => w.days)).toEqual([7, 7, 7, 9]);
  });

  it('reconstructs historical fixed->floating transition, opening/closing fill fees, and closed positions', () => {
    const dump = makeBaseDump();
    const nov10 = dump.fromSec + 9 * 86_400;
    const nov25 = dump.fromSec + 24 * 86_400;
    const nov27 = dump.fromSec + 26 * 86_400; // expiry/claim instant
    const nov29 = dump.fromSec + 28 * 86_400;
    const dec01 = dump.toSec + 1800; // post-window trade must be undone for window qtys

    // Current live positions: OKX ETH +5.783 (3.988 fixed->claimed + 1.795 new), plus DOGE +1000 (500 added on Dec 1)
    dump.positions = [
      { positionId: 'p-okx', symbol: 'OKX_FUTURE_ETH_USDT', qty: 5.783, marginUsd: 100, entryPrice: 2000 },
      { positionId: 'p-hl-eth', symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', qty: -5.783, marginUsd: 100, entryPrice: 2000 },
      { positionId: 'p-doge', symbol: 'BYBIT_FUTURE_DOGE_USDT', qty: 1000, marginUsd: 50, entryPrice: 0.1 },
      { positionId: 'p-l-doge', symbol: 'LIGHTER_FUTURE_DOGE_USDC', qty: -1000, marginUsd: 50, entryPrice: 0.1 },
    ];
    // Fully closed BTC position only exists in historyPositions
    dump.historyPositions = [
      { positionId: 'p-btc-closed', symbol: 'GATE_FUTURE_BTC_USDT', side: 'long' },
    ];

    dump.slices = [
      {
        contract: 'OKX_FUTURE_ETH_USDT',
        side: 'long',
        qty: 1.795,
        createdAtSec: nov25,
        events: [{ ms: nov25 * 1000 + 200, delta: 1.795 }],
      },
      {
        contract: 'OKX_FUTURE_ETH_USDT',
        side: 'long',
        qty: 3.988,
        createdAtSec: nov27,
        events: [{ ms: nov27 * 1000 + 200, delta: 3.988 }],
      },
      {
        contract: 'GATE_FUTURE_BTC_USDT',
        side: 'long',
        qty: 0,
        createdAtSec: nov10,
        events: [
          { ms: nov10 * 1000, delta: 0.2 },
          { ms: nov29 * 1000 + 500, delta: -0.2 },
        ],
      },
    ];

    dump.trades = [
      { transactionId: 't1', symbol: 'OKX_FUTURE_ETH_USDT', side: 'BUY', positionSide: 'NONE', qty: 1.795, price: 1800, feeUsd: 2, rpnlUsd: 0, atMs: nov25 * 1000 },
      { transactionId: 't2', symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', side: 'SELL', positionSide: 'NONE', qty: 1.795, price: 1800, feeUsd: 1, rpnlUsd: 0, atMs: nov25 * 1000 },
      { transactionId: 't3', symbol: 'GATE_FUTURE_BTC_USDT', side: 'BUY', positionSide: 'NONE', qty: 0.2, price: 65000, feeUsd: 5, rpnlUsd: 0, atMs: nov10 * 1000 },
      { transactionId: 't4', symbol: 'GATE_FUTURE_BTC_USDT', side: 'SELL', positionSide: 'NONE', qty: 0.2, price: 62000, feeUsd: 4, rpnlUsd: -600, atMs: nov29 * 1000 },
      // Post-window trade (must NOT pollute November basis/fees, MUST be undone for Nov 1..30 qty)
      { transactionId: 't5', symbol: 'BYBIT_FUTURE_DOGE_USDT', side: 'BUY', positionSide: 'NONE', qty: 500, price: 0.1, feeUsd: 99, rpnlUsd: 0, atMs: dec01 * 1000 },
      { transactionId: 't6', symbol: 'LIGHTER_FUTURE_DOGE_USDC', side: 'SELL', positionSide: 'NONE', qty: 500, price: 0.1, feeUsd: 99, rpnlUsd: 0, atMs: dec01 * 1000 },
    ];

    dump.ledger.push({ id: 'eth-boros', marketAcc: marketAcc('02'), timeSec: nov10, settlementToken: '0' });
    dump.bookRows = [
      // Pre-claim Nov 10: OKX held 3.988 (100% fixed) -> must go 100% to ETH fixed
      { id: 'f1', statementType: 'FUNDING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '-10', createTime: String(nov10 * 1000), businessId: 'p-okx_1' },
      // Post-claim Nov 28: OKX held 3.988 + 1.795 = 5.783 (100% floating) -> must go 100% to ETH floating
      { id: 'f2', statementType: 'FUNDING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '-6', createTime: String((nov27 + 3600) * 1000), businessId: 'p-okx_2' },
      // Closed BTC position on Nov 15 -> must attribute to BTC floating (NOT 未归类)
      { id: 'f3', statementType: 'FUNDING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '8', createTime: String((nov10 + 5 * 86_400) * 1000), businessId: 'p-btc-closed_1' },
      { id: 'tf1', statementType: 'TRADING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '-12', createTime: String(nov25 * 1000) },
    ];

    const r = buildPeriodReport(dump);
    expect(r.strategyUnplaced).toBeNull();
    const eth = r.byStrategy.find((s) => s.base === 'ETH')!;
    expect(eth.fixed!.fundingUsd).toBeCloseTo(-10, 10);
    expect(eth.floating!.fundingUsd).toBeCloseTo(-6, 10);
    // Opening fee (2 on OKX BUY matching +1.795 movement) + 1 on HL SELL (pre-claim: 3.988 fixed vs 1.795 floating? No, HL has no slice so proportional, OKX matches +1.795 movement = 100% floating!)
    expect(eth.floating!.feeUsd).toBeLessThanOrEqual(-2);
    const btc = r.byStrategy.find((s) => s.base === 'BTC')!;
    expect(btc.floating!.fundingUsd).toBeCloseTo(8, 10);
    expect(btc.floating!.feeUsd).toBeCloseTo(-9, 10); // both open (-5) and close (-4) matched to BTC slice
    // Post-window Dec 1 DOGE trades must be excluded from window execution
    expect(r.execution.byCoin.find((c) => c.coin === 'DOGE')).toBeUndefined();
  });

  it('guards unbalanced directional basis and reconciles cash, transfers, FX, and Boros MTM bridges', () => {
    const dump = makeBaseDump();
    const d5 = dump.fromSec + 5 * 86_400;
    const d15 = dump.fromSec + 15 * 86_400;
    const d20 = dump.fromSec + 20 * 86_400;
    dump.borosBalanceNow = { ETH: 0.11, BTC: 0.002 }; // +0.01 ETH settled in Nov, 0 after
    dump.ledger.push({ id: 'b-eth', marketAcc: marketAcc('02'), timeSec: d15, settlementToken: '0.01' });

    dump.transfers = [
      { id: 'tr-ext', coin: 'USDT', fromAccountType: 'SPOT', toAccountType: 'CROSSEX', amount: 2000, atMs: d5 * 1000 },
      { id: 'tr-out', coin: 'USDC', fromAccountType: 'CROSSEX_HYPERLIQUID', toAccountType: 'SPOT', amount: 500, atMs: d20 * 1000 },
      { id: 'tr-in', coin: 'USDC', fromAccountType: 'SPOT', toAccountType: 'CROSSEX_GATE', amount: 499, atMs: d20 * 1000 + 300_000 },
    ];
    dump.bookRows = [
      { id: 'r0', statementType: 'FUNDING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '0', balance: '500', createTime: String(dump.fromSec * 1000) },
      { id: 'r0b', statementType: 'FUNDING_FEE', exchangeType: 'HYPERLIQUID', coin: 'USDC', change: '0', balance: '500', createTime: String(dump.fromSec * 1000) },
      { id: 'r1', statementType: 'TRANSFER_IN', exchangeType: 'CROSSEX', coin: 'USDT', change: '2000', balance: '2500', createTime: String(d5 * 1000), businessId: 'tr-ext_1' },
      { id: 'r2', statementType: 'FUNDING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '50', balance: '2550', createTime: String(d15 * 1000) },
      { id: 'r3', statementType: 'TRADING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '-10', balance: '2540', createTime: String(d15 * 1000) },
      { id: 'r4', statementType: 'TRANSFER_OUT', exchangeType: 'HYPERLIQUID', coin: 'USDC', change: '-500', balance: '0', createTime: String(d20 * 1000), businessId: 'tr-out_1' },
      { id: 'r5', statementType: 'TRANSFER_IN', exchangeType: 'GATE', coin: 'USDC', change: '499', balance: '499', createTime: String(d20 * 1000 + 300_000), businessId: 'tr-in_1' },
      // FX convert USDC -> USDT with +1.50 spread
      { id: 'r6a', statementType: 'TRANSACTION', exchangeType: 'GATE', coin: 'USDC', change: '-499', balance: '0', createTime: String(d20 * 1000 + 310_000), businessId: 'fx1' },
      { id: 'r6b', statementType: 'TRANSACTION', exchangeType: 'CROSSEX', coin: 'USDT', change: '500.5', balance: '3040.5', createTime: String(d20 * 1000 + 310_000), businessId: 'fx1' },
      // Close realized PnL (+100 on CROSSEX USDT)
      { id: 'r7', statementType: 'TRANSACTION', exchangeType: 'CROSSEX', coin: 'USDT', change: '100', balance: '3140.5', createTime: String(d20 * 1000 + 400_000), businessId: 'close1' },
    ];
    dump.trades = [
      { transactionId: 'a1', symbol: 'BYBIT_FUTURE_DOGE_USDT', side: 'BUY', qty: 1000, price: 0.1, feeUsd: 5, rpnlUsd: 0, atMs: d15 * 1000 },
      { transactionId: 'a2', symbol: 'LIGHTER_FUTURE_DOGE_USDC', side: 'SELL', qty: 1000, price: 0.099, feeUsd: 5, rpnlUsd: 0, atMs: d15 * 1000 },
    ];

    const r = buildPeriodReport(dump);
    expect(r.execution.unbalancedCoins).toEqual([]);
    expect(r.execution.totalTradeBasisUsd).toBeCloseTo(-1, 10);
    expect(r.execution.fxSpreadUsd).toBeCloseTo(1.5, 10);
    expect(r.execution.internalBridgeFeesUsd).toBeCloseTo(-1, 10);
    expect(r.execution.externalDepositsCreditedUsd).toBeCloseTo(2000, 10);
    expect(r.execution.closeRealizedPnlUsd).toBeCloseTo(100, 10);
    expect(r.bridge.crossEx.cashBridgeResidualUsd).toBeCloseTo(0, 10);

    // Boros: startEth = 0.10 @ 2200 ($220), endEth = 0.11 @ 1700 ($187); startBtc = 0.002 @ 80000 ($160) -> 60000 ($120)
    // Price MTM = 0.10 * (-500) + 0.002 * (-20000) = -50 - 40 = -90
    expect(r.bridge.boros!.collateralPriceMtmUsd).toBeCloseTo(-90, 6);
    expect(r.bridge.boros!.startUsd + r.boros.usdAtEnd + r.bridge.boros!.collateralPriceMtmUsd)
      .toBeCloseTo(r.bridge.boros!.endUsd, 6);

    // Time-weighted avg CrossEx cash (~2673) is strictly between start (1000) and end (3640.5 - 100)
    expect(r.equity.avgCrossExUsd).toBeGreaterThan(2000);
    expect(r.equity.avgCrossExUsd).toBeLessThan(3500);

    // JSON round-trip & text format
    const cloned = buildPeriodReport(JSON.parse(JSON.stringify(dump)) as PeriodDump);
    expect(cloned).toEqual(r);
    const text = formatPeriodReport(r);
    expect(text).toContain('【一、已实现息差汇总（资金费 vs Boros 结算）】');
    expect(text).toContain('【二、币种 × 策略拆解（逐笔还原仓位与切片，不含账户利息）】');
    expect(text).toContain('【三、按周演变】');
    expect(text).toContain('【四、开平仓基差与调仓摩擦】');
    expect(text).toContain('【五、全口径账户净值桥接】');

    // Unbalanced directional trade refuses to fabricate basis
    dump.trades.push({ transactionId: 'a3', symbol: 'BYBIT_FUTURE_DOGE_USDT', side: 'BUY', qty: 100, price: 0.1, feeUsd: 0, rpnlUsd: 0, atMs: d15 * 1000 + 1000 });
    const unbalanced = buildPeriodReport(dump);
    expect(unbalanced.execution.unbalancedCoins).toEqual(['DOGE']);
    expect(unbalanced.execution.totalTradeBasisUsd).toBeNull();
  });

  it('numbers sections consecutively when weekly breakdown is omitted on a single-week window', () => {
    const fromSec = Date.parse('2026-11-30T00:00:00+08:00') / 1000;
    const toSec = Date.parse('2026-12-07T00:00:00+08:00') / 1000;
    const hourlyEth: Array<[number, number]> = [];
    const hourlyBtc: Array<[number, number]> = [];
    for (let t = fromSec - 7200; t <= toSec + 7200; t += 3600) {
      hourlyEth.push([t, 1500]);
      hourlyBtc.push([t, 50000]);
    }
    const dump: PeriodDump = {
      ...makeBaseDump(),
      observedAt: toSec + 3600,
      fromSec,
      toSec,
      ledger: [{ id: 'pre', marketAcc: marketAcc('02'), timeSec: fromSec - 3600, settlementToken: '0' }],
      hourlyPrices: { ETH: hourlyEth, BTC: hourlyBtc },
    };
    const r = buildPeriodReport(dump);
    expect(r.weekly).toEqual([]);
    const text = formatPeriodReport(r);
    expect(text).toContain('【一、已实现息差汇总（资金费 vs Boros 结算）】');
    expect(text).toContain('【二、币种 × 策略拆解（逐笔还原仓位与切片，不含账户利息）】');
    expect(text).toContain('【三、开平仓基差与调仓摩擦】');
    expect(text).toContain('【四、全口径账户净值桥接】');
    expect(text).not.toContain('按周演变');
    expect(text).not.toContain('【五、');
  });
});
