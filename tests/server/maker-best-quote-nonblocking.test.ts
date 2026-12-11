import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../../src/engine/db';
import { tickPair, type LoopDeps } from '../../src/engine/loop';
import { TUNING } from '../../src/engine/types';
import { A_CONTRACT, B_CONTRACT, FakeVenue, VirtualClock } from '../unit/engine-sim';
import { gate, HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';
import { mockVenueBooks } from './helpers/venue-books';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

let app: FastifyInstance;

beforeEach(() => {
  mockVenueBooks();
});

afterEach(async () => {
  await app?.close();
  nock.cleanAll();
});

function simRules(): unknown[] {
  const row = (symbol: string) => ({
    symbol,
    state: 'live',
    business_type: 'FUTURE',
    lot_size: '0.001',
    min_size: '0',
    min_notional: '0',
    tick_size: '0.01',
    max_market_size: '10000',
    max_limit_size: '10000',
  });
  return [row(A_CONTRACT), row(B_CONTRACT)];
}

async function setupBestDeal(wake = vi.fn()): Promise<{
  app: FastifyInstance;
  store: Store;
  venue: FakeVenue;
  clock: VirtualClock;
  loop: LoopDeps;
  wakeOnMakerQuote: ReturnType<typeof vi.fn<(pairId: string) => void>>;
  wake: ReturnType<typeof vi.fn<() => void>>;
  id: string;
}> {
  const store = new Store(':memory:');
  const venue = new FakeVenue();
  const clock = new VirtualClock();
  const wakeOnMakerQuote = vi.fn<(pairId: string) => void>();
  app = makeTestApp({ engine: { store, venue, clock, wake } });

  mockGateGet('/rule/symbols', { body: simRules() });
  mockGateGet('/accounts', { fixture: 'account.json' });
  const cap = (symbol: string) => ({ symbol, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] });
  gate().get('/api/v4/crossex/rule/risk_limits').query(true).times(10).reply(200, [cap(A_CONTRACT), cap(B_CONTRACT)]);
  gate().get('/api/v4/crossex/positions').query(true).times(10).reply(200, []);
  gate().get('/api/v4/crossex/open_orders').query(true).times(10).reply(200, []);

  const created = await app.inject({
    method: 'POST',
    url: '/api/deals',
    headers: HOST,
    payload: {
      purpose: 'boros-strategy',
      boros: { base: 'ETH', venues: ['BINANCE', 'OKX'] },
      id: 'deal-nb-01',
      a: { symbol: A_CONTRACT, side: 'BUY' },
      b: { symbol: B_CONTRACT, side: 'SELL' },
      qty: '0.152',
      execution: 'maker',
      entryFloorBp: '-100000',
      price: '2500',
      pricePolicy: 'best',
      timeoutSec: 300,
    },
  });
  expect(created.statusCode, created.body).toBe(202);
  return {
    app,
    store,
    venue,
    clock,
    loop: { store, venue, clock, wakeOnMakerQuote },
    wakeOnMakerQuote,
    wake,
    id: 'deal-nb-01',
  };
}

async function listDealsPause(id: string) {
  const res = await app.inject({ method: 'GET', url: '/api/deals', headers: HOST });
  expect(res.statusCode).toBe(200);
  const view = res.json().data.find((d: { pair: { id: string } }) => d.pair.id === id);
  return view.progress.pause;
}

describe('non-blocking maker best-quote API views and commands', () => {
  it('reports pause=null while healthy bestQuote is in flight, book-unavailable once hung past 30s or null, and clears on valid receipt', async () => {
    const w = await setupBestDeal();
    await tickPair(w.loop, w.id);
    expect(await listDealsPause(w.id)).toBeNull();

    const hanging = deferred<string | null>();
    const bestSpy = vi.spyOn(w.venue, 'bestQuote').mockReturnValueOnce(hanging.promise);
    const requestStart = w.clock.now();
    expect(await tickPair(w.loop, w.id)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });
    expect(await listDealsPause(w.id)).toBeNull();

    w.clock.advance(TUNING.BOOK_OUTAGE_CANCEL_MS);
    expect(await tickPair(w.loop, w.id)).toMatchObject({ type: 'cancel' });
    expect(await listDealsPause(w.id)).toEqual({ kind: 'book-unavailable', since: requestStart });

    hanging.resolve('2500');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(w.wakeOnMakerQuote).not.toHaveBeenCalled();

    // A null receipt also surfaces book-unavailable with since=requestStart; fresh valid quote clears it.
    bestSpy.mockResolvedValueOnce(null);
    expect(await tickPair(w.loop, w.id)).toMatchObject({ type: 'idle' });
    expect(await listDealsPause(w.id)).toEqual({ kind: 'book-unavailable', since: requestStart });

    bestSpy.mockResolvedValueOnce('2499.9');
    expect(await tickPair(w.loop, w.id)).toMatchObject({ type: 'place', leg: 'A', price: '2499.9' });
    expect(await listDealsPause(w.id)).toBeNull();
  });

  it.each(['stop', 'convert'] as const)(
    'POST /api/deals/:id/%s while bestQuote is in flight discards the pending read without waking or placing',
    async (action) => {
      const w = await setupBestDeal();
      await tickPair(w.loop, w.id);
      const maker = w.venue.liveOrder(A_CONTRACT)!;

      const d1 = deferred<string | null>();
      vi.spyOn(w.venue, 'bestQuote').mockReturnValueOnce(d1.promise).mockResolvedValue('2505');
      expect(await tickPair(w.loop, w.id)).toMatchObject({ type: 'idle', reason: 'waiting for maker book' });

      w.wake.mockClear();
      const res = await app.inject({ method: 'POST', url: `/api/deals/${w.id}/${action}`, headers: HOST });
      expect(res.statusCode, res.body).toBe(200);
      expect(w.wake).toHaveBeenCalledTimes(1);

      d1.resolve('2505');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(w.wakeOnMakerQuote).not.toHaveBeenCalled();

      expect(await tickPair(w.loop, w.id)).toMatchObject({ type: 'cancel', order: { clientId: maker.clientText } });
      expect(w.venue.createCalls).toHaveLength(1);
    },
  );
});
