import { afterEach, expect, it, vi } from 'vitest';
import { HEDGE_BOOK_RETRY_REASON, WAITING_HEDGE_BOOK_REASON } from '../../src/engine/decide-context';
import { tickPair } from '../../src/engine/loop';
import type { VenuePort } from '../../src/engine/types';
import { createVenuePriceCache } from '../../src/engine/venue-price-cache';
import { A_CONTRACT, B_CONTRACT, mkWorld, type World } from './engine-sim';

const worlds: World[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const w of worlds.splice(0)) w.store.close();
});

function setup(side: 'SELL' | 'BUY' = 'SELL', floor = '6', maker = '1000.7') {
  const w = mkWorld({ pricePolicy: 'best', a: { side }, b: { side: side === 'SELL' ? 'BUY' : 'SELL' } });
  worlds.push(w);
  w.store.updatePair(w.pairId, { entryFloorBp: floor });
  w.venue.bestA = maker;
  w.venue.books.set(B_CONTRACT, side === 'SELL'
    ? { bid: '999.99', ask: '1000' } : { bid: '1000', ask: '1000.01' });
  const tick = (ms = 0) => {
    w.clock.advance(ms);
    return tickPair(w.deps, w.pairId);
  };
  const rest = async () => {
    expect(await tick()).toMatchObject({ type: 'place' });
    expect(await tick(300)).toMatchObject({ reason: 'maker resting' });
    return w.venue.liveOrder(A_CONTRACT)!.clientText;
  };
  return { ...w, tick, rest };
}

// Synthetic sustained moves inside two observed last-quote-to-fill gaps.
// The real intervening book is unknown. Include the venue's 1 s price memo.
it.each([
  { gap: 1372, breach: 300, cancel: 600 },
  { gap: 2254, breach: 1500, cancel: 1800 },
])('cancels on a visible floor breach before a possible fill at $gap ms', async ({ gap, breach, cancel }) => {
  const w = setup();
  vi.spyOn(Date, 'now').mockImplementation(() => w.clock.now());
  const cache = createVenuePriceCache();
  const direct = w.venue.takerQuote.bind(w.venue);
  const venue: VenuePort = w.venue;
  venue.takerQuote = (contract, side, qty, evidence, fresh) =>
    cache(`depth:${contract}:${side}:${qty}`, contract, () => direct(contract, side, qty), evidence, { fresh });
  await w.rest();
  let cancelledAt: number | undefined;
  for (let ms = 300; ms < gap; ms += 300) {
    if (ms === breach) w.venue.books.set(B_CONTRACT, { bid: '1000.29', ask: '1000.3' });
    const action = await w.tick(300);
    if (action.type === 'cancel') {
      expect(action.reprice).toBe('entry-floor');
      cancelledAt = ms;
      break;
    }
  }
  expect(cancelledAt).toBe(cancel);
  expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();
});

it('checks at 500 ms on the inclusive 2 bp boundary, then slows down when the resting BUY improves', async () => {
  const w = setup('BUY', '-3', '1000.1'); // -1 bp against the hedge bid
  await w.rest();
  const depth = vi.spyOn(w.venue, 'takerQuote');
  w.venue.books.set(B_CONTRACT, { bid: '1001', ask: '1001.1' });
  await w.tick(499);
  expect(depth).not.toHaveBeenCalled();
  expect(await w.tick(1)).toMatchObject({ reason: 'maker resting' });
  expect(depth).toHaveBeenCalledTimes(1);
  await w.tick(2499);
  expect(depth).toHaveBeenCalledTimes(1);
  await w.tick(1);
  expect(depth).toHaveBeenCalledTimes(2);
});

it('hedges a partial fill without waiting for the fast refresh and discards the old depth', async () => {
  const w = setup();
  const id = await w.rest();
  let release!: (price: string) => void;
  const depth = vi.spyOn(w.venue, 'takerQuote').mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  expect(await w.tick(500)).toMatchObject({ reason: WAITING_HEDGE_BOOK_REASON });
  expect(await w.tick(150)).toMatchObject({ reason: WAITING_HEDGE_BOOK_REASON });
  expect(depth).toHaveBeenCalledTimes(1);
  w.venue.fill(id, '0.05');
  expect(await w.tick(150)).toMatchObject({ type: 'place', leg: 'B', qty: '0.05' });
  release('1001'); // unsafe only for the old, larger size
  expect(await w.tick(150)).toMatchObject({ reason: 'maker resting' });
  expect(depth.mock.calls.at(-1)?.[2]).toBe('0.102');
});

it('still hedges exactly the fill racing a near-floor cancellation', async () => {
  const w = setup();
  await w.rest();
  w.venue.books.set(B_CONTRACT, { bid: '1000.29', ask: '1000.3' });
  w.venue.nextCancelRace.push(0.5);
  expect(await w.tick(500)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
  expect(await w.tick(150)).toMatchObject({ type: 'place', leg: 'B', qty: '0.076' });
  await w.tick(150);
  expect([...w.venue.orders.values()].filter(o => o.contract === B_CONTRACT)).toHaveLength(1);
});

it('keeps the 429 backoff and failure limit on near-floor refreshes', async () => {
  const w = setup();
  await w.rest();
  w.venue.books.delete(B_CONTRACT);
  Object.assign(w.venue, { entryQuoteFailure: () => ({ category: 'http', stage: 'book', httpStatus: 429 }) });
  const depth = vi.spyOn(w.venue, 'takerQuote');
  for (let count = 1; count <= 2; ++count) {
    expect(await w.tick(count === 1 ? 500 : 1)).toMatchObject({ reason: HEDGE_BOOK_RETRY_REASON });
    expect(await w.tick(499)).toMatchObject({ reason: HEDGE_BOOK_RETRY_REASON });
    expect(depth).toHaveBeenCalledTimes(count);
  }
  expect(await w.tick(1)).toMatchObject({ type: 'cancel', reprice: 'entry-floor' });
  expect(depth).toHaveBeenCalledTimes(3);
});
