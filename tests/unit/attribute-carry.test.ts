import { describe, expect, it, vi } from 'vitest';
import {
  MAX_PAGES,
  PAGE_LIMIT,
  assertKnownArgs,
  buildWindowReport,
  fetchAccountBook,
  flagValue,
  hasCoverageGap,
  parseTaipeiTime,
  resolveWindows,
  type AccountRow,
  type LedgerRow,
} from '../../scripts/attribute_carry_core';
const NOW = 1_800_000_000;
const ROOT = 'a'.repeat(40);
const marketAcc = (tokenId: string) => `0x${ROOT}0002${tokenId}000001`;

function row(patch: Partial<AccountRow>): AccountRow {
  return {
    statementType: 'FUNDING_FEE',
    exchangeType: 'LIGHTER',
    coin: 'USDT',
    change: '0',
    createTime: String((NOW - 60) * 1000),
    ...patch,
  };
}

function settlement(patch: Partial<LedgerRow>): LedgerRow {
  return {
    id: 'settlement-1',
    marketAcc: marketAcc('02'),
    timeSec: NOW - 60,
    settlementToken: '0',
    ...patch,
  };
}

const ledgerHistory = () => [settlement({ id: 'old', timeSec: NOW - 24 * 3600 })];

describe('carry attribution', () => {
  it('nets signed funding, settlement, fees and interest without double-charging Boros', () => {
    const result = buildWindowReport({
      fromSec: NOW - 24 * 3600,
      toSec: NOW,
      bookRows: [
        row({ change: '10' }),
        row({ exchangeType: 'HYPERLIQUID', change: '-2' }),
        row({ statementType: 'TRADING_FEE', change: '-1' }),
        row({ statementType: 'INTEREST_ISOLATED', change: '-0.5' }),
        row({ statementType: 'TRANSFER_IN', change: '999' }),
      ],
      ledger: [...ledgerHistory(), settlement({ settlementToken: '0.001' })],
      prices: { ETH: 2000, BTC: 60000 },
      equityUsd: 100,
    });

    expect(result.funding.usd).toBe(8);
    expect(result.boros.usd).toBe(2);
    expect(result.netExclFeesUsd).toBe(10);
    expect(result.netInclFeesUsd).toBe(8.5);
    expect(result.excludedTransfers).toBe(1);
    expect(result.boros.partial).toBe(false);
    expect(result.annualizedOnEquity).toBe(31.025);
  });

  it('marks unsupported coins, unknown prices and incomplete ledger history as coverage gaps', () => {
    const result = buildWindowReport({
      fromSec: NOW - 24 * 3600,
      toSec: NOW,
      bookRows: [row({ coin: 'DOGE', change: '5' })],
      ledger: [settlement({ marketAcc: marketAcc('03'), settlementToken: '2' })],
      prices: { ETH: 2000, BTC: 60000 },
    });

    expect(result.unsupportedCoins).toEqual(['DOGE']);
    expect(result.boros.pools[0].unknownPrice).toBe(true);
    expect(result.boros.partial).toBe(true);
    expect(result.annualizedOnEquity).toBeNull();
    expect(hasCoverageGap([result], false)).toBe(true);
  });

  it('omits annualization for a non-positive equity denominator', () => {
    const result = buildWindowReport({
      fromSec: NOW - 24 * 3600,
      toSec: NOW,
      bookRows: [],
      ledger: ledgerHistory(),
      prices: { ETH: 2000, BTC: 60000 },
      equityUsd: 0,
    });
    expect(result.annualizedOnEquity).toBeNull();
  });

  it('fails closed on the page cap and exposes truncation to the exit-status calculation', async () => {
    const fullPage = () => Array.from({ length: PAGE_LIMIT }, () => row({}));
    const client = { listCrossexAccountBook: vi.fn(async () => ({ body: fullPage() })) };
    const result = await fetchAccountBook(client, 0, NOW * 1000);

    expect(client.listCrossexAccountBook).toHaveBeenCalledTimes(MAX_PAGES);
    expect(result.truncated).toBe(true);
    expect(hasCoverageGap([], result.truncated)).toBe(true);
  });

  it('closes the window on its own right edge, not on the clock', () => {
    const fromSec = NOW - 12 * 3600;
    const toSec = NOW - 6 * 3600;
    const at = (sec: number) => String(sec * 1000);
    const result = buildWindowReport({
      fromSec,
      toSec,
      bookRows: [
        row({ change: '1', createTime: at(fromSec) }), // open left: excluded
        row({ change: '2', createTime: at(fromSec + 60) }),
        row({ change: '4', createTime: at(toSec) }), // closed right: included
        row({ change: '8', createTime: at(toSec + 1) }), // after the window
      ],
      ledger: [
        settlement({ id: 'in', timeSec: toSec - 60, settlementToken: '0.001' }),
        settlement({ id: 'after', timeSec: toSec + 60, settlementToken: '0.001' }),
      ],
      prices: { ETH: 2000, BTC: 60000 },
      equityUsd: 100,
    });

    expect(result.funding.usd).toBe(6);
    expect(result.boros.usd).toBe(2);
    expect(result.hours).toBe(6);
    // Daily and annual rates follow the window's own length (6h), not 24h.
    expect(result.perDayUsd).toBe(32);
    expect(result.annualizedOnEquity).toBe(116.8);
  });
});

