import { describe, expect, it, vi } from 'vitest';
import type { Clients } from '../../src/core/clients';
import {
  collectPeriodDump,
  createLoopbackSliceTimelineProvider,
  mapSlicesWithMovements,
  type SliceTimeline,
} from '../../scripts/attribute_period_collect';

const ROOT = `0x${'a'.repeat(40)}`;
const fromSec = Date.parse('2026-11-01T00:00:00+08:00') / 1000;
const toSec = fromSec + 2 * 86_400;
const nowSec = toSec + 3_600;
const midMs = (fromSec + 86_400) * 1000;

function fakeClients(overrides: {
  book?: unknown[];
  transfersThrow?: Error;
  tickers?: Record<string, string>;
} = {}): Clients {
  const book = overrides.book ?? [{
    id: 'b1', statementType: 'FUNDING_FEE', exchangeType: 'CROSSEX', coin: 'USDT',
    change: '10', balance: '1010', createTime: String(midMs),
  }];
  const tickers = overrides.tickers ?? { ETH_USDT: '2000', BTC_USDT: '70000' };
  return {
    crossEx: {
      listCrossexAccountBook: vi.fn(async () => ({ body: book })),
      listCrossexHistoryTrades: vi.fn(async () => ({ body: [] })),
      listCrossexPositions: vi.fn(async () => ({ body: [] })),
      listCrossexHistoryPositions: vi.fn(async () => ({ body: [] })),
      listCrossexTransfers: vi.fn(async () => {
        if (overrides.transfersThrow) throw overrides.transfersThrow;
        return { body: [] };
      }),
    },
    spot: {
      listCandlesticks: vi.fn(async (_pair: string, opts: { from: number; to: number }) => ({
        body: [[opts.from * 1000, '1', '2100']],
      })),
      listTickers: vi.fn(async (opts: { currencyPair: string }) => ({
        body: [{ last: tickers[opts.currencyPair] }],
      })),
    },
  } as unknown as Clients;
}

const timeline: SliceTimeline = {
  slices: [{
    contract: 'OKX_FUTURE_ETH_USDT', side: 'long', qty: 1.5,
    createdAtSec: fromSec, events: [{ ms: midMs, delta: 1.5 }],
  }],
  withMovements: true,
};

describe('collectPeriodDump', () => {
  it('assembles a dump from injected clients, ledger, slice timeline and Boros snapshot', async () => {
    const ledger = [{ id: 'l1', marketAcc: `0x${'a'.repeat(40)}000002000001`, timeSec: fromSec, settlementToken: '0' }];
    const dump = await collectPeriodDump(fromSec, toSec, nowSec, {
      clients: fakeClients(),
      borosRoot: ROOT,
      ledger,
      sliceTimeline: async () => timeline,
      fetchBorosNowSnapshot: async () => ({ borosBalanceNow: { ETH: 0.25, BTC: 0 }, borosRateUpnlUsd: 12 }),
    });
    expect(dump.version).toBe(1);
    expect(dump.observedAt).toBe(nowSec);
    expect(dump.fromSec).toBe(fromSec);
    expect(dump.toSec).toBe(toSec);
    expect(dump.bookRows).toHaveLength(1); // deduped across the 5-day chunks
    expect(dump.bookRows[0]!.id).toBe('b1');
    expect(dump.slices).toEqual(timeline.slices);
    expect(dump.slicesWithMovements).toBe(true);
    expect(dump.ledger).toEqual(ledger);
    expect(dump.spotNow).toEqual({ ETH: 2000, BTC: 70000 });
    expect(dump.hourlyPrices.ETH.length).toBeGreaterThan(0);
    expect(dump.borosBalanceNow).toEqual({ ETH: 0.25, BTC: 0 });
    expect(dump.borosRateUpnlUsd).toBe(12);
    expect(dump.truncation).toEqual({ book: false, trades: false });
    expect(dump.fetchNotes).toEqual([]);
  });

  it('degrades a failing slice timeline to its gap note and empty slices', async () => {
    const dump = await collectPeriodDump(fromSec, toSec, nowSec, {
      clients: fakeClients(),
      borosRoot: ROOT,
      ledger: [],
      sliceTimeline: async () => { throw new Error('boom'); },
      fetchBorosNowSnapshot: async () => ({ borosBalanceNow: { ETH: 0, BTC: 0 }, borosRateUpnlUsd: 0 }),
    });
    expect(dump.slices).toEqual([]);
    expect(dump.slicesWithMovements).toBe(false);
    expect(dump.fetchNotes).toContain('切片读取失败（boom）— 无法拆分固定/浮动策略');
  });

  it('degrades failing transfers and Boros snapshot to their gap notes', async () => {
    const dump = await collectPeriodDump(fromSec, toSec, nowSec, {
      clients: fakeClients({ transfersThrow: new Error('no transfers') }),
      borosRoot: ROOT,
      ledger: [],
      sliceTimeline: async () => ({ slices: [], withMovements: false }),
      fetchBorosNowSnapshot: async () => { throw new Error('no boros'); },
    });
    expect(dump.transfers).toEqual([]);
    expect(dump.fetchNotes).toContain('划转明细不可用（no transfers）— 内部调仓配对降级');
    expect(dump.borosBalanceNow).toBeNull();
    expect(dump.borosRateUpnlUsd).toBeNull();
    expect(dump.fetchNotes).toContain('Boros 实时抵押品余额读不到（no boros）— 跳过 Boros 币价 MTM 与均权');
  });

  it('rejects an invalid Boros root before collecting', async () => {
    await expect(collectPeriodDump(fromSec, toSec, nowSec, {
      clients: fakeClients(),
      borosRoot: 'not-an-address',
      ledger: [],
      sliceTimeline: async () => timeline,
    })).rejects.toThrow('config root is not a 20-byte address');
  });
});

