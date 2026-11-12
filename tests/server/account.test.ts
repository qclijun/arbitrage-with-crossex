import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';
import * as positionRoutes from '../../src/server/routes/positions';

describe('GET /api/account', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app?.close();
    vi.restoreAllMocks();
  });

  it('returns the ok envelope with camelCase account fields', async () => {
    app = makeTestApp();
    const scope = mockGateGet('/accounts', { fixture: 'account.json' });

    const res = await app.inject({ method: 'GET', url: '/api/account', headers: HOST });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.data.marginBalance).toBe('993.4877'); // margin_balance → camelCase by the SDK
    expect(body.data.assets).toHaveLength(2);
    expect(body.data.assets[0].availableBalance).toBe('260.0000');
    expect(typeof body.meta.ts).toBe('number');
    expect(body.meta.stale).toBeUndefined();
    expect(scope.isDone()).toBe(true);
  });

  it('serves the second request within the TTL from cache (one Gate call)', async () => {
    app = makeTestApp();
    const scope = mockGateGet('/accounts', { fixture: 'account.json' }); // exactly one interceptor

    const first = await app.inject({ method: 'GET', url: '/api/account', headers: HOST });
    const second = await app.inject({ method: 'GET', url: '/api/account', headers: HOST });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json().data.marginBalance).toBe('993.4877');
    expect(scope.isDone()).toBe(true);
  });

  it('estimates current interest using only account and rate reads', async () => {
    app = makeTestApp();
    const account = mockGateGet('/accounts', { body: { assets: [
      { coin: 'USDT', exchange_type: 'CROSSEX', liability: '2000' },
      { coin: 'USDC', exchange_type: 'HYPERLIQUID', liability: '12000' },
    ] } });
    const rates = mockGateGet('/interest_rate', { body: [
      { coin: 'USDT', exchange_type: 'CROSSEX', hour_interest_rate: '0.00001' },
      { coin: 'USDC', exchange_type: 'HYPERLIQUID', hour_interest_rate: '0.00002' },
    ] });
    // No mocks for fees, tickers, transfers or historical interest: these must not be read.
    const res = await app.inject({ method: 'GET', url: '/api/account/interest?fresh=1', headers: HOST });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.buckets[0].interestPerDayUsd).toBeCloseTo(0.48);
    expect(body.data.buckets[1].interestPerDayUsd).toBeCloseTo(0.96);
    expect(body.meta.stale).toBeUndefined();
    expect(account.isDone() && rates.isDone()).toBe(true);
  });

  it.each([undefined, '', 'bad'])('preserves invalid hourly rate %s for the monitor', async (hourly) => {
    app = makeTestApp();
    mockGateGet('/accounts', { body: { assets: [{ coin: 'USDT', exchange_type: 'CROSSEX', liability: '2000' }] } });
    mockGateGet('/interest_rate', { body: [{ coin: 'USDT', exchange_type: 'CROSSEX', hour_interest_rate: hourly }] });
    const res = await app.inject({ method: 'GET', url: '/api/account/interest?fresh=1', headers: HOST });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.buckets[0].ratePerYear).toBeNull();
  });

  it('keeps account data when interest rates are unavailable, and says why', async () => {
    app = makeTestApp();
    mockGateGet('/accounts', { fixture: 'account.json' });
    // Two attempts: at most one re-read, so both interceptors are consumed.
    const rates = mockGateGet('/interest_rate', { status: 500, body: { label: 'INTERNAL_SERVER_ERROR' }, times: 2 });
    const res = await app.inject({ method: 'GET', url: '/api/account/interest?fresh=1', headers: HOST });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.account.marginBalance).toBe('993.4877');
    expect(body.data.buckets).toBeNull();
    expect(body.data.ratesError).toContain('INTERNAL_SERVER_ERROR');
    expect(body.meta.stale).toBeUndefined();
    expect(rates.isDone()).toBe(true); // the retry did fire, and only once
  });

  it('retries a failed interest-rate read once and reports the recovered buckets', async () => {
    app = makeTestApp();
    mockGateGet('/accounts', { body: { assets: [{ coin: 'USDT', exchange_type: 'CROSSEX', liability: '2000' }] } });
    mockGateGet('/interest_rate', { status: 500, body: { label: 'INTERNAL_SERVER_ERROR' } });
    mockGateGet('/interest_rate', { body: [{ coin: 'USDT', exchange_type: 'CROSSEX', hour_interest_rate: '0.00001' }] });
    const res = await app.inject({ method: 'GET', url: '/api/account/interest?fresh=1', headers: HOST });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.ratesError).toBeUndefined();
    expect(body.data.buckets[0].interestPerDayUsd).toBeCloseTo(0.48);
  });

  it('does not retry a rejected credential', async () => {
    app = makeTestApp();
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/interest_rate', { status: 401, body: { label: 'INVALID_KEY' }, times: 1 });
    const res = await app.inject({ method: 'GET', url: '/api/account/interest?fresh=1', headers: HOST });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.ratesError).toContain('INVALID_KEY');
  });

  it('does not re-hit Gate after a rate limit', async () => {
    app = makeTestApp();
    mockGateGet('/accounts', { fixture: 'account.json' });
    // Two 429s available, but a correct client backs off after the first, so the
    // second matching attempt must stay unconsumed — that is what proves no retry.
    const rates = mockGateGet('/interest_rate', { status: 429, body: { label: 'RATE_LIMIT_EXCEEDED' }, times: 2 });
    const res = await app.inject({ method: 'GET', url: '/api/account/interest?fresh=1', headers: HOST });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.ratesError).toContain('429');
    expect(rates.isDone()).toBe(false);
  });

  it('does not re-hit Gate after a labeled rate limit carried on a 5xx', async () => {
    app = makeTestApp();
    mockGateGet('/accounts', { fixture: 'account.json' });
    // classifyGateError files this as 'rate-limited' whatever the status, so the
    // 5xx clause must not turn a back-off into another API call.
    const rates = mockGateGet('/interest_rate', { status: 500, body: { label: 'RATE_LIMIT_EXCEEDED' }, times: 2 });
    const res = await app.inject({ method: 'GET', url: '/api/account/interest?fresh=1', headers: HOST });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.ratesError).toContain('RATE_LIMIT_EXCEEDED');
    expect(rates.isDone()).toBe(false);
  });

  it('reports a stale rate list instead of a silent null', async () => {
    app = makeTestApp();
    mockGateGet('/accounts', { fixture: 'account.json', times: 2 });
    mockGateGet('/interest_rate', { body: [{ coin: 'USDT', exchange_type: 'CROSSEX', hour_interest_rate: '0.00001' }] });
    expect((await app.inject({ method: 'GET', url: '/api/account/interest', headers: HOST })).json().data.ratesError).toBeUndefined();
    // Past the 600 s static entry, with Gate rate-limiting the refresh: the cache
    // serves the old list as stale, so the buckets are withheld and named.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 601_000);
    mockGateGet('/interest_rate', { status: 429, body: { label: 'RATE_LIMIT_EXCEEDED' } });
    const res = await app.inject({ method: 'GET', url: '/api/account/interest', headers: HOST });
    vi.useRealTimers();
    expect(res.json().data.buckets).toBeNull();
    expect(res.json().data.ratesError).toBe('Rate list served stale');
  });

  it('reports the nearest absolute liquidation move across coins', async () => {
    app = makeTestApp();
    vi.spyOn(positionRoutes, 'marginTiersFor').mockResolvedValue({});
    mockGateGet('/accounts', { body: {
      margin_balance: '200', maintenance_margin: '20',
      assets: [{ coin: 'USDT', exchange_type: 'CROSSEX', equity: '200' }],
    } });
    mockGateGet('/positions', { body: [
      { symbol: 'BINANCE_FUTURE_ETH_USDT', position_qty: '1', position_side: 'LONG', position_value: '1000', mark_price: '1000', maintenance_margin: '10' },
      { symbol: 'BINANCE_FUTURE_BTC_USDT', position_qty: '-1', position_side: 'SHORT', position_value: '2000', mark_price: '2000', maintenance_margin: '10' },
    ] });
    const res = await app.inject({ method: 'GET', url: '/api/account/liquidation?fresh=1', headers: HOST });
    expect(res.statusCode).toBe(200);
    const { distance, view, assumptions } = res.json().data;
    expect(view.lines).toHaveLength(2);
    expect(view.lines.find((l: { base: string }) => l.base === 'ETH').move).toBeLessThan(0);
    expect(view.lines.find((l: { base: string }) => l.base === 'BTC').move).toBeGreaterThan(0);
    expect(distance).toBeCloseTo(Math.min(...view.lines.map((l: { move: number }) => Math.abs(l.move))));
    expect(distance).toBeCloseTo(180 / 2010);
    expect(assumptions).toContain('One coin moves at a time');
  });

  it.each(['mark_price', 'maintenance_margin', 'position_qty'])('keeps distance unknown when a position lacks %s', async (field) => {
    app = makeTestApp();
    vi.spyOn(positionRoutes, 'marginTiersFor').mockResolvedValue({});
    mockGateGet('/accounts', { body: {
      margin_balance: '200', maintenance_margin: '10',
      assets: [{ coin: 'USDT', exchange_type: 'CROSSEX', equity: '200' }],
    } });
    const position: Record<string, string | undefined> = {
      symbol: 'BINANCE_FUTURE_ETH_USDT', position_qty: '1', position_value: '1000',
      mark_price: '1000', maintenance_margin: '10',
    };
    position[field] = undefined;
    mockGateGet('/positions', { body: [position] });
    const res = await app.inject({ method: 'GET', url: '/api/account/liquidation?fresh=1', headers: HOST });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.distance).toBeNull();
  });

  it('does not invent a finite distance for an account with no positions', async () => {
    app = makeTestApp();
    vi.spyOn(positionRoutes, 'marginTiersFor').mockResolvedValue({});
    mockGateGet('/accounts', { body: { margin_balance: '200', maintenance_margin: '0', assets: [] } });
    mockGateGet('/positions', { body: [] });
    const res = await app.inject({ method: 'GET', url: '/api/account/liquidation?fresh=1', headers: HOST });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.distance).toBeNull();
  });
});
