/**
 * Deribit order book integration tests (ticket 01):
 * - Funding preview & acceptance with Deribit as maker or hedge leg through real fetchVenueBookWithDiagnostics
 * - Opportunities page pricing in both live-rules and fallback-quote modes
 */
import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';
import { CoreError } from '../../src/core/errors';
import { fetchVenueBookWithDiagnostics } from '../../src/core/estimate/books';
import { imInputs, raw } from '../helpers/boros-fixtures';
import { borosStub } from '../helpers/boros-stub';
import { confirm, fundingWorld, LEGS, type FundingWorld } from '../helpers/funding-intent-fixture';
import { HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';

const ADDED_LEGS = [
  'DERIBIT_FUTURE_DOGE_USDC',
  'BINANCE_FUTURE_DOGE_USDT',
  'DERIBIT_FUTURE_BTC_USDC',
  'BINANCE_FUTURE_BTC_USDT',
];

let w: FundingWorld | undefined;
let app: FastifyInstance | undefined;

afterEach(async () => {
  await w?.app.close();
  w = undefined;
  await app?.close();
  app = undefined;
  for (const sym of ADDED_LEGS) delete LEGS[sym];
});

function setupDeribitWorld(coin: 'DOGE' | 'BTC'): FundingWorld {
  const world = fundingWorld();
  w = world;
  const deribitSym = `DERIBIT_FUTURE_${coin}_USDC`;
  const binanceSym = `BINANCE_FUTURE_${coin}_USDT`;
  LEGS[deribitSym] = { venue: 'DERIBIT', contractId: `${coin}_USDC-PERPETUAL` };
  LEGS[binanceSym] = { venue: 'BINANCE', contractId: `${coin}USDT` };

  const spec = coin === 'DOGE'
    ? { lotSize: '1', minSize: '1', tickSize: '0.00001' }
    : { lotSize: '0.0001', minSize: '0.0001', tickSize: '0.1' };

  // Real CrossEx rule shapes: Deribit publishes null min_notional/max_market_size/max_limit_size.
  world.state.rules.push(
    { symbol: deribitSym, state: 'live', businessType: 'FUTURE', ...spec, minNotional: null as never, maxMarketSize: null as never, maxLimitSize: null as never },
    { symbol: binanceSym, state: 'live', businessType: 'FUTURE', ...spec, minNotional: '5', maxMarketSize: '1000000', maxLimitSize: '1000000' },
  );
  world.state.leverageMax.set(deribitSym, 20);
  world.state.leverageMax.set(binanceSym, 20);
  world.state.leverage[deribitSym] = '5';
  world.state.leverage[binanceSym] = '5';
  world.state.fees.push({ exchangeType: 'DERIBIT', futureMakerFee: '0.0002', futureTakerFee: '0.0005' });

  // Route reads.book through the real public book fetcher so HTTP mocks exercise BOOK_SOURCES.DERIBIT.
  world.reads.book = fetchVenueBookWithDiagnostics;
  return world;
}

function mockDogeBooks(): void {
  nock('https://www.deribit.com')
    .get('/api/v2/public/get_order_book')
    .query({ instrument_name: 'DOGE_USDC-PERPETUAL', depth: '100' })
    .reply(200, {
      jsonrpc: '2.0',
      result: {
        state: 'open',
        instrument_name: 'DOGE_USDC-PERPETUAL',
        bids: [[0.05884, 6171], [0.05883, 50000]],
        asks: [[0.05889, 280183], [0.0589, 100000]],
      },
    });
  nock('https://fapi.binance.com')
    .get('/fapi/v1/depth')
    .query({ symbol: 'DOGEUSDT', limit: '100' })
    .reply(200, {
      bids: [['0.05892', '100000'], ['0.05891', '200000']],
      asks: [['0.05894', '100000'], ['0.05895', '200000']],
    });
}

function mockBtcBooks(): void {
  nock('https://www.deribit.com')
    .get('/api/v2/public/get_order_book')
    .query({ instrument_name: 'BTC_USDC-PERPETUAL', depth: '100' })
    .reply(200, {
      jsonrpc: '2.0',
      result: {
        state: 'open',
        instrument_name: 'BTC_USDC-PERPETUAL',
        bids: [[62965.6, 2.1588], [62965.5, 1.5]],
        asks: [[62965.7, 3.6246], [62966.0, 2.0]],
      },
    });
  nock('https://fapi.binance.com')
    .get('/fapi/v1/depth')
    .query({ symbol: 'BTCUSDT', limit: '100' })
    .reply(200, {
      bids: [['62950.0', '2.5'], ['62949.0', '3.0']],
      asks: [['62952.0', '2.5'], ['62953.0', '3.0']],
    });
}

describe('Deribit funding preview & acceptance', () => {
  it.each([
    { coin: 'DOGE' as const, qty: '2000', deribitSide: 'short' as const, makerLeg: 'short' as const, expectedMakerPrice: '0.05889', mock: mockDogeBooks },
    { coin: 'DOGE' as const, qty: '2000', deribitSide: 'short' as const, makerLeg: 'long' as const, expectedMakerPrice: '0.05892', mock: mockDogeBooks },
    { coin: 'DOGE' as const, qty: '2000', deribitSide: 'long' as const, makerLeg: 'long' as const, expectedMakerPrice: '0.05884', mock: mockDogeBooks },
    { coin: 'DOGE' as const, qty: '2000', deribitSide: 'long' as const, makerLeg: 'short' as const, expectedMakerPrice: '0.05894', mock: mockDogeBooks },
    { coin: 'BTC' as const, qty: '0.1', deribitSide: 'short' as const, makerLeg: 'short' as const, expectedMakerPrice: '62965.7', mock: mockBtcBooks },
    { coin: 'BTC' as const, qty: '0.1', deribitSide: 'short' as const, makerLeg: 'long' as const, expectedMakerPrice: '62950', mock: mockBtcBooks },
  ])('previews and accepts $coin with Deribit $deribitSide and maker=$makerLeg', async ({ coin, qty, deribitSide, makerLeg, expectedMakerPrice, mock }) => {
    const world = setupDeribitWorld(coin);
    const deribitLeg = { venue: 'DERIBIT', contractId: `${coin}_USDC-PERPETUAL`, symbol: `DERIBIT_FUTURE_${coin}_USDC` };
    const binanceLeg = { venue: 'BINANCE', contractId: `${coin}USDT`, symbol: `BINANCE_FUTURE_${coin}_USDT` };
    const pair = deribitSide === 'short' ? { short: deribitLeg, long: binanceLeg } : { short: binanceLeg, long: deribitLeg };

    mock();
    const preview = await world.preview({
      underlying: coin,
      ...pair,
      quantity: qty,
      makerLeg,
      leverage: { short: '5', long: '5' },
    });
    expect(preview.status).toBe(200);
    expect(preview.body.data.blockers).toEqual([]);
    expect(preview.body.data.previewId).toEqual(expect.any(String));
    expect(preview.body.data.content).toMatchObject({
      makerPrice: expectedMakerPrice,
      currency: 'USDT',
      fx: 'parity:USDC=USDT',
      legs: {
        short: { margin: expect.any(String) },
        long: { margin: expect.any(String) },
      },
      amounts: {
        normalOneTime: expect.any(String),
        conversionOneTime: expect.any(String),
        daily: expect.any(String),
        normalHold: expect.any(String),
        conversionHold: expect.any(String),
      },
      entrySpreadBp: expect.any(String),
    });
    expect(preview.body.data.content.payback.normal).not.toBe('unknown');
    expect(nock.isDone()).toBe(true);

    mock();
    const accepted = await world.accept(confirm(preview));
    expect(accepted.status).toBe(202);
    expect(nock.isDone()).toBe(true);
  });

  it('blocks with maker-price-unknown when the Deribit public book fails without leaking upstream text', async () => {
    const world = setupDeribitWorld('DOGE');
    nock('https://www.deribit.com')
      .get('/api/v2/public/get_order_book')
      .query({ instrument_name: 'DOGE_USDC-PERPETUAL', depth: '100' })
      .reply(503, { message: 'private-deribit-body' });
    nock('https://fapi.binance.com')
      .get('/fapi/v1/depth')
      .query({ symbol: 'DOGEUSDT', limit: '100' })
      .reply(200, { bids: [['0.05892', '100000']], asks: [['0.05894', '100000']] });

    const preview = await world.preview({
      underlying: 'DOGE',
      short: { venue: 'DERIBIT', contractId: 'DOGE_USDC-PERPETUAL', symbol: 'DERIBIT_FUTURE_DOGE_USDC' },
      long: { venue: 'BINANCE', contractId: 'DOGEUSDT', symbol: 'BINANCE_FUTURE_DOGE_USDT' },
      quantity: '2000',
      makerLeg: 'short',
      leverage: { short: '5', long: '5' },
    });
    expect(preview.status).toBe(200);
    expect(preview.body.data.previewId).toBeNull();
    expect(preview.body.data.blockers.map((b: { code: string }) => b.code)).toEqual(['maker-price-unknown']);
    expect(JSON.stringify(preview.body)).not.toContain('private-deribit-body');
    expect(nock.isDone()).toBe(true);
  });
});

function borosDeribitBodies(): Record<string, unknown> {
  const maturity = Math.floor(Date.now() / 1000) + 30 * 86_400;
  const market = (marketId: number, platformId: string, midApr: number, markApr: number) => ({
    marketId,
    tokenId: 3,
    imData: { name: `${platformId} ETH 30d`, maturity, iTickThresh: imInputs.imTickThresh, tickStep: imInputs.imTickStep },
    extConfig: { settleFeeRate: '1000000000000000', paymentPeriod: 3600 },
    platform: { platformId },
    metadata: { underlyingSymbol: 'ETH' },
    config: { status: 2, takerFee: '500000000000000', kIM: raw(imInputs.kIM), tThresh: imInputs.tThreshSec },
    data: { midApr, markApr, floatingApr: 0.05, notionalOI: 12_000_000, assetMarkPrice: 1900 },
  });
  return {
    '/apis/v1/markets': {
      results: [market(201, 'Deribit', 0.09, 0.091), market(202, 'Binance', 0.045, 0.044)],
      total: 2,
      skip: 0,
    },
    '/apis/v1/markets/order-book?marketId=201': { long: { ia: [899], sz: [raw(5_000_000)] }, short: { ia: [901], sz: [raw(5_000_000)] } },
    '/apis/v1/markets/order-book?marketId=202': { long: { ia: [449], sz: [raw(5_000_000)] }, short: { ia: [451], sz: [raw(5_000_000)] } },
  };
}

function mockOpportunitiesBooks(): void {
  nock('https://www.deribit.com')
    .get('/api/v2/public/get_order_book')
    .query({ instrument_name: 'ETH_USDC-PERPETUAL', depth: '100' })
    .reply(200, { jsonrpc: '2.0', result: { state: 'open', bids: [[1899, 5000]], asks: [[1901, 5000]] } });
  nock('https://fapi.binance.com')
    .get('/fapi/v1/depth')
    .query(true)
    .reply(200, { bids: [['1899', '5000']], asks: [['1901', '5000']] });
}

describe('GET /api/opportunities Deribit book coverage', () => {
  it('prices Deribit perp legs from its public USDC book in live-rules mode', async () => {
    app = makeTestApp({ borosFetch: borosStub(borosDeribitBodies()) });
    mockGateGet('/rule/symbols', {
      body: [
        { symbol: 'DERIBIT_FUTURE_ETH_USDC', exchange_type: 'DERIBIT', business_type: 'FUTURE', state: 'live' },
        { symbol: 'BINANCE_FUTURE_ETH_USDT', exchange_type: 'BINANCE', business_type: 'FUTURE', state: 'live' },
      ],
    });
    mockGateGet('/rule/risk_limits', {
      body: [
        { symbol: 'DERIBIT_FUTURE_ETH_USDC', tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '20' }] },
        { symbol: 'BINANCE_FUTURE_ETH_USDT', tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '25' }] },
      ],
    });
    mockGateGet('/fee', {
      body: [
        { exchange_type: 'DERIBIT', future_maker_fee: '0.0002', future_taker_fee: '0.0005' },
        { exchange_type: 'BINANCE', future_maker_fee: '0.0002', future_taker_fee: '0.00048' },
      ],
    });
    mockOpportunitiesBooks();

    const res = await app.inject({ method: 'GET', url: '/api/opportunities?entryMode=maker-hedge', headers: HOST });
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.meta.venueBookFailures).toEqual([]);
    const pair = data.groups[0].bestPair;
    expect(pair.shortLeg.crossexSymbol).toBe('DERIBIT_FUTURE_ETH_USDC');
    expect(pair.makerLeg).not.toBeNull();
    expect(pair.costs.perpEntrySlippageUsd).toBeGreaterThan(0);
    expect(nock.isDone()).toBe(true);
  });

  it('uses USDC fallbackQuote for Deribit when the CrossEx symbol list is unavailable', async () => {
    app = makeTestApp({
      borosFetch: borosStub(borosDeribitBodies()),
      getClients: () => {
        throw new CoreError('no credentials', 'not-configured');
      },
    });
    mockGateGet('/rule/symbols', { status: 503, body: { label: 'UPSTREAM_DOWN' } });
    mockOpportunitiesBooks();

    const res = await app.inject({ method: 'GET', url: '/api/opportunities?feeTier=vip0', headers: HOST });
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.meta.venueBookFailures).toEqual([]);
    const pair = data.groups[0].pairs[0];
    expect(pair.costs.perpEntrySlippageUsd).toBeGreaterThan(0);
    expect(typeof pair.netFixedApr).toBe('number');
    expect(nock.isDone()).toBe(true);
  });
});
