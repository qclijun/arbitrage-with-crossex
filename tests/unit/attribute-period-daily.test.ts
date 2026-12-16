import { describe, expect, it } from 'vitest';
import { buildPeriodReport, type PeriodDump } from '../../scripts/attribute_period_core';
import { buildDailyAttribution } from '../../scripts/attribute_period_daily';

const ROOT = 'a'.repeat(40);
const marketAcc = (tokenId: string) => `0x${ROOT}0000${tokenId}000001`;
const DAY = 86_400;

/** Three complete Taipei days (Dec 10–12), activity on each day. */
function makeDump(opts: { crossMidnightBridge?: boolean } = {}): PeriodDump {
  const fromSec = Date.parse('2026-12-10T00:00:00+08:00') / 1000;
  const toSec = fromSec + 3 * DAY;
  const d1 = fromSec + DAY;
  const d2 = fromSec + 2 * DAY;
  const hourly = (px: number): Array<[number, number]> => {
    const rows: Array<[number, number]> = [];
    for (let t = fromSec - 7200; t <= toSec + 7200; t += 3600) rows.push([t, px]);
    return rows;
  };
  const book = (
    id: string, statementType: string, change: string, atSec: number,
    extra: Partial<PeriodDump['bookRows'][number]> = {},
  ) => ({ id, statementType, exchangeType: 'CROSSEX', coin: 'USDT', change, createTime: String(atSec * 1000), ...extra });
  // Same-day pair inside Dec 11, or straddling the Dec 11→12 Taipei midnight (10 min apart).
  const bridgeOutAt = opts.crossMidnightBridge ? d2 - 300 : d1 + 30_000;
  const bridgeInAt = opts.crossMidnightBridge ? d2 + 300 : d1 + 33_000;

  return {
    version: 1,
    observedAt: toSec + 3600,
    fromSec,
    toSec,
    bookRows: [
      // Day 1 (Dec 10): funding +10, fee -5 (BTC buy), interest -1, Boros ETH +0.01
      book('f1', 'FUNDING_FEE', '10', fromSec + 3600, { exchangeType: 'HYPERLIQUID', coin: 'USDC' }),
      book('tf1', 'TRADING_FEE', '-5', fromSec + 7200),
      book('i1', 'INTEREST_ISOLATED', '-1', fromSec + 10_000),
      // Day 2 (Dec 11): BTC floating funding +8, fee -4 (BTC sell), interest -2, Boros +0.02, FX +1.5, same-day bridge pair
      book('f2', 'FUNDING_FEE', '8', d1 + 3600, { businessId: 'p-btc_1' }),
      book('tf2', 'TRADING_FEE', '-4', d1 + 7200),
      book('i2', 'INTEREST_ISOLATED', '-2', d1 + 10_000),
      book('fxa', 'TRANSACTION', '-499', d1 + 20_000, { coin: 'USDC', exchangeType: 'GATE', businessId: 'fx1' }),
      book('fxb', 'TRANSACTION', '500.5', d1 + 20_000, { businessId: 'fx1' }),
      book('bo', 'TRANSFER_OUT', '-500', bridgeOutAt, { coin: 'USDC', exchangeType: 'HYPERLIQUID', businessId: 'tr-out_1' }),
      book('bi', 'TRANSFER_IN', '498', bridgeInAt, { coin: 'USDC', exchangeType: 'GATE', businessId: 'tr-in_1' }),
      // Day 3 (Dec 12): funding -3, interest -0.5, Boros +0.005
      book('f3', 'FUNDING_FEE', '-3', d2 + 3600),
      book('i3', 'INTEREST_ISOLATED', '-0.5', d2 + 10_000),
    ],
    trades: [
      { transactionId: 'btc-buy', symbol: 'GATE_FUTURE_BTC_USDT', side: 'BUY', qty: 0.2, price: 60_000, feeUsd: 5, rpnlUsd: 0, atMs: (fromSec + 7200) * 1000 },
      { transactionId: 'btc-sell', symbol: 'GATE_FUTURE_BTC_USDT', side: 'SELL', qty: 0.2, price: 59_000, feeUsd: 4, rpnlUsd: -200, atMs: (d1 + 7200) * 1000 },
    ],
    positions: [],
    historyPositions: [{ positionId: 'p-btc', symbol: 'GATE_FUTURE_BTC_USDT', side: 'long' }],
    transfers: [
      { id: 'tr-out', coin: 'USDC', fromAccountType: 'CROSSEX_HYPERLIQUID', toAccountType: 'SPOT', amount: 500, atMs: bridgeOutAt * 1000 },
      { id: 'tr-in', coin: 'USDC', fromAccountType: 'SPOT', toAccountType: 'CROSSEX_GATE', amount: 498, atMs: bridgeInAt * 1000 },
    ],
    slices: [{
      contract: 'GATE_FUTURE_BTC_USDT', side: 'long', qty: 0, createdAtSec: fromSec + 7200,
      events: [
        { ms: (fromSec + 7200) * 1000, delta: 0.2 },
        { ms: (d1 + 7200) * 1000, delta: -0.2 },
      ],
    }],
    slicesWithMovements: true,
    ledger: [
      { id: 'pre', marketAcc: marketAcc('02'), timeSec: fromSec - 3600, settlementToken: '0' },
      { id: 's1', marketAcc: marketAcc('02'), timeSec: fromSec + 5000, settlementToken: '0.01' },
      { id: 's2', marketAcc: marketAcc('02'), timeSec: d1 + 5000, settlementToken: '0.02' },
      { id: 's3', marketAcc: marketAcc('02'), timeSec: d2 + 5000, settlementToken: '0.005' },
    ],
    hourlyPrices: { ETH: hourly(2000), BTC: hourly(60_000) },
    spotNow: { ETH: 2100, BTC: 61_000 },
    borosBalanceNow: { ETH: 0, BTC: 0 },
    borosRateUpnlUsd: 0,
    truncation: { book: false, trades: false },
    fetchNotes: [],
  };
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe('buildDailyAttribution', () => {
  it('daily four components and economic layer sum to the interval-direct totals', () => {
    const dump = makeDump();
    const report = buildPeriodReport(dump);
    const daily = buildDailyAttribution(dump);

    expect(daily.days.map((d) => d.date)).toEqual(['2026-12-10', '2026-12-11', '2026-12-12']);
    expect(daily.days.every((d) => !d.partial)).toBe(true);

    // Four core components.
    expect(sum(daily.days.map((d) => d.funding.usd))).toBeCloseTo(report.funding.usd, 6);
    expect(sum(daily.days.map((d) => d.boros.usdAtTime))).toBeCloseTo(report.boros.usdAtTime, 6);
    expect(sum(daily.days.map((d) => d.tradingFee.usd))).toBeCloseTo(report.tradingFee.usd, 6);
    expect(sum(daily.days.map((d) => d.interest.usd))).toBeCloseTo(report.interest.usd, 6);
    expect(sum(daily.days.map((d) => d.netUsd))).toBeCloseTo(report.netInclFeesUsd, 6);

    // Per-venue splits also partition.
    const venueSum = (kind: 'funding' | 'tradingFee' | 'interest', venue: string) =>
      sum(daily.days.flatMap((d) => d[kind].byVenue.filter((v) => v.venue === venue).map((v) => v.usd)));
    expect(venueSum('funding', 'HYPERLIQUID')).toBeCloseTo(10, 6);
    expect(venueSum('interest', 'CROSSEX')).toBeCloseTo(report.interest.usd, 6);
    expect(venueSum('tradingFee', 'CROSSEX')).toBeCloseTo(report.tradingFee.usd, 6);

    // Boros per-pool settlement partitions (ETH pools priced at settlement-hour price 2000).
    expect(daily.days[0].boros.pools).toMatchObject([{ base: 'ETH', native: 0.01, usdAtTime: 20, events: 1 }]);
    expect(daily.days[1].boros.pools).toMatchObject([{ base: 'ETH', native: 0.02, usdAtTime: 40, events: 1 }]);
    expect(daily.days[2].boros.pools).toMatchObject([{ base: 'ETH', native: 0.005, usdAtTime: 10, events: 1 }]);

    // Strategy fixed/floating nets partition (BTC floating funding +8 on day 2; ETH fixed Boros).
    expect(sum(daily.days.map((d) => d.strategyTotals.fixed.netUsd))).toBeCloseTo(report.strategyTotals.fixed.netUsd, 6);
    expect(sum(daily.days.map((d) => d.strategyTotals.fixed.borosUsd))).toBeCloseTo(report.strategyTotals.fixed.borosUsd, 6);
    expect(sum(daily.days.map((d) => d.strategyTotals.floating.netUsd))).toBeCloseTo(report.strategyTotals.floating.netUsd, 6);
    expect(daily.days[1].strategyTotals.floating.fundingUsd).toBeCloseTo(8, 6);

    // Economic layer: basis (0.2*59000 - 0.2*60000 = -200), FX +1.5, bridge -2.
    expect(report.execution.totalTradeBasisUsd).toBeCloseTo(-200, 6);
    expect(sum(daily.days.map((d) => d.economic.tradeBasisUsd))).toBeCloseTo(-200, 6);
    expect(sum(daily.days.map((d) => d.economic.fxSpreadUsd))).toBeCloseTo(report.execution.fxSpreadUsd, 6);
    expect(sum(daily.days.map((d) => d.economic.internalBridgeFeesUsd))).toBeCloseTo(report.execution.internalBridgeFeesUsd, 6);
    expect(sum(daily.days.map((d) => d.economic.netUsd))).toBeCloseTo(report.bridge.economicNetUsd!, 6);
    expect(daily.driftNotes).toEqual([]);
  });

  it('cross-midnight bridge pairing drift (≤5 USD) is surfaced, never silently corrected', () => {
    const dump = makeDump({ crossMidnightBridge: true });
    const report = buildPeriodReport(dump);
    const daily = buildDailyAttribution(dump);

    // Interval-direct pairing still sees the pair: fee = 498 - 500 = -2.
    expect(report.execution.internalBridgeFeesUsd).toBeCloseTo(-2, 6);
    // Per-day pairing cannot see across midnight: both legs unpaired that day.
    const dailyBridgeSum = sum(daily.days.map((d) => d.economic.internalBridgeFeesUsd));
    expect(dailyBridgeSum).toBeCloseTo(0, 6);
    expect(Math.abs(report.execution.internalBridgeFeesUsd - dailyBridgeSum)).toBeLessThanOrEqual(5);
    // The drift is presented in a note carrying both numbers, days unchanged.
    expect(daily.driftNotes).toHaveLength(1);
    expect(daily.driftNotes[0]).toContain('-2');
    expect(daily.driftNotes[0]).toContain('0');
  });

  it('marks a day truncated by the interval end as partial', () => {
    const dump = makeDump();
    // Truncate inside Dec 12 (Taipei): drop rows after noon by moving toSec.
    const noonDec12 = dump.fromSec + 2 * DAY + 12 * 3600;
    const truncated: PeriodDump = { ...dump, toSec: noonDec12 };
    const daily = buildDailyAttribution(truncated);
    expect(daily.days.map((d) => d.date)).toEqual(['2026-12-10', '2026-12-11', '2026-12-12']);
    expect(daily.days.map((d) => d.partial)).toEqual([false, false, true]);
  });
});
