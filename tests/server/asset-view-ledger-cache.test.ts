import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TtlCache } from '../../src/server/cache';
import { marketAcc, raw } from '../helpers/boros-fixtures';
import { borosStub } from '../helpers/boros-stub';
import { gate, HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';

const ADDR = '0xB2684Cd15b0CF17050531C51d581A9dDc365f1ef';
const BASE_NOW_SEC = 1800003550; // 50s before UTC hour boundary (1800003600)

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function borosBodies(nowSec: number): Record<string, unknown> {
  const acc = marketAcc(ADDR, 2);
  return {
    '/apis/v1/markets': {
      results: [{
        marketId: 155, tokenId: 2,
        imData: { name: 'Hyperliquid ETH', maturity: nowSec + 30 * 86400 },
        extConfig: { settleFeeRate: '1000000000000000', paymentPeriod: 3600 },
        config: { status: 2 }, platform: { platformId: 'Hyperliquid' },
        metadata: { underlyingSymbol: 'ETH' },
        data: { markApr: 0.05, floatingApr: 0.05, assetMarkPrice: 3000 },
      }],
      total: 1, skip: 0,
    },
    '/apis/v1/accounts/market-acc-infos-by-root': {
      results: [{
        marketAcc: acc, netBalance: raw(10), initialMargin: raw(1), availableInitialMargin: raw(9),
        positions: [{ marketId: 155, signedSize: raw(-2), initialMargin: raw(1), maintMargin: raw(0.5), liquidationApr: raw(0.12), orders: [] }],
      }],
    },
    '/apis/v1/accounts/active-positions': {
      results: [{ marketAcc: acc, marketId: 155, side: 1, fixedApr: 0.05, signedSize: raw(-2), unrealisedPnl: raw(0), settlementPnl: raw(0) }],
    },
    '/apis/v1/accounts/settlement-events': { results: [], resumeToken: null },
    '/apis/v1/accounts/position-update-events': { results: [], resumeToken: null },
  };
}

function setupApp(nowSec = BASE_NOW_SEC) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(nowSec * 1000);
  const cache = new TtlCache();
  app = makeTestApp({ cache, borosFetch: borosStub(borosBodies(nowSec)) });
  return { app, cache };
}

