import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, expect, it } from 'vitest';
import { Store } from '../../src/engine/db';
import { FakeVenue, VirtualClock } from '../unit/engine-sim';
import { gate, HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  nock.cleanAll();
});

const SOL = 'GATE_FUTURE_SOL_USDT';
const rule = { symbol: SOL, state: 'live', business_type: 'FUTURE', lot_size: '0.001', min_size: '0', min_notional: '0',
  tick_size: '0.01', max_market_size: '10000', max_limit_size: '10000' };

it('lets a reduce-only leg close a funding-asset coin, but never open one', async () => {
  const store = new Store(':memory:');
  const venue = new FakeVenue();
  venue.refPrices.set(SOL, '150');
  let catalogCalls = 0;
  app = makeTestApp({ engine: { store, venue, clock: new VirtualClock() }, funding: {
    history: { recheck: () => ({ admitted: false, reason: 'history-ineligible' }) },
    legOf: () => null,
    ensureFresh: async () => { catalogCalls += 1; throw new Error('stale catalog must not block closes'); },
  } });
  mockGateGet('/rule/symbols', { body: [rule], times: 2 });
  mockGateGet('/positions', { body: [{ symbol: SOL, position_qty: '3', mark_price: '150' }], times: 2 });
  gate().get('/api/v4/crossex/open_orders').query(true).times(5).reply(200, []);
  const post = (payload: object) => app!.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload });
  const taker = { qty: '1', execution: 'taker', clipBandPct: 0.5 };

  const close = await post({ id: 'close-000001', a: { symbol: SOL, side: 'SELL', reduceOnly: true }, ...taker });
  expect(close.statusCode, close.body).toBe(202);
  expect(store.getPair('close-000001')!.a.reduceOnly).toBe(true);

  const mixed = await post({ id: 'close-000002', a: { symbol: SOL, side: 'SELL', reduceOnly: true },
    b: { symbol: 'BINANCE_FUTURE_SOL_USDT', side: 'BUY' }, ...taker });
  expect(mixed.statusCode).toBe(400);
  expect(mixed.json().error.category).toBe('symbol-invalid');

  const pepe = await post({ id: 'close-000003', a: { symbol: 'GATE_FUTURE_PEPE_USDT', side: 'SELL', reduceOnly: true }, ...taker });
  expect(pepe.json().error.category).toBe('symbol-invalid');
  expect(store.listPairs()).toHaveLength(1);
  expect(catalogCalls).toBe(0);
});
