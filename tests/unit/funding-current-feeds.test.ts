import nock from 'nock';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FUNDING_FEEDS } from '../../src/core/funding/feeds';
import { createFundingMarket } from '../../src/core/funding/market';

const host = 'https://fapi.binance.com';
const premium = (symbol: string) => ({ symbol, lastFundingRate: '0.0001', markPrice: '2000' });
const contract = { venue: 'BINANCE', contractId: 'BTCUSDT', symbol: null,
  underlying: { id: 'BTC', evidence: 'proof' }, rateBasis: { id: 'per-settlement', evidence: 'proof' } };
const addedRequests: string[] = [];

beforeEach(() => {
  nock.disableNetConnect();
  addedRequests.length = 0;
  for (const symbol of ['ETHUSDC', 'BTCUSDC', 'SOLUSDT', 'SOLUSDC', 'XRPUSDT', 'XRPUSDC', 'DOGEUSDT', 'DOGEUSDC', 'HYPEUSDT', 'HYPEUSDC']) {
    nock(host).persist().get('/fapi/v1/premiumIndex').query({ symbol }).reply(200, () => {
      addedRequests.push(symbol);
      return premium(symbol);
    });
  }
});
afterEach(() => { nock.cleanAll(); nock.enableNetConnect(); });

function success() {
  return nock(host)
    .get('/fapi/v1/premiumIndex').query({ symbol: 'BTCUSDT' }).reply(200, premium('BTCUSDT'))
    .get('/fapi/v1/premiumIndex').query({ symbol: 'ETHUSDT' }).reply(200, premium('ETHUSDT'))
    .get('/fapi/v1/fundingInfo').reply(200, [{ symbol: 'ETHUSDT', fundingIntervalHours: 4 }, { symbol: 'SOLUSDT', fundingIntervalHours: 1 }, { symbol: 'XRPUSDT', fundingIntervalHours: 2 }]);
}

it('requests only the six watched assets and applies their actual interval metadata', async () => {
  const scope = success();
  const rates = await FUNDING_FEEDS.BINANCE();
  expect(rates.map(({ contractId, intervalHours }) => ({ contractId, intervalHours }))).toEqual([
    { contractId: 'ETHUSDT', intervalHours: 4 }, { contractId: 'ETHUSDC', intervalHours: 8 },
    { contractId: 'BTCUSDT', intervalHours: 8 }, { contractId: 'BTCUSDC', intervalHours: 8 },
    { contractId: 'SOLUSDT', intervalHours: 1 }, { contractId: 'SOLUSDC', intervalHours: 8 },
    { contractId: 'XRPUSDT', intervalHours: 2 }, { contractId: 'XRPUSDC', intervalHours: 8 },
    { contractId: 'DOGEUSDT', intervalHours: 8 }, { contractId: 'DOGEUSDC', intervalHours: 8 },
    { contractId: 'HYPEUSDT', intervalHours: 8 }, { contractId: 'HYPEUSDC', intervalHours: 8 },
  ]);
  expect(scope.isDone()).toBe(true);
  expect(addedRequests.sort()).toEqual(['BTCUSDC', 'DOGEUSDC', 'DOGEUSDT', 'ETHUSDC', 'HYPEUSDC', 'HYPEUSDT', 'SOLUSDC', 'SOLUSDT', 'XRPUSDC', 'XRPUSDT']);
});

it('keeps safe endpoint/status failure evidence after recovery and never exposes upstream secrets', async () => {
  let now = 1_000_000;
  const market = createFundingMarket({ contracts: async () => [contract], feeds: { BINANCE: FUNDING_FEEDS.BINANCE }, now: () => now });
  success();
  await market.runOnce();
  const prior = market.view().current;
  now += 60_000;
  nock(host)
    .get('/fapi/v1/premiumIndex').query({ symbol: 'ETHUSDT' }).reply(200, premium('ETHUSDT'))
    .get('/fapi/v1/premiumIndex').query({ symbol: 'BTCUSDT' }).reply(503, { message: 'api-token=SECRET' })
    .get('/fapi/v1/fundingInfo').reply(200, []);
  await market.runOnce();
  const failed = market.view().feeds[0];
  expect(failed).toMatchObject({ ok: false, at: 1_000_000, lastFailure: {
    at: now, endpoint: `${host}/fapi/v1/premiumIndex?symbol=BTCUSDT`, httpStatus: 503,
    reason: 'HTTP 503 (upstream server error)',
  } });
  expect(market.view().current).toEqual(prior);
  expect(JSON.stringify(failed)).not.toContain('SECRET');
  now += 60_000;
  success();
  await market.runOnce();
  expect(market.view().feeds[0]).toMatchObject({ ok: true, error: null, at: now, lastFailure: failed.lastFailure });
});