describe('window arguments', () => {
  const afterNoon = Date.parse('2026-12-02T02:00:00+08:00') / 1000;

  it('keeps the default lookbacks when no range is given', () => {
    expect(resolveWindows({ nowSec: NOW })).toEqual([
      { fromSec: NOW - 24 * 3600, toSec: NOW },
      { fromSec: NOW - 7 * 24 * 3600, toSec: NOW },
    ]);
  });

  it('reads --from/--to as Taipei wall clock, so a month is a month', () => {
    const windows = resolveWindows({ from: '2026-11-01', to: '2026-12-01', nowSec: afterNoon });
    expect(windows).toEqual([{
      fromSec: Date.parse('2026-11-01T00:00:00+08:00') / 1000,
      toSec: Date.parse('2026-12-01T00:00:00+08:00') / 1000,
    }]);
    expect((windows[0].toSec - windows[0].fromSec) / 3600).toBe(720);
  });

  it('refuses to guess when a lookback and an explicit range arrive together', () => {
    expect(() => resolveWindows({ hours: '24', from: '2026-11-01', to: '2026-12-01', nowSec: afterNoon }))
      .toThrow(/不能同时使用/);
    expect(() => resolveWindows({ from: '2026-11-01', nowSec: afterNoon })).toThrow(/必须同时给出/);
  });

  it('rejects an inverted, future or malformed range instead of clamping it', () => {
    expect(() => resolveWindows({ from: '2026-12-01', to: '2026-11-01', nowSec: afterNoon }))
      .toThrow(/必须早于/);
    expect(() => resolveWindows({ from: '2026-11-01', to: '2026-12-03', nowSec: afterNoon }))
      .toThrow(/不能晚于现在/);
    expect(() => resolveWindows({ from: '2026-02-31', to: '2026-12-01', nowSec: afterNoon }))
      .toThrow(/无法解析/);
    expect(() => resolveWindows({ from: '1761955200', to: '2026-12-01', nowSec: afterNoon }))
      .toThrow(/无法解析/);
  });

  it('parses date, date-time and date-time-seconds, and nothing else', () => {
    const midnight = Date.parse('2026-11-01T00:00:00+08:00') / 1000;
    expect(parseTaipeiTime('2026-11-01')).toBe(midnight);
    expect(parseTaipeiTime('2026-11-01 13:05')).toBe(midnight + 13 * 3600 + 300);
    expect(parseTaipeiTime('2026-11-01T13:05:30')).toBe(midnight + 13 * 3600 + 330);
    expect(parseTaipeiTime('2026-13-01')).toBeNull();
    expect(parseTaipeiTime('')).toBeNull();
  });

  it('refuses a typoed or valueless flag instead of silently using the defaults', () => {
    expect(() => assertKnownArgs(['--hour', '720'])).toThrow(/未知参数/);
    expect(() => assertKnownArgs(['--hours', '24', '--json'])).not.toThrow();
    expect(flagValue(['--from', '2026-11-01'], '--from')).toBe('2026-11-01');
    expect(flagValue(['--json'], '--from')).toBeUndefined();
    expect(() => flagValue(['--from', '--to', '2026-12-01'], '--from')).toThrow(/缺少取值/);
    expect(() => flagValue(['--hours'], '--hours')).toThrow(/缺少取值/);
  });
});
