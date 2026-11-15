import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { TUNING } from '../../src/engine/types';
import { A_CONTRACT, B_CONTRACT, assertInvariants, mkWorld, type World } from './engine-sim';

// Ticket 03 (B): with the switch on, a whole hedge worth >= 2x the hedge-leg
// minNotional at the Maker VWAP is sized without reading the hedge-leg book.
const worlds: World[] = [], dirs: string[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function setup(minNotional: string, opts: { on?: boolean; fast?: boolean; best?: boolean; b?: Record<string, string> } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hedge-lower-bound-'));
  dirs.push(dir);
  const w = mkWorld({ ...(opts.best ? { pricePolicy: 'best' as const } : {}), b: { minNotional, ...opts.b }, storePath: path.join(dir, 'deals.sqlite') });
  worlds.push(w);
  w.deps.hedgeNotionalLowerBound = opts.on ?? true;
  w.deps.skipUnrelatedMakerWait = opts.fast;
  const refReads: string[] = [];
  const refPrice = w.venue.refPrice.bind(w.venue);
  w.venue.refPrice = async (contract, best) => { refReads.push(contract); return refPrice(contract, best); };
  await w.step(); // Maker rests at 2500.
  const maker = w.venue.liveOrder(A_CONTRACT)!;
  const hedges = () => w.store.listOrders(w.pairId).filter(o => o.leg === 'B');
  const hedgeReads = () => refReads.filter(c => c !== A_CONTRACT).length;
  return { w, maker, hedges, hedgeReads };
}

it('hedges at exactly 2x minNotional without reading the hedge book', async () => {
  const { w, maker, hedges, hedgeReads } = await setup('62.5'); // 0.05 x 2500 = 125 = 2 x 62.5
  w.venue.refPrices.delete(B_CONTRACT); // hedge book down
  const operations: unknown[] = [];
  w.deps.evidence = { tick: 1, deal: 'd', observer: { record: (_c: unknown, stage: string, f: { operation?: string }) => {
    if (stage === 'decision') operations.push(f.operation);
  } } } as never;
  w.venue.fill(maker.clientText, '0.05');
  await w.step();
  expect(hedgeReads()).toBe(0);
  expect(hedges()).toMatchObject([{ qty: '0.05', price: null }]);
  expect(operations).toEqual(['hedge-min-notional-lower-bound']);
  assertInvariants(w);
});

it('just below 2x still needs the hedge book and waits while it is down', async () => {
  const { w, maker, hedges, hedgeReads } = await setup('62.51');
  w.venue.refPrices.delete(B_CONTRACT);
  w.venue.fill(maker.clientText, '0.05');
  await w.step();
  expect(hedgeReads()).toBe(1);
  expect(hedges()).toEqual([]);
  w.venue.refPrices.set(B_CONTRACT, '2500');
  w.clock.advance(TUNING.HEDGE_BACKOFF_MS); // the null-ref wall backed the hedge off
  await w.step();
  expect(hedges()).toMatchObject([{ qty: '0.05' }]);
  assertInvariants(w);
});

it('far above the threshold hedges with the book down; switch off keeps waiting on it', async () => {
  for (const [on, fast] of [[true, false], [true, true], [false, false], [false, true]]) {
    const { w, maker, hedges, hedgeReads } = await setup('5', { on, fast });
    w.venue.refPrices.delete(B_CONTRACT);
    w.venue.fill(maker.clientText, '0.0505'); // hedge floored to the 0.001 lot
    await w.step();
    expect([hedgeReads(), hedges().map(o => o.qty)]).toEqual(on ? [0, ['0.05']] : [1, []]);
  }
});

it('needs a Maker fill VWAP', async () => {
  const { w, maker, hedges, hedgeReads } = await setup('5');
  w.venue.refPrices.delete(B_CONTRACT);
  const getOrder = w.venue.getOrder.bind(w.venue);
  w.venue.getOrder = async ref => {
    const r = await getOrder(ref);
    return r.kind === 'found' ? { ...r, snapshot: { ...r.snapshot, avgFillPrice: '0' } } : r;
  };
  w.venue.fill(maker.clientText, '0.05');
  await w.step();
  expect([hedgeReads(), hedges()]).toEqual([1, []]);
});

it('needs the same base on both legs', async () => {
  const { w, maker, hedges, hedgeReads } = await setup('5', { b: { contract: 'OKX_FUTURE_BTC_USDT' } });
  w.venue.fill(maker.clientText, '0.05');
  await w.step();
  expect([hedgeReads(), hedges()]).toEqual([1, []]);
});

it('partial fills: dust below 2x reads the book; the catch-up that clears 2x uses the bound', async () => {
  const { w, maker, hedges, hedgeReads } = await setup('62.5');
  w.venue.fill(maker.clientText, '0.02'); // 50 < 62.5 at the book: unhedgeable dust, maker keeps resting
  await w.step();
  expect([hedgeReads(), hedges()]).toEqual([1, []]);
  w.venue.refPrices.delete(B_CONTRACT);
  w.venue.fill(maker.clientText, '0.03');
  await w.step();
  expect([hedgeReads(), hedges().map(o => o.qty)]).toEqual([1, ['0.05']]);
  assertInvariants(w);
});

it('frozen (hedge in doubt): no hedge book read and no second hedge', async () => {
  const { w, maker, hedges, hedgeReads } = await setup('5');
  w.venue.nextCreate.push('unknown-lost');
  w.venue.fill(maker.clientText, '0.05');
  await w.step();
  expect(hedges()).toMatchObject([{ state: 'PENDING' }]);
  w.venue.fill(maker.clientText, '0.05');
  await w.step();
  expect(hedgeReads()).toBe(0);
  expect(hedges()).toHaveLength(1);
});

it('using the bound neither recovers nor restarts the hedge-price wait', async () => {
  const { w, maker } = await setup('62.5');
  let mono = 0;
  w.deps.waitMonotonicNow = () => mono;
  w.venue.refPrices.delete(B_CONTRACT);
  const cancel = w.venue.cancel.bind(w.venue);
  w.venue.cancel = async ref => { w.venue.fill(maker.clientText, '0.03'); return cancel(ref); }; // fill races the cancel
  w.venue.fill(maker.clientText, '0.02');
  await w.step(); // blocked: 0.02 x 2500 < 2 x 62.5 and no book -> maker canceled
  mono = 40_000;
  await w.step(); // 0.05 x 2500 = 2 x 62.5: bound
  const msgs = w.store.listAlerts().map(a => a.message).filter(m => m.startsWith('hedge price'));
  expect(msgs.some(m => m.includes('recovered'))).toBe(false);
  expect(msgs.find(m => m.startsWith('hedge price unverified'))).toContain('observed wait 40000ms');
});

// 2026-11-15 DOGE open: both switches were on, yet the hedge tick still read the Maker book first (148 ms).
it('with both switches on, a best-quoting deal hedges on the bound without the unrelated Maker book read', async () => {
  const { w, maker, hedges, hedgeReads } = await setup('5', { fast: true, best: true });
  const makerReads = w.venue.bestQuoteCalls.length;
  w.venue.fill(maker.clientText, '0.05');
  await w.step();
  expect(hedges()).toMatchObject([{ qty: '0.05', price: null }]);
  expect(hedgeReads()).toBe(0);
  expect(w.venue.bestQuoteCalls).toHaveLength(makerReads);
  assertInvariants(w);
});
