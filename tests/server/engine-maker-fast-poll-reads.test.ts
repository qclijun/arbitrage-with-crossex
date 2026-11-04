import nock from 'nock';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { makeClients } from '../../src/core/clients';
import { EngineTransport } from '../../src/core/engine-transport';
import { startLoop } from '../../src/engine/loop';
import { gateVenue } from '../../src/engine/venueGate';
import { mkWorld } from '../unit/engine-sim';
import { gate, orderBody, TEST_KEY, TEST_SECRET } from './helpers/gate-nock';

// D must not raise public book reads: the real adapter's 1s price cache bounds
// them however short the loop interval gets. Signed order reads do rise.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); nock.cleanAll(); });

async function readsOver5s(makerFastPoll: boolean, pool: boolean) {
  const w = mkWorld({ pricePolicy: 'best', deadlineInMs: null });
  const clients = makeClients({ key: TEST_KEY, secret: TEST_SECRET });
  const owner = new EngineTransport(() => clients);
  if (pool) owner.configure({ maxSockets: 1 });
  const reads = { public: 0, signed: 0 };
  gate().post('/api/v4/crossex/orders').reply(200, { order_id: 'maker' });
  gate().get('/api/v4/crossex/orders/maker').query(true).reply(() => {
    reads.signed++;
    return [200, orderBody({ order_id: 'maker', executed_qty: '0', state: 'NEW' })];
  }).persist();
  nock('https://api.hyperliquid.xyz').post('/info').reply(() => {
    reads.public++;
    return [200, { levels: [[{ px: '2499', sz: '10', n: 1 }], [{ px: '2501', sz: '10', n: 1 }]] }];
  }).persist();
  nock('https://www.okx.com').get('/api/v5/public/instruments').query(true)
    .reply(200, { data: [{ ctVal: '0.1' }] }).persist();
  nock('https://www.okx.com').get('/api/v5/market/books').query(true).reply(() => {
    reads.public++;
    return [200, { data: [{ bids: [['2499', '10', '0', '1']], asks: [['2501', '10', '0', '1']] }] }];
  }).persist();
  const abort = new AbortController();
  startLoop({ ...w.deps, venue: gateVenue(() => clients, fn => owner.use(fn)), clock: { now: () => Date.now() },
    makerFastPoll }, { signal: abort.signal });
  try {
    // Virtual time in 10ms steps; real event-loop turns let nock's HTTP replies land.
    for (let t = 0; t < 5_000; t += 10) {
      await vi.advanceTimersByTimeAsync(10);
      for (let i = 0; i < 50; i++) { await vi.advanceTimersByTimeAsync(0); await new Promise(r => setImmediate(r)); }
    }
    expect(w.store.listOrders(w.pairId).find(o => o.kind === 'maker')?.state).toBe('OPEN');
    return reads;
  } finally { abort.abort(); nock.cleanAll(); await owner.close(); w.store.close(); }
}

it.each([false, true])('fast poll keeps public book reads within the 1s cache (signed pool %s)', async (pool) => {
  const off = await readsOver5s(false, pool);
  const on = await readsOver5s(true, pool);
  expect(on.signed).toBeGreaterThan(2 * off.signed); // the interval really shortened
  expect(on.public).toBeGreaterThan(0);
  expect(on.public).toBeLessThanOrEqual(off.public + 1);
});