function mockOpenWindowGate(nowSec: number, opts: { upnl?: string; onBook?: () => void; onTrades?: () => void; onPositions?: () => void } = {}) {
  const sinceSec = nowSec - 10 * 86400; // opened 10 days ago
  mockGateGet('/positions', {
    body: [{
      symbol: 'HYPERLIQUID_FUTURE_ETH_USDC',
      position_id: 'pos-1',
      position_side: 'SHORT',
      position_qty: '-2',
      position_value: '6000',
      entry_price: '3000',
      mark_price: '3000',
      leverage: '5',
      upnl: opts.upnl ?? '10',
      funding_fee: '999', // whole-life cumulative must NOT be used when windowed succeeds
      fee: '888',
      initial_margin: '1200',
      create_time: String((sinceSec - 3600) * 1000), // opened 1h before window start -> feesWindow applies
      update_time: String(nowSec * 1000),
      user_id: 'user-1',
    }],
  }).on('replied', () => opts.onPositions?.());

  mockGateGet('/history_positions', {
    body: [{
      symbol: 'HYPERLIQUID_FUTURE_ETH_USDC',
      position_id: 'pos-0',
      closed_type: 'COMPLETE_CLOSED',
      closed_pnl: '0',
      funding_fee: '0',
      fee: '0',
      open_avg_price: '3000',
      closed_avg_price: '3000',
      closed_qty: '1',
      create_time: String(sinceSec * 1000),
      update_time: String((sinceSec + 60) * 1000),
      user_id: 'user-1',
    }],
  });

  mockGateGet('/history_margin_interests', { body: [] });

  // Both funding-window and funding-7d hit /account_book
  gate()
    .get('/api/v4/crossex/account_book')
    .query(true)
    .times(2)
    .reply(200, (uri) => {
      opts.onBook?.();
      const q = new URL('https://x' + uri).searchParams;
      const from = Number(q.get('from'));
      // funding-7d has `from === (nowSec - 7 * 86400) * 1000`; funding-window has older `from`
      if (from >= (nowSec - 7 * 86400) * 1000 - 1000) {
        return [{ business_id: 'pos-1_1', change: '14', create_time: String((nowSec - 3600) * 1000) }];
      }
      return [
        { business_id: 'pos-1_1', change: '14', create_time: String((nowSec - 3600) * 1000) },
        { business_id: 'pos-1_0', change: '6', create_time: String((sinceSec + 100) * 1000) },
      ];
    });

  // 1.8.0's convert-loss reads history_trades per CONVERT symbol; keep it out of the fees-window count.
  gate().get('/api/v4/crossex/history_trades').query((q) => q.symbol !== undefined).times(20).reply(200, []);
  mockGateGet('/history_trades', {
    body: [{ symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', fee: '-3.5' }],
  }).on('replied', () => opts.onTrades?.());
}

describe('asset-view ledger cache under fresh=1', () => {
  it('reuses hourly ledger caches on consecutive fresh=1 requests while still reading live positions', async () => {
    setupApp();
    let posCalls = 0;
    let bookCalls = 0;
    let tradeCalls = 0;

    const sinceSec = BASE_NOW_SEC - 10 * 86400;
    mockOpenWindowGate(BASE_NOW_SEC, {
      upnl: '10',
      onPositions: () => { posCalls++; },
      onBook: () => { bookCalls++; },
      onTrades: () => { tradeCalls++; },
    });
    const r1 = (await app!.inject({ url: `/api/asset-view/${ADDR}?since=${sinceSec}&fresh=1&rebates=0`, headers: HOST })).json();
    expect(r1.ok).toBe(true);
    expect(posCalls).toBe(1);
    expect(bookCalls).toBe(2); // funding-window + funding-7d
    expect(tradeCalls).toBe(1); // fees-window
    const perp1 = r1.data.assets[0].perpOpen[0];
    expect(perp1.upnlUsd).toBe(10);
    expect(perp1.fundingUsd).toBe(20);
    expect(perp1.feesUsd).toBe(3.5);
    expect(perp1.fundingApr7d).toBeCloseTo(14 / 6000 / ((7 * 86400) / (365 * 86400)), 8);

    // Second fresh=1 request immediately after: live positions re-reads (upnl=25), ledgers hit cache!
    vi.setSystemTime((BASE_NOW_SEC + 5) * 1000);
    mockOpenWindowGate(BASE_NOW_SEC + 5, {
      upnl: '25',
      onPositions: () => { posCalls++; },
      onBook: () => { bookCalls++; },
      onTrades: () => { tradeCalls++; },
    });
    const r2 = (await app!.inject({ url: `/api/asset-view/${ADDR}?since=${sinceSec}&fresh=1&rebates=0`, headers: HOST })).json();
    expect(r2.ok).toBe(true);
    expect(posCalls).toBe(2);
    expect(bookCalls).toBe(2); // MUST NOT re-read funding-window or funding-7d
    expect(tradeCalls).toBe(1); // MUST NOT re-read fees-window
    const perp2 = r2.data.assets[0].perpOpen[0];
    expect(perp2.upnlUsd).toBe(25);
    expect(perp2.fundingUsd).toBe(20);
    expect(perp2.feesUsd).toBe(3.5);
    expect(perp2.fundingApr7d).toBeCloseTo(14 / 6000 / ((7 * 86400) / (365 * 86400)), 8);
    expect(r2.data.borosMargin[0]).toMatchObject({
      equityToken: 10,
      equityUsd: 30000,
      availableToken: 9,
      availableUsd: 27000,
    });
  });

  it('rotates the hourly funding-7d key when crossing an hour boundary within 300s TTL', async () => {
    setupApp();
    const sinceSec = BASE_NOW_SEC - 10 * 86400;
    let bookCalls = 0;
    let tradeCalls = 0;
    mockOpenWindowGate(BASE_NOW_SEC, {
      onBook: () => { bookCalls++; },
      onTrades: () => { tradeCalls++; },
    });
    const r1 = (await app!.inject({ url: `/api/asset-view/${ADDR}?since=${sinceSec}&fresh=1&rebates=0`, headers: HOST })).json();
    expect(r1.ok).toBe(true);
    expect(bookCalls).toBe(2); // funding-window + funding-7d
    expect(tradeCalls).toBe(1); // fees-window

    // Advance +60s across the hour boundary (still well inside 300s TTL.fills):
    // funding-window and fees-window stay cached; funding-7d key rotates and re-reads!
    const nextHourSec = BASE_NOW_SEC + 60;
    vi.setSystemTime(nextHourSec * 1000);
    mockGateGet('/positions', {
      body: [{
        symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', position_id: 'pos-1', position_side: 'SHORT',
        position_qty: '-2', position_value: '6000', entry_price: '3000', mark_price: '3000', leverage: '5',
        upnl: '10', funding_fee: '999', fee: '888', initial_margin: '1200',
        create_time: String((sinceSec - 3600) * 1000), update_time: String(nextHourSec * 1000), user_id: 'user-1',
      }],
    });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    gate().get('/api/v4/crossex/account_book').query(true).reply(200, () => {
      bookCalls++;
      return [{ business_id: 'pos-1_1', change: '14', create_time: String((nextHourSec - 3600) * 1000) }];
    });
    const r2 = (await app!.inject({ url: `/api/asset-view/${ADDR}?since=${sinceSec}&fresh=1&rebates=0`, headers: HOST })).json();
    expect(r2.ok).toBe(true);
    expect(bookCalls).toBe(3);
    expect(tradeCalls).toBe(1);
  });

  it('stays fail-closed when ledgers hit the 25-page cap (never treats capped 7d rate as 0)', async () => {
    setupApp();
    const sinceSec = BASE_NOW_SEC - 10 * 86400;
    const posBody = [{
      symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', position_id: 'pos-1', position_side: 'SHORT',
      position_qty: '-2', position_value: '6000', entry_price: '3000', mark_price: '3000', leverage: '5',
      upnl: '0', funding_fee: '0', fee: '0', initial_margin: '1200',
      create_time: String((sinceSec - 3600) * 1000), update_time: String(BASE_NOW_SEC * 1000), user_id: 'user-1',
    }];
    mockGateGet('/positions', { body: posBody });
    mockGateGet('/history_positions', {
      body: [{
        symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', position_id: 'pos-0', closed_type: 'COMPLETE_CLOSED',
        closed_pnl: '0', funding_fee: '0', fee: '0', open_avg_price: '3000', closed_avg_price: '3000', closed_qty: '1',
        create_time: String(sinceSec * 1000), update_time: String((sinceSec + 60) * 1000), user_id: 'user-1',
      }],
    });
    mockGateGet('/history_margin_interests', { body: [] });
    const fullPage = Array.from({ length: 1000 }, (_, i) => ({
      business_id: `pos-1_${i}`, change: '1', create_time: String((BASE_NOW_SEC - 3600) * 1000),
    }));
    gate().get('/api/v4/crossex/account_book').query(true).times(50).reply(200, fullPage);
    const fullTradePage = Array.from({ length: 1000 }, () => ({ symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', fee: '-0.1' }));
    gate().get('/api/v4/crossex/history_trades').query(true).times(25).reply(200, fullTradePage);

    const r1 = (await app!.inject({ url: `/api/asset-view/${ADDR}?fresh=1&rebates=0`, headers: HOST })).json();
    expect(r1.ok).toBe(true);
    expect(r1.data.assets[0].perpOpen[0].fundingApr7d).toBeNull();
    expect(r1.data.warnings.some((w: string) => w.includes('page cap'))).toBe(true);

    // Re-read with fresh=1: cached null/capped results must remain fail-closed
    mockGateGet('/positions', { body: posBody });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    const r2 = (await app!.inject({ url: `/api/asset-view/${ADDR}?fresh=1&rebates=0`, headers: HOST })).json();
    expect(r2.ok).toBe(true);
    expect(r2.data.assets[0].perpOpen[0].fundingApr7d).toBeNull();
  });
});

/**
 * Boros fills and settlements are PACED: one shared budget of 30 requests per
 * minute. A `fresh=1` report used to bypass both caches and spend 1 (settlement
 * head) + one per lifetime market (9 on the live account) on every refresh, so
 * three refreshes inside a minute drained the budget and the fourth slept ~59 s
 * inside the request. Live state must stay live; paced history must not.
 */
describe('Boros paced reads under fresh=1', () => {
  it('does not re-spend the budget on the settlement head or on held-market fills', async () => {
    const calls: string[] = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(BASE_NOW_SEC * 1000);
    app = makeTestApp({ cache: new TtlCache(), borosFetch: borosStub(borosBodies(BASE_NOW_SEC), calls) });
    const sinceSec = BASE_NOW_SEC - 10 * 86400;
    const hits = (needle: string): number => calls.filter((c) => c.includes(needle)).length;

    let posCalls = 0;
    mockOpenWindowGate(BASE_NOW_SEC, { onPositions: () => { posCalls++; } });
    const r1 = (await app.inject({ url: `/api/asset-view/${ADDR}?since=${sinceSec}&fresh=1&rebates=0`, headers: HOST })).json();
    expect(r1.ok).toBe(true);
    expect(posCalls).toBe(1);
    expect(hits('/apis/v1/accounts/settlement-events')).toBe(1);
    expect(hits('/apis/v1/accounts/position-update-events')).toBe(1);

    // +5 s: inside both 60 s TTLs. Live Gate reads still refresh, paced Boros reads must not.
    vi.setSystemTime((BASE_NOW_SEC + 5) * 1000);
    mockOpenWindowGate(BASE_NOW_SEC + 5, { onPositions: () => { posCalls++; } });
    const r2 = (await app.inject({ url: `/api/asset-view/${ADDR}?since=${sinceSec}&fresh=1&rebates=0`, headers: HOST })).json();
    expect(r2.ok).toBe(true);
    expect(posCalls).toBe(2);
    expect(hits('/apis/v1/accounts/settlement-events')).toBe(1);
    expect(hits('/apis/v1/accounts/position-update-events')).toBe(1);
  });

  it('re-reads held markets on the 60 s clock but leaves closed history on the long TTL', async () => {
    const calls: string[] = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(BASE_NOW_SEC * 1000);
    const acc = marketAcc(ADDR, 2);
    const bodies = {
      ...borosBodies(BASE_NOW_SEC),
      // Market 156 closed 30 days ago: older than the 10-day window, not held.
      '/apis/v1/accounts/settlement-events': {
        results: [{
          id: 'closed-156', marketAcc: acc, marketId: 156, timestamp: BASE_NOW_SEC - 30 * 86400,
          positionSize: raw(1), settlement: raw(1), fee: raw(0), settlementRate: 0.05,
        }],
        resumeToken: null,
      },
    };
    app = makeTestApp({ cache: new TtlCache(), borosFetch: borosStub(bodies, calls) });
    const sinceSec = BASE_NOW_SEC - 10 * 86400;
    const fills = (marketId: number): number =>
      calls.filter((c) => c.includes('position-update-events') && c.includes(`marketId=${marketId}`)).length;

    mockOpenWindowGate(BASE_NOW_SEC);
    const r1 = (await app.inject({ url: `/api/asset-view/${ADDR}?since=${sinceSec}&fresh=1&rebates=0`, headers: HOST })).json();
    expect(r1.ok).toBe(true);
    expect(fills(155)).toBe(1); // held
    expect(fills(156)).toBe(1); // closed history

    // +90 s: past the 60 s live clock, inside the 600 s history clock.
    vi.setSystemTime((BASE_NOW_SEC + 90) * 1000);
    mockOpenWindowGate(BASE_NOW_SEC + 90);
    const r2 = (await app.inject({ url: `/api/asset-view/${ADDR}?since=${sinceSec}&fresh=1&rebates=0`, headers: HOST })).json();
    expect(r2.ok).toBe(true);
    expect(fills(155)).toBe(2); // held market refreshed
    expect(fills(156)).toBe(1); // closed history did not spend a paced request
    expect(calls.filter((c) => c.includes('settlement-events')).length).toBe(2); // one head read per minute, not per refresh burst
  });
  it('re-reads only the market whose size moved, so a new fill is visible at once', async () => {
    const calls: string[] = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(BASE_NOW_SEC * 1000);
    const bodies = borosBodies(BASE_NOW_SEC);
    app = makeTestApp({ cache: new TtlCache(), borosFetch: borosStub(bodies, calls) });
    const sinceSec = BASE_NOW_SEC - 10 * 86400;
    const fills = (marketId: number): number =>
      calls.filter((c) => c.includes('position-update-events') && c.includes(`marketId=${marketId}`)).length;
    const positions = (bodies['/apis/v1/accounts/market-acc-infos-by-root'] as {
      results: Array<{ positions: Array<{ signedSize: string }> }>;
    }).results[0]!.positions;

    mockOpenWindowGate(BASE_NOW_SEC);
    const r1 = (await app.inject({ url: `/api/asset-view/${ADDR}?since=${sinceSec}&fresh=1&rebates=0`, headers: HOST })).json();
    expect(r1.ok).toBe(true);
    expect(fills(155)).toBe(1);

    // No size change 5 s later: still cached.
    vi.setSystemTime((BASE_NOW_SEC + 5) * 1000);
    mockOpenWindowGate(BASE_NOW_SEC + 5);
    const r2 = (await app.inject({ url: `/api/asset-view/${ADDR}?since=${sinceSec}&fresh=1&rebates=0`, headers: HOST })).json();
    expect(r2.ok).toBe(true);
    expect(fills(155)).toBe(1);

    // A fill lands (size -2 -> -3): that market's fills must be dropped, once.
    vi.setSystemTime((BASE_NOW_SEC + 10) * 1000);
    positions[0]!.signedSize = raw(-3);
    mockOpenWindowGate(BASE_NOW_SEC + 10);
    const r3 = (await app.inject({ url: `/api/asset-view/${ADDR}?since=${sinceSec}&fresh=1&rebates=0`, headers: HOST })).json();
    expect(r3.ok).toBe(true);
    expect(fills(155)).toBe(2);

    // And back to the cached entry: the bust happened once, not every read.
    vi.setSystemTime((BASE_NOW_SEC + 15) * 1000);
    mockOpenWindowGate(BASE_NOW_SEC + 15);
    const r4 = (await app.inject({ url: `/api/asset-view/${ADDR}?since=${sinceSec}&fresh=1&rebates=0`, headers: HOST })).json();
    expect(r4.ok).toBe(true);
    expect(fills(155)).toBe(2);
  });
});
