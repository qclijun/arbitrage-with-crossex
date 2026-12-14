import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';
import { FUNDING_ASSETS } from '../../src/core/coins';
import { BINANCE_HOST, binancePremiumRow } from '../helpers/funding-binance-usdc-fixture';
import { HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';

const rule = (symbol: string) => ({
  symbol,
  exchange_type: symbol.split('_')[0],
  business_type: 'FUTURE',
  state: 'live',
  delist_time: '0',
  min_size: '1',
  lot_size: '1',
  tick_size: '0.1',
});

const mockGateContracts = (dogeRate = '0.0003') => {
  for (const c of FUNDING_ASSETS) {
    const name = `${c}_USDT`;
    nock('https://api.gateio.ws')
      .get(`/api/v4/futures/usdt/contracts/${name}`)
      .reply(200, { name, funding_rate: c === 'DOGE' ? dogeRate : '0.0001', funding_interval: 28_800, mark_price: '0.2' });
  }
};

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('GET /api/funding-spreads', () => {
  it('pairs venues off their public feeds, names a failed feed, and assumes VIP 0 without fees', async () => {
    mockGateGet('/rule/symbols', {
      body: [
        rule('GATE_FUTURE_DOGE_USDT'),
        rule('HYPERLIQUID_FUTURE_DOGE_USDC'),
        rule('OKX_FUTURE_DOGE_USDT'),
        rule('BYBIT_FUTURE_DOGE_USDT'),
        rule('KRAKEN_FUTURE_DOGE_USD'),
        // Deribit's feed is down: listed, so it must read as missing.
        rule('DERIBIT_FUTURE_DOGE_USDC'),
        // A USDC twin on a CEX is a separate book the USDT feed does not price.
        rule('GATE_FUTURE_DOGE_USDC'),
      ],
    });
    mockGateGet('/fee', { status: 500, body: { label: 'SERVER_ERROR' } });
    mockGateContracts('0.0003');
    nock('https://api.hyperliquid.xyz')
      .post('/info', { type: 'metaAndAssetCtxs' })
      .reply(200, [{ universe: [{ name: 'DOGE' }] }, [{ funding: '-0.00001', markPx: '0.2001' }]]);
    nock('https://www.deribit.com').get('/api/v2/public/get_book_summary_by_currency').query(true).reply(503, {});
    nock('https://www.okx.com').get('/api/v5/public/funding-rate').query({ instId: 'ANY' }).reply(503, {});
    // A 200 that prices nothing is a broken feed, not a venue with no contracts.
    nock('https://api.bybit.com').get('/v5/market/tickers').query({ category: 'linear' }).reply(200, { retCode: 0, result: { list: [] } });

    app = makeTestApp();
    const res = await app.inject({ method: 'GET', url: '/api/funding-spreads', headers: HOST });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.meta.coverageComplete).toBe(false);
    expect(body.meta.stale).toBeUndefined();
    expect(typeof body.meta.observedAt).toBe('number');
    const { rows, feeds, assumedFeeTier } = body.data;
    expect(assumedFeeTier).toBe('vip0');
    expect(feeds.map((f: { venue: string; ok: boolean; error: string | null }) => [f.venue, f.ok, f.error])).toEqual([
      ['BYBIT', false, 'empty'],
      ['DERIBIT', false, 'unknown'],
      ['GATE', true, null],
      ['HYPERLIQUID', true, null],
      ['OKX', false, 'unknown'],
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      underlying: 'DOGE',
      short: { venue: 'GATE', symbol: 'GATE_FUTURE_DOGE_USDT' },
      long: { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_DOGE_USDC' },
      priceMismatch: false,
      unquotedVenues: ['BYBIT', 'DERIBIT', 'OKX'],
    });
    expect(rows[0].spreadApr).toBeCloseTo(0.0003 * 3 * 365 + 0.00001 * 8760);
    expect(rows[0].paybackDays).toBeGreaterThan(0);
  });

  it('deterministically selects BINANCE USDT over USDC even when rule/symbols lists USDC first', async () => {
    mockGateGet('/rule/symbols', {
      body: [
        rule('BINANCE_FUTURE_DOGE_USDC'),
        rule('BINANCE_FUTURE_DOGE_USDT'),
        rule('GATE_FUTURE_DOGE_USDT'),
      ],
    });
    mockGateGet('/fee', { status: 500, body: { label: 'SERVER_ERROR' } });
    for (const c of FUNDING_ASSETS) {
      for (const q of ['USDT', 'USDC'] as const) {
        const symbol = `${c}${q}`;
        nock(BINANCE_HOST).get('/fapi/v1/premiumIndex').query({ symbol }).reply(200,
          binancePremiumRow(symbol, { lastFundingRate: symbol === 'DOGEUSDC' ? '-0.0005' : '0.0001' }));
      }
    }
    nock(BINANCE_HOST).get('/fapi/v1/fundingInfo').reply(200, []);
    mockGateContracts('0.0003');

    app = makeTestApp();
    const res = await app.inject({ method: 'GET', url: '/api/funding-spreads', headers: HOST });

    expect(res.statusCode).toBe(200);
    const { rows } = res.json().data;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      underlying: 'DOGE',
      short: { venue: 'GATE', symbol: 'GATE_FUTURE_DOGE_USDT' },
      long: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_DOGE_USDT' },
    });
    expect(rows[0].venues.map((v: { symbol: string }) => v.symbol)).toEqual([
      'GATE_FUTURE_DOGE_USDT',
      'BINANCE_FUTURE_DOGE_USDT',
    ]);
  });
});