describe('mapSlicesWithMovements', () => {
  it('keeps only base-unit funding-two-leg legs and books their movements', () => {
    const createdMs = fromSec * 1000;
    const mapped = mapSlicesWithMovements([
      {
        kind: 'funding-two-leg', createdAt: createdMs,
        legs: [
          { leg: 'a', contract: 'OKX_FUTURE_ETH_USDT', side: 'long', unit: 'base', qty: '1.5' },
          { leg: 'b', contract: 'OKX_FUTURE_ETH_USDT', side: 'long', unit: 'quote', qty: '3000' },
          { leg: 'c', contract: 'OKX_FUTURE_ETH_USDT', side: 'flat', unit: 'base', qty: '1' },
          { leg: 'd', contract: 'OKX_FUTURE_ETH_USDT', side: 'long', unit: 'base', qty: '-1' },
          { leg: 'e', contract: 'OKX_FUTURE_ETH_USDT', side: 'long', unit: 'base', qty: '0' },
        ],
        movements: [
          { leg: 'a', delta: '1.5', observedAt: midMs },
          { leg: 'x', delta: 'bad', observedAt: midMs },
          { leg: 'a', delta: '0.5', observedAt: 0 },
        ],
      },
      { kind: 'other', createdAt: createdMs, legs: [{ contract: 'X', side: 'long', unit: 'base', qty: '1' }] },
    ]);
    expect(mapped.withMovements).toBe(true);
    expect(mapped.slices).toEqual([{
      contract: 'OKX_FUTURE_ETH_USDT', side: 'long', qty: 1.5, createdAtSec: fromSec,
      events: [{ ms: midMs, delta: 1.5 }],
    }]);
  });

  it('reports no movements when no slice carries a movements array', () => {
    const mapped = mapSlicesWithMovements([{
      kind: 'funding-two-leg', createdAt: fromSec * 1000,
      legs: [{ contract: 'OKX_FUTURE_ETH_USDT', side: 'long', unit: 'base', qty: '2' }],
    }]);
    expect(mapped.withMovements).toBe(false);
    expect(mapped.slices).toEqual([{
      contract: 'OKX_FUTURE_ETH_USDT', side: 'long', qty: 2, createdAtSec: fromSec,
    }]);
  });
});

describe('createLoopbackSliceTimelineProvider', () => {
  it('fetches /api/slices?movements=1 with the arb token and maps the response', async () => {
    const seen: { url?: string; token?: unknown } = {};
    const fetchFn = (async (url: string, init?: { headers?: Record<string, string> }) => {
      seen.url = url;
      seen.token = init?.headers?.['x-arb-token'];
      return {
        ok: true,
        json: async () => ({ data: { slices: [{
          kind: 'funding-two-leg', createdAt: fromSec * 1000,
          legs: [{ contract: 'OKX_FUTURE_ETH_USDT', side: 'short', unit: 'base', qty: '3' }],
          movements: [],
        }] } }),
      };
    }) as unknown as typeof fetch;
    const provider = createLoopbackSliceTimelineProvider({
      port: '6688', readToken: () => 'tok', fetchFn,
    });
    const result = await provider();
    expect(seen.url).toBe('http://127.0.0.1:6688/api/slices?movements=1');
    expect(seen.token).toBe('tok');
    expect(result.withMovements).toBe(true);
    expect(result.slices).toEqual([{
      contract: 'OKX_FUTURE_ETH_USDT', side: 'short', qty: 3, createdAtSec: fromSec,
    }]);
  });

  it('throws on a non-ok loopback response', async () => {
    const fetchFn = (async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;
    const provider = createLoopbackSliceTimelineProvider({
      port: '6688', readToken: () => 'tok', fetchFn,
    });
    await expect(provider()).rejects.toThrow('GET /api/slices → 500');
  });
});