it('identifies the interval endpoint when metadata is rate limited', async () => {
  nock(host)
    .get('/fapi/v1/premiumIndex').query({ symbol: 'ETHUSDT' }).reply(200, premium('ETHUSDT'))
    .get('/fapi/v1/premiumIndex').query({ symbol: 'BTCUSDT' }).reply(200, premium('BTCUSDT'))
    .get('/fapi/v1/fundingInfo').reply(429, { msg: 'sensitive upstream text' });
  const market = createFundingMarket({ contracts: async () => [contract], feeds: { BINANCE: FUNDING_FEEDS.BINANCE } });
  await market.runOnce();
  expect(market.view().feeds[0]).toMatchObject({ ok: false, error: 'rate-limited', lastFailure: {
    endpoint: `${host}/fapi/v1/fundingInfo`, httpStatus: 429, reason: 'HTTP 429 (rate limited)',
  } });
  expect(market.view().current.size).toBe(0);
});

it('does not apply an 8-hour default when interval metadata is malformed', async () => {
  nock(host)
    .get('/fapi/v1/premiumIndex').query({ symbol: 'ETHUSDT' }).reply(200, premium('ETHUSDT'))
    .get('/fapi/v1/premiumIndex').query({ symbol: 'BTCUSDT' }).reply(200, premium('BTCUSDT'))
    .get('/fapi/v1/fundingInfo').reply(200, { error: 'bad metadata' });
  await expect(FUNDING_FEEDS.BINANCE()).rejects.toMatchObject({ details: {
    endpoint: `${host}/fapi/v1/fundingInfo`, code: 'INVALID_RESPONSE',
  } });
});

it('rejects a missing requested contract instead of publishing a partially refreshed pair', async () => {
  nock(host)
    .get('/fapi/v1/premiumIndex').query({ symbol: 'ETHUSDT' }).reply(200, premium('SOLUSDT'))
    .get('/fapi/v1/premiumIndex').query({ symbol: 'BTCUSDT' }).reply(200, premium('BTCUSDT'))
    .get('/fapi/v1/fundingInfo').reply(200, []);
  await expect(FUNDING_FEEDS.BINANCE()).rejects.toMatchObject({ details: {
    endpoint: `${host}/fapi/v1/premiumIndex?symbol=ETHUSDT`, code: 'INVALID_RESPONSE',
  } });
});

it('rejects an invalid interval adjustment for a watched contract instead of guessing 8 hours', async () => {
  nock(host)
    .get('/fapi/v1/premiumIndex').query({ symbol: 'ETHUSDT' }).reply(200, premium('ETHUSDT'))
    .get('/fapi/v1/premiumIndex').query({ symbol: 'BTCUSDT' }).reply(200, premium('BTCUSDT'))
    .get('/fapi/v1/fundingInfo').reply(200, [{ symbol: 'ETHUSDT', fundingIntervalHours: 'bad' }]);
  await expect(FUNDING_FEEDS.BINANCE()).rejects.toMatchObject({ details: {
    endpoint: `${host}/fapi/v1/fundingInfo`, code: 'INVALID_RESPONSE',
  } });
});

const reset = () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });

it('retries a reset fundingInfo read once, and reports a second reset', async () => {
  const scope = nock(host)
    .get('/fapi/v1/premiumIndex').query({ symbol: 'ETHUSDT' }).reply(200, premium('ETHUSDT'))
    .get('/fapi/v1/premiumIndex').query({ symbol: 'BTCUSDT' }).reply(200, premium('BTCUSDT'))
    .get('/fapi/v1/fundingInfo').replyWithError(reset())
    .get('/fapi/v1/fundingInfo').reply(200, []);
  expect(await FUNDING_FEEDS.BINANCE()).toHaveLength(12);
  expect(scope.isDone()).toBe(true);

  nock(host)
    .get('/fapi/v1/premiumIndex').query({ symbol: 'ETHUSDT' }).reply(200, premium('ETHUSDT'))
    .get('/fapi/v1/premiumIndex').query({ symbol: 'BTCUSDT' }).reply(200, premium('BTCUSDT'))
    .get('/fapi/v1/fundingInfo').replyWithError(reset())
    .get('/fapi/v1/fundingInfo').replyWithError(reset());
  await expect(FUNDING_FEEDS.BINANCE()).rejects.toMatchObject({ code: 'ECONNRESET', details: { endpoint: `${host}/fapi/v1/fundingInfo` } });
});
