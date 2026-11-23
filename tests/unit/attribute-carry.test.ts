import { describe, expect, it, vi } from 'vitest';
import {
  MAX_PAGES,
  PAGE_LIMIT,
  buildWindowReport,
  fetchAccountBook,
  hasCoverageGap,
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
      hours: 24,
      nowSec: NOW,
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
      hours: 24,
      nowSec: NOW,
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
      hours: 24,
      nowSec: NOW,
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
});
