import { describe, expect, it, vi } from 'vitest';
import {
  MAX_PAGES,
  PAGE_LIMIT,
  assertKnownArgs,
  buildWindowReport,
  fetchAccountBook,
  fetchTradeFills,
  flagValue,
  hasCoverageGap,
  parseTaipeiTime,
  recentBorosCoins,
  resolveWindows,
  type AccountRow,
  type LedgerRow,
} from '../../scripts/attribute_carry_core';
import { CARRY_USAGE, PERIOD_FLAGS, PERIOD_USAGE, hasHelpFlag } from '../../scripts/attribute_cli';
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

  it('bounds fill reads to the requested window and exposes their page cap', async () => {
    const fill = (sec: number) => ({
      symbol: 'LIGHTER_FUTURE_DOGE_USDC', fee: '-1', feeCoin: 'USDT', qty: '1', createTime: String(sec * 1000),
    });
    const client = {
      listCrossexHistoryTrades: vi.fn(async () => ({ body: [fill(NOW - 120), fill(NOW), fill(NOW + 1)] })),
    };
    const result = await fetchTradeFills(client, (NOW - 3600) * 1000, NOW * 1000);

    expect(client.listCrossexHistoryTrades).toHaveBeenCalledWith({
      page: 1, limit: PAGE_LIMIT, from: (NOW - 3600) * 1000, to: NOW * 1000,
    });
    expect(result.fills.map((f) => f.sec)).toEqual([NOW - 120, NOW]);
    expect(result.truncated).toBe(false);

    const cappedClient = {
      listCrossexHistoryTrades: vi.fn(async () => ({ body: Array.from({ length: PAGE_LIMIT }, () => fill(NOW - 60)) })),
    };
    const capped = await fetchTradeFills(cappedClient, (NOW - 3600) * 1000, NOW * 1000);
    expect(capped.truncated).toBe(true);
    expect(hasCoverageGap([], false, capped.truncated)).toBe(true);
  });

  it('uses only recent Boros settlements as evidence of a live leg', () => {
    const ledger = [
      settlement({ id: 'closed', timeSec: NOW - 25 * 3600, marketAcc: marketAcc('01') }),
      settlement({ id: 'live', timeSec: NOW - 23 * 3600, marketAcc: marketAcc('02') }),
      settlement({ id: 'future', timeSec: NOW + 1, marketAcc: marketAcc('01') }),
    ];
    expect([...recentBorosCoins(ledger, NOW)]).toEqual(['ETH']);
  });

  it('accepts ledger history that predates a past window', () => {
    const result = buildWindowReport({
      fromSec: NOW - 12 * 3600,
      toSec: NOW - 6 * 3600,
      bookRows: [],
      ledger: ledgerHistory(),
      prices: { ETH: 2000, BTC: 60000 },
    });
    expect(result.boros.partial).toBe(false);
    expect(hasCoverageGap([result], false)).toBe(false);
  });

  it('deduplicates repeated book rows by id and fills by transactionId', async () => {
    const dupRow = row({ id: 'book-1', change: '5' });
    const otherRow = row({ id: 'book-2', change: '3' });
    const bookClient = {
      listCrossexAccountBook: vi.fn(async ({ page }: { page: number }) => ({
        body: page === 1
          ? [...Array.from({ length: PAGE_LIMIT - 1 }, (_, i) => row({ id: `b-${i}`, change: '1' })), dupRow]
          : [dupRow, otherRow],
      })),
    };
    const book = await fetchAccountBook(bookClient, 0, NOW * 1000);
    expect(book.rows).toHaveLength(PAGE_LIMIT + 1);

    const dupFill = { transactionId: 'tx-1', symbol: 'LIGHTER_FUTURE_DOGE_USDC', fee: '-1', feeCoin: 'USDT', qty: '1', createTime: String((NOW - 60) * 1000) };
    const fillClient = {
      listCrossexHistoryTrades: vi.fn(async ({ page }: { page: number }) => ({
        body: page === 1
          ? [...Array.from({ length: PAGE_LIMIT - 1 }, (_, i) => ({ ...dupFill, transactionId: `tx-x-${i}` })), dupFill]
          : [dupFill],
      })),
    };
    const fills = await fetchTradeFills(fillClient, (NOW - 3600) * 1000, NOW * 1000);
    expect(fills.fills).toHaveLength(PAGE_LIMIT);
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

  it('parses --month as a complete Taipei calendar month and enforces boundaries', () => {
    const nov = resolveWindows({ month: '2026-11', nowSec: afterNoon });
    expect(nov).toEqual([{
      fromSec: Date.parse('2026-11-01T00:00:00+08:00') / 1000,
      toSec: Date.parse('2026-12-01T00:00:00+08:00') / 1000,
    }]);
    expect((nov[0].toSec - nov[0].fromSec) / 3600).toBe(720);

    const febLeap = resolveWindows({ month: '2024-02', nowSec: afterNoon });
    expect((febLeap[0].toSec - febLeap[0].fromSec) / 3600).toBe(29 * 24);

    const decRollover = resolveWindows({ month: '2025-12', nowSec: afterNoon });
    expect(decRollover[0].toSec).toBe(Date.parse('2026-01-01T00:00:00+08:00') / 1000);

    expect(() => resolveWindows({ month: '2026-12', nowSec: afterNoon })).toThrow(/尚未结束/);
    expect(() => resolveWindows({ month: '2026-13', nowSec: afterNoon })).toThrow(/无法解析/);
    expect(() => resolveWindows({ month: '2026-11-01', nowSec: afterNoon })).toThrow(/无法解析/);
    expect(() => resolveWindows({ month: '2026-11', hours: '24', nowSec: afterNoon })).toThrow(/不能同时使用/);
    expect(() => resolveWindows({ month: '2026-11', from: '2026-11-01', to: '2026-12-01', nowSec: afterNoon })).toThrow(/不能同时使用/);
  });

  it('refuses a typoed or valueless flag instead of silently using the defaults', () => {
    expect(() => assertKnownArgs(['--hour', '720'])).toThrow(/未知参数/);
    expect(() => assertKnownArgs(['--hours', '24', '--month', '2026-11', '--json'])).not.toThrow();
    expect(flagValue(['--from', '2026-11-01'], '--from')).toBe('2026-11-01');
    expect(flagValue(['--json'], '--from')).toBeUndefined();
    expect(() => flagValue(['--from', '--to', '2026-12-01'], '--from')).toThrow(/缺少取值/);
    expect(() => flagValue(['--hours'], '--hours')).toThrow(/缺少取值/);
  });

  it('recognizes --help/-h and exposes Taipei window docs in usage strings', () => {
    expect(hasHelpFlag(['--help'])).toBe(true);
    expect(hasHelpFlag(['--json', '-h'])).toBe(true);
    expect(hasHelpFlag(['--from', '2026-11-30', '--to', '2026-12-07'])).toBe(false);
    expect(() => assertKnownArgs(['--help'])).not.toThrow();
    expect(() => assertKnownArgs(['--help'], PERIOD_FLAGS)).not.toThrow();
    for (const usage of [PERIOD_USAGE, CARRY_USAGE]) {
      expect(usage).toContain('台北');
      expect(usage).toContain('(from, to]');
      expect(usage).toContain('--from');
      expect(usage).toContain('--to');
      expect(usage).toContain('--month');
      expect(usage).toContain('--help');
    }
    expect(PERIOD_USAGE).toContain('(--month YYYY-MM | --from <起> --to <止> | --from-dump <文件>)');
    expect(PERIOD_USAGE).toContain('已结束的台北自然月');
    expect(PERIOD_USAGE).toContain('附加指定权益年化');
    expect(PERIOD_USAGE).not.toContain('覆盖年化分母');
  });
});
