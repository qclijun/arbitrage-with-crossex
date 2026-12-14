import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FUNDING_ASSETS } from '../../src/core/coins';
import type { Clients } from '../../src/core/clients';
import { createOfficialFundingCatalog } from '../../src/core/funding/official-catalog';
import { DISABLED_VENUES, isVenueDisabled } from '../../src/core/venues';
import { resolveDeal } from '../../src/engine/create';
import { restBookPolls } from '../../src/server/funding/book-samples';
import { createFundingServices } from '../../src/server/funding/services';
import { fundingWorld } from '../helpers/funding-intent-fixture';
import { HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';

let app: FastifyInstance | undefined;
let world: ReturnType<typeof fundingWorld> | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  await world?.app.close();
  world = undefined;
  nock.cleanAll();
  vi.restoreAllMocks();
});

const rule = (symbol: string) => ({
  symbol,
  exchangeType: symbol.split('_')[0]!,
  businessType: 'FUTURE',
  state: 'live',
  delistTime: '0',
});

const rawRule = (symbol: string) => ({
  symbol,
  exchange_type: symbol.split('_')[0]!,
  business_type: 'FUTURE',
  state: 'live',
  delist_time: '0',
  min_size: '0.0001',
  min_notional: '10',
  lot_size: '0.0001',
  tick_size: '0.5',
  max_market_size: '50',
  max_limit_size: '500',
});

