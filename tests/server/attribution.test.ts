/**
 * Read-only daily attribution API (ticket 02): an injected fake collector
 * feeds a fixture dump through app.inject() — real HTTP stays blocked by
 * the server-project setup; the server must validate before collecting,
 * slice by Taipei day, and answer from its short-TTL cache.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildPeriodReport, type PeriodDump } from '../../scripts/attribute_period_core';
import { createAttributionCollector, type AttributionCollector } from '../../src/server/routes/attribution';
import type { Clients } from '../../src/core/clients';
import { Store } from '../../src/engine/db';
import { gateVenue } from '../../src/engine/venueGate';
import { HOST, makeTestApp } from './helpers/gate-nock';

const DAY = 86_400;
/** 2026-12-16 04:00 UTC = 12:00 Taipei. */
const NOW_SEC = Date.parse('2026-12-16T12:00:00+08:00') / 1000;

function fixtureDump(fromSec: number, toSec: number, opts: { gap?: string } = {}): PeriodDump {
  const hourly = (px: number): Array<[number, number]> => {
    const rows: Array<[number, number]> = [];
    for (let t = fromSec - 7200; t <= toSec + 7200; t += 3600) rows.push([t, px]);
    return rows;
  };
  const at = (dropDays: number, hour: number) => String((fromSec + dropDays * DAY + hour * 3600) * 1000);
  return {
    version: 1,
    observedAt: NOW_SEC,
    fromSec,
    toSec,
    bookRows: [
      // Day 1: funding +30 (HL), fee -6, interest -2.
      { id: 'f1', statementType: 'FUNDING_FEE', exchangeType: 'HYPERLIQUID', coin: 'USDC', change: '30', createTime: at(0, 1) },
      { id: 't1', statementType: 'TRADING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '-6', createTime: at(0, 2) },
      { id: 'i1', statementType: 'INTEREST_ISOLATED', exchangeType: 'CROSSEX', coin: 'USDT', change: '-2', createTime: at(0, 3) },
      // Day 2: funding +10 (CROSSEX), fee -4, interest -1.
      { id: 'f2', statementType: 'FUNDING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '10', createTime: at(1, 1) },
      { id: 't2', statementType: 'TRADING_FEE', exchangeType: 'CROSSEX', coin: 'USDT', change: '-4', createTime: at(1, 2) },
      { id: 'i2', statementType: 'INTEREST_ISOLATED', exchangeType: 'CROSSEX', coin: 'USDT', change: '-1', createTime: at(1, 3) },
    ],
    trades: [
      { transactionId: 'b1', symbol: 'GATE_FUTURE_BTC_USDT', side: 'BUY', qty: 0.1, price: 60_000, feeUsd: 6, rpnlUsd: 0, atMs: Number(at(0, 2)) },
      { transactionId: 's1', symbol: 'GATE_FUTURE_BTC_USDT', side: 'SELL', qty: 0.1, price: 59_000, feeUsd: 4, rpnlUsd: -100, atMs: Number(at(1, 2)) },
    ],
    positions: [],
    historyPositions: [],
    transfers: [],
    slices: [],
    slicesWithMovements: true,
    ledger: [
      { id: 'pre', marketAcc: `0x${'a'.repeat(40)}000002000001`, timeSec: fromSec - 3600, settlementToken: '0' },
      { id: 's1', marketAcc: `0x${'a'.repeat(40)}000002000001`, timeSec: fromSec + 5000, settlementToken: '0.01' },
    ],
    hourlyPrices: { ETH: hourly(2000), BTC: hourly(60_000) },
    spotNow: { ETH: 2100, BTC: 61_000 },
    borosBalanceNow: { ETH: 0, BTC: 0 },
    borosRateUpnlUsd: 0,
    truncation: { book: false, trades: false },
    fetchNotes: opts.gap ? [opts.gap] : [],
  };
}

describe('GET /api/attribution/daily', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app?.close();
  });

  const makeApp = (collect: AttributionCollector) => {
    app = makeTestApp({ attribution: { collect, now: () => NOW_SEC * 1000 } });
    return app;
  };
  const get = (url: string) => app.inject({ method: 'GET', url, headers: HOST });

  it('converts Taipei dates to a left-open/right-closed interval and slices by day', async () => {
    const collect = vi.fn(async (fromSec: number, toSec: number, nowSec: number) => fixtureDump(fromSec, toSec));
    makeApp(collect);

    const res = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);

    // Dec 14 00:00 +08 → Dec 16 00:00 +08 (to is inclusive, whole days).
    expect(collect).toHaveBeenCalledTimes(1);
    expect(collect.mock.calls[0][0]).toBe(Date.parse('2026-12-14T00:00:00+08:00') / 1000);
    expect(collect.mock.calls[0][1]).toBe(Date.parse('2026-12-16T00:00:00+08:00') / 1000);
    expect(collect.mock.calls[0][2]).toBe(NOW_SEC);

    const data = body.data;
    expect(data.from).toBe('2026-12-14');
    expect(data.to).toBe('2026-12-15');
    expect(data.fromSec).toBe(Date.parse('2026-12-14T00:00:00+08:00') / 1000);
    expect(data.toSec).toBe(Date.parse('2026-12-16T00:00:00+08:00') / 1000);
    expect(data.observedAt).toBe(NOW_SEC);
    expect(data.complete).toBe(true);
    expect(data.partial).toBe(false);
    expect(data.gaps).toEqual([]);
    expect(data.days.map((d: { date: string }) => d.date)).toEqual(['2026-12-14', '2026-12-15']);
    expect(data.days[0].partial).toBe(false);
    expect(data.days[0].funding).toEqual({ usd: 30, byVenue: [{ venue: 'HYPERLIQUID', usd: 30 }] });
    expect(data.days[0].boros.usdAtTime).toBeCloseTo(20, 6);
    expect(data.days[0].netUsd).toBeCloseTo(30 + 20 - 6 - 2, 6);
    expect(data.totals.core.netUsd).toBeCloseTo(30 + 20 - 6 - 2 + 10 - 4 - 1, 6);

    // No raw ledger/trade rows or collection snapshot in the response.
    const raw = JSON.stringify(body);
    expect(raw).not.toContain('bookRows');
    expect(raw).not.toContain('statementType');
    expect(raw).not.toContain('transactionId');
    expect(raw).not.toContain('hourlyPrices');
    // Spec contract (全口径/现价诊断不进接口): no spot-price diagnostics,
    // no per-pool native/token diagnostics, no per-coin byStrategy matrix,
    // no per-day epoch bounds — pools carry only the contracted fields.
    expect(raw).not.toContain('usdAtEnd');
    expect(raw).not.toContain('usdAtNow');
    expect(raw).not.toContain('tokenId');
    expect(raw).not.toContain('byStrategy');
    for (const day of data.days) {
      expect(day).not.toHaveProperty('byStrategy');
      expect(day).not.toHaveProperty('fromSec');
      expect(day).not.toHaveProperty('toSec');
      for (const pool of day.boros.pools) {
        expect(Object.keys(pool).sort()).toEqual(['events', 'pool', 'unknownPrice', 'usdAtTime']);
      }
    }
  });

  it('numeric agreement: daily sums equal the interval-direct report totals', async () => {
    const dump = fixtureDump(
      Date.parse('2026-12-14T00:00:00+08:00') / 1000,
      Date.parse('2026-12-16T00:00:00+08:00') / 1000,
    );
    const collect = vi.fn(async () => dump);
    makeApp(collect);

    const res = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15');
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    const direct = buildPeriodReport(dump);
    const sum = (f: (d: (typeof data.days)[number]) => number) => data.days.reduce((a: number, d: never) => a + f(d), 0);

    expect(sum((d) => d.funding.usd)).toBeCloseTo(direct.funding.usd, 6);
    expect(sum((d) => d.boros.usdAtTime)).toBeCloseTo(direct.boros.usdAtTime, 6);
    expect(sum((d) => d.tradingFee.usd)).toBeCloseTo(direct.tradingFee.usd, 6);
    expect(sum((d) => d.interest.usd)).toBeCloseTo(direct.interest.usd, 6);
    expect(sum((d) => d.netUsd)).toBeCloseTo(direct.netInclFeesUsd, 6);
    expect(sum((d) => d.economic.tradeBasisUsd)).toBeCloseTo(direct.execution.totalTradeBasisUsd!, 6);
    expect(sum((d) => d.economic.netUsd)).toBeCloseTo(direct.bridge.economicNetUsd!, 6);
    expect(data.totals.core).toMatchObject({
      fundingUsd: direct.funding.usd,
      borosUsd: direct.boros.usdAtTime,
      tradingFeeUsd: direct.tradingFee.usd,
      interestUsd: direct.interest.usd,
      netUsd: direct.netInclFeesUsd,
    });
    expect(data.totals.economic).toMatchObject({
      tradeBasisUsd: direct.execution.totalTradeBasisUsd,
      fxSpreadUsd: direct.execution.fxSpreadUsd,
      internalBridgeFeesUsd: direct.execution.internalBridgeFeesUsd,
      netUsd: direct.bridge.economicNetUsd,
    });
  });

  it('truncates the interval at observation time when `to` is today, marking the day partial', async () => {
    const collect = vi.fn(async (fromSec: number, toSec: number) => fixtureDump(fromSec, toSec));
    makeApp(collect);

    const res = await get('/api/attribution/daily?from=2026-12-15&to=2026-12-16');
    expect(res.statusCode).toBe(200);
    // toSec clamped to now (Taipei noon Dec 16), not Dec 17 midnight.
    expect(collect.mock.calls[0][1]).toBe(NOW_SEC);
    const data = res.json().data;
    expect(data.toSec).toBe(NOW_SEC);
    expect(data.days.map((d: { date: string }) => d.date)).toEqual(['2026-12-15', '2026-12-16']);
    expect(data.days[1].partial).toBe(true);
    expect(data.days[0].partial).toBe(false);
  });

  it.each([
    ['bad format', '/api/attribution/daily?from=2026-13-01&to=2026-12-15', /from/],
    ['rollover date', '/api/attribution/daily?from=2026-02-31&to=2026-03-02', /from/],
    ['missing to', '/api/attribution/daily?from=2026-12-14', /to/],
    ['missing from', '/api/attribution/daily?to=2026-12-15', /from/],
    ['inverted range', '/api/attribution/daily?from=2026-12-15&to=2026-12-14', /早于|before|from/],
    ['future from', '/api/attribution/daily?from=2026-12-17&to=2026-12-18', /未来|future/],
    ['future to', '/api/attribution/daily?from=2026-12-16&to=2026-12-17', /未来|future/],
  ])('rejects %s without collecting', async (_label, url, pattern) => {
    const collect = vi.fn(async (fromSec: number, toSec: number) => fixtureDump(fromSec, toSec));
    makeApp(collect);
    const res = await get(url);
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.error.category).toBe('validation');
    expect(body.error.message).toMatch(pattern);
    expect(collect).not.toHaveBeenCalled();
  });

  it('rejects a 32-day inclusive range but accepts exactly 31 days', async () => {
    const collect = vi.fn(async (fromSec: number, toSec: number) => fixtureDump(fromSec, toSec));
    makeApp(collect);

    const tooLong = await get('/api/attribution/daily?from=2026-11-15&to=2026-12-16');
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json().error.message).toMatch(/31/);
    expect(collect).not.toHaveBeenCalled();

    // Nov 16 .. Dec 16 inclusive = 31 Taipei days.
    const ok = await get('/api/attribution/daily?from=2026-11-16&to=2026-12-16');
    expect(ok.statusCode).toBe(200);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(ok.json().data.days).toHaveLength(31);
  });

  it('passes coverage gaps through verbatim and marks the response incomplete', async () => {
    const gap = 'CrossEx 账户流水触及分页上限，区间统计可能不完整';
    const collect = vi.fn(async (fromSec: number, toSec: number) => fixtureDump(fromSec, toSec, { gap }));
    makeApp(collect);

    const res = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15');
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.gaps).toContain(gap);
    expect(data.complete).toBe(false);
    expect(data.partial).toBe(true);
  });

  it('caches per interval for a short TTL; fresh=1 forces recollection', async () => {
    const collect = vi.fn(async (fromSec: number, toSec: number) => fixtureDump(fromSec, toSec));
    makeApp(collect);

    await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15');
    await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15');
    expect(collect).toHaveBeenCalledTimes(1);

    await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15&fresh=1');
    expect(collect).toHaveBeenCalledTimes(2);

    // A different interval is a different cache entry.
    await get('/api/attribution/daily?from=2026-12-13&to=2026-12-15');
    expect(collect).toHaveBeenCalledTimes(3);
  });

  it('answers 503 and collects nothing when attribution is not wired', async () => {
    app = makeTestApp();
    const res = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15');
    expect(res.statusCode).toBe(503);
    expect(res.json().error.category).toBe('not-configured');
  });

  it('production collector reads the slice timeline from the engine store, never loopback HTTP', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'attribution-'));
    const root = `0x${'a'.repeat(40)}`;
    fs.mkdirSync(path.join(dataDir, 'risk-monitor'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'risk-monitor', 'config.json'), JSON.stringify({ root }));
    const fromSec = Date.parse('2026-12-14T00:00:00+08:00') / 1000;
    const moveMs = (fromSec + 1800) * 1000;
    fs.writeFileSync(path.join(dataDir, `boros-ledger-${root}.json`), JSON.stringify({
      coversFromSec: fromSec - 7200,
      rows: [{
        id: 'pre', marketAcc: `0x${'a'.repeat(40)}000002000001`, tokenId: 2, marketId: 1,
        timeSec: fromSec - 3600, positionAbs: 0, settlementToken: '0', feeToken: 0,
      }],
    }));
    const clients = {
      crossEx: {
        listCrossexAccountBook: vi.fn(async () => ({
          body: [{
            id: 'f1', statementType: 'FUNDING_FEE', exchangeType: 'CROSSEX', coin: 'USDT',
            change: '12', createTime: String((fromSec + 3600) * 1000), businessId: 'p1_1',
          }],
        })),
        listCrossexHistoryTrades: vi.fn(async () => ({ body: [] })),
        listCrossexPositions: vi.fn(async () => ({ body: [] })),
        listCrossexHistoryPositions: vi.fn(async () => ({
          body: [{ positionId: 'p1', symbol: 'OKX_FUTURE_ETH_USDT', positionSide: 'LONG' }],
        })),
        listCrossexTransfers: vi.fn(async () => ({ body: [] })),
      },
      spot: {
        listCandlesticks: vi.fn(async (_pair: string, opts: { from: number }) => ({ body: [[opts.from * 1000, '1', '2000']] })),
        listTickers: vi.fn(async () => ({ body: [{ last: '2000' }] })),
      },
    } as unknown as Clients;
    const store = new Store(':memory:');
    const engine = {
      store: Object.assign(store, {
        slices: {
          list: () => [{
            id: 's1', kind: 'funding-two-leg', source: null, createdAt: moveMs,
            legs: [{ leg: 'A', account: 'x', contract: 'OKX_FUTURE_ETH_USDT', side: 'long', unit: 'base', qty: '1.5' }],
          }],
          movements: (id: string) => (id === 's1'
            ? [{ id: 1, sliceId: 's1', leg: 'A', contract: 'OKX_FUTURE_ETH_USDT', delta: '1.5', kind: 'deal', dealId: null, dealLeg: null, observedAt: moveMs, evidence: null }]
            : []),
        },
      }),
      venue: gateVenue(() => clients),
      clock: { now: () => NOW_SEC * 1000 },
    };
    const collect = createAttributionCollector({ getClients: () => clients, dataDir, engine: engine as never });
    makeApp(vi.fn(collect));
    const res = await get('/api/attribution/daily?from=2026-12-14&to=2026-12-15');
    expect(res.statusCode).toBe(200);
    // Funding landed entirely in floating: the internal slice timeline reached the split.
    expect(res.json().data.days[0].strategyTotals.floating.fundingUsd).toBeCloseTo(12, 6);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('coalesces concurrent same-interval requests into one collection', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const collect = vi.fn(async (fromSec: number, toSec: number) => {
      await gate;
      return fixtureDump(fromSec, toSec);
    });
    makeApp(collect);

    const pending = Promise.all([
      get('/api/attribution/daily?from=2026-12-14&to=2026-12-15'),
      get('/api/attribution/daily?from=2026-12-14&to=2026-12-15'),
      get('/api/attribution/daily?from=2026-12-14&to=2026-12-15'),
    ]);
    // Let all three requests reach the cache before releasing the collector.
    await new Promise((r) => setTimeout(r, 50));
    release();
    const results = await pending;
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(collect).toHaveBeenCalledTimes(1);
  });
});