describe('disabled venues (KRAKEN)', () => {
  it('marks KRAKEN disabled case-insensitively without disabling other venues', () => {
    expect(DISABLED_VENUES).toContain('KRAKEN');
    expect(isVenueDisabled('KRAKEN')).toBe(true);
    expect(isVenueDisabled('kraken')).toBe(true);
    expect(isVenueDisabled('DERIBIT')).toBe(false);
    expect(isVenueDisabled('LIGHTER')).toBe(false);
  });

  it('skips KRAKEN native instrument reads and emits zero listings, rejections, or failures', async () => {
    const readUrls: string[] = [];
    const catalog = createOfficialFundingCatalog({
      disabledVenues: DISABLED_VENUES,
      rules: async () => [rule('KRAKEN_FUTURE_BTC_USD'), rule('HYPERLIQUID_FUTURE_BTC_USDC')],
      read: async (venue, url) => {
        readUrls.push(`${venue}:${url}`);
        if (venue === 'HYPERLIQUID') return { universe: [{ name: 'BTC', szDecimals: 5 }] };
        throw new Error(`unexpected instrument read for ${venue}`);
      },
    });

    const discovery = await catalog.contracts();
    expect(readUrls.some((u) => u.startsWith('KRAKEN:'))).toBe(false);
    expect(discovery.listings.map((l) => l.venue)).toEqual(['HYPERLIQUID']);
    expect(discovery.rejected).toEqual([]);
    expect(discovery.failures).toBeUndefined();
    expect(catalog.historyContext('KRAKEN', 'PF_XBTUSD')).toBeNull();
  });

  it('excludes KRAKEN from funding services and REST book sampling when disabled', async () => {
    const services = createFundingServices({
      disabledVenues: DISABLED_VENUES,
      contracts: async () => ({
        listings: [
          {
            venue: 'KRAKEN',
            contractId: 'PF_BTCUSD',
            symbol: 'KRAKEN_FUTURE_BTC_USD',
            underlying: { id: 'BTC', name: 'Bitcoin', asset: '', product: '' },
            unitBasis: 'linear-index-notional-fraction',
          } as never,
          {
            venue: 'DERIBIT',
            contractId: 'BTC_USDC-PERPETUAL',
            symbol: 'DERIBIT_FUTURE_BTC_USDC',
            underlying: { id: 'BTC', name: 'Bitcoin', asset: '', product: '' },
            unitBasis: 'linear-index-notional-fraction',
          } as never,
        ],
        rejected: [{ symbol: 'KRAKEN_FUTURE_ETH_USD', reason: 'native-source-failed' }],
      }),
    });
    nock('https://www.deribit.com').get('/api/v2/public/get_book_summary_by_currency').query(true).reply(200, { result: [] });
    await services.runOnce();

    expect(services.funding.legOf('KRAKEN_FUTURE_BTC_USD')).toBeNull();
    expect(services.funding.legOf('DERIBIT_FUTURE_BTC_USDC')).toEqual({
      venue: 'DERIBIT',
      contractId: 'BTC_USDC-PERPETUAL',
    });

    const polls = restBookPolls(DISABLED_VENUES);
    expect(polls.map((p) => p.venue)).not.toContain('KRAKEN');
    expect(polls.map((p) => p.venue)).toEqual(expect.arrayContaining(['LIGHTER', 'DERIBIT']));
  });

  it('omits KRAKEN from /api/symbols, /api/symbols/:symbol, and /api/funding-spreads', async () => {
    mockGateGet('/rule/symbols', { fixture: 'rule-symbols.json', times: 3 });
    mockGateGet('/fee', { status: 500, body: { label: 'SERVER_ERROR' } });
    for (const asset of FUNDING_ASSETS) {
      const name = `${asset}_USDT`;
      nock('https://api.gateio.ws').get(`/api/v4/futures/usdt/contracts/${name}`).reply(200, {
        name,
        funding_rate: '0.0001',
        funding_interval: 28_800,
        mark_price: '100',
      });
    }
    nock('https://api.hyperliquid.xyz').post('/info', { type: 'metaAndAssetCtxs' }).reply(200, [{ universe: [] }, []]);
    nock('https://www.okx.com').get('/api/v5/public/funding-rate').query({ instId: 'ANY' }).reply(200, { code: '0', data: [] });
    nock('https://api.bybit.com').get('/v5/market/tickers').query({ category: 'linear' }).reply(200, { retCode: 0, result: { list: [] } });
    nock('https://fapi.binance.com').persist().get('/fapi/v1/premiumIndex').query(true).reply(200, []);
    nock('https://fapi.binance.com').get('/fapi/v1/fundingInfo').reply(200, []);

    app = makeTestApp();
    const listRes = await app.inject({ method: 'GET', url: '/api/symbols', headers: HOST });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().data.some((s: { exchange: string }) => s.exchange === 'KRAKEN')).toBe(false);

    const singleRes = await app.inject({ method: 'GET', url: '/api/symbols/KRAKEN_FUTURE_BTC_USD', headers: HOST });
    expect(singleRes.statusCode).toBe(400);
    expect(singleRes.json().error.category).toBe('symbol-invalid');

    const spreadsRes = await app.inject({ method: 'GET', url: '/api/funding-spreads', headers: HOST });
    expect(spreadsRes.statusCode).toBe(200);
    expect(spreadsRes.json().data.feeds.map((f: { venue: string }) => f.venue)).not.toContain('KRAKEN');
  });

  it('blocks funding preview on KRAKEN with venue-disabled', async () => {
    world = fundingWorld();
    world.state.books.KRAKEN_FUTURE_ETH_USD = { book: null, failure: { category: 'unavailable' } };
    const res = await world.preview({
      short: { venue: 'KRAKEN', contractId: 'PF_ETHUSD', symbol: 'KRAKEN_FUTURE_ETH_USD' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.blockers.map((b: { code: string }) => b.code)).toContain('venue-disabled');
    expect(res.body.data.previewId).toBeNull();
  });

  it('rejects new KRAKEN opens in resolveDeal while allowing reduceOnly closes', async () => {
    const fakeClients = {
      crossEx: {
        listCrossexRuleSymbols: async () => ({
          body: [
            {
              ...rawRule('KRAKEN_FUTURE_BTC_USD'),
              exchangeType: 'KRAKEN',
              businessType: 'FUTURE',
              lotSize: '0.0001',
              minSize: '0.0001',
              minNotional: '10',
              tickSize: '0.5',
              maxMarketSize: '50',
              maxLimitSize: '500',
              delistTime: '0',
            },
          ],
        }),
        listCrossexPositions: async () => ({
          body: [{ symbol: 'KRAKEN_FUTURE_BTC_USD', positionQty: '0.1', markPrice: '50000' }],
        }),
      },
    } as unknown as Clients;

    await expect(
      resolveDeal(
        fakeClients,
        {
          id: 'kraken-open-01',
          a: { symbol: 'KRAKEN_FUTURE_BTC_USD', side: 'BUY' },
          qty: '0.01',
          execution: 'taker',
        },
        1_000,
      ),
    ).rejects.toMatchObject({ category: 'validation', message: expect.stringContaining('KRAKEN') });

    const closeRow = await resolveDeal(
      fakeClients,
      {
        id: 'kraken-close-01',
        a: { symbol: 'KRAKEN_FUTURE_BTC_USD', side: 'SELL', reduceOnly: true },
        qty: '0.01',
        execution: 'taker',
      },
      1_000,
    );
    expect(closeRow.a).toMatchObject({ contract: 'KRAKEN_FUTURE_BTC_USD', side: 'SELL', reduceOnly: true });
  });
});
