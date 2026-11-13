import { afterEach, expect, it } from 'vitest';
import { confirm, fundingWorld, type FundingWorld } from '../helpers/funding-intent-fixture';
import { WINDOW_MINUTES, type BookSample } from '../../src/server/funding/book-samples/median';
import type { Level } from '../../src/core/funding/scenario';

let w: FundingWorld;
afterEach(async () => { await w?.app.close(); });

// The default request: a BINANCE long maker resting at its bid, hedged by selling OKX's bid.
// The fixture's live books put that entry at (2501.9 - 2499.9) / 2501.9 = 7.99 bp.
const PREVIEW_BP = '7.993924617290858947';

/** A whole week in which the maker bid sits `bp` below the hedge bid of 2500. */
function samples(bp: number) {
  const makerBid = String(2500 - (2500 * bp) / 10_000);
  const books: Record<string, { bids: Level[]; asks: Level[] }> = {
    BINANCE: { bids: [[makerBid, '10']], asks: [['2600', '10']] },
    OKX: { bids: [['2500', '10']], asks: [['2600', '10']] },
  };
  return {
    read: (venue: string, base: string, since: number): BookSample[] => (base !== 'ETH' || !books[venue] ? []
      : Array.from({ length: WINDOW_MINUTES }, (_, i) => ({ minute: since + 1 + i, ...books[venue]! }))),
    earliest: (venue: string) => (books[venue] ? 0 : null),
  };
}

it('defaults the floor 2 bp below the week\'s median when the preview sits below it', async () => {
  w = fundingWorld({ bookSamples: samples(10) });
  const { body } = await w.preview();
  expect(body.data.content.entrySpreadBp).toBe(PREVIEW_BP);
  expect(body.data.content.entryMedian).toEqual({ status: 'known', medianBp: '10', coverage: 1 });
  expect(body.data.content.entryFloorBp).toBe('8');
});

it('keeps the floor 2 bp below the preview when the preview beats the median', async () => {
  w = fundingWorld({ bookSamples: samples(2) });
  const { body } = await w.preview();
  expect(body.data.content.entryMedian).toMatchObject({ status: 'known', medianBp: '2' });
  expect(body.data.content.entryFloorBp).toBe('5.99');
});

it('falls back to the preview without a week of samples, or without a sample store', async () => {
  w = fundingWorld({ bookSamples: { read: () => [], earliest: () => null } });
  let { body } = await w.preview();
  expect(body.data.content.entryMedian).toEqual({ status: 'none', reason: 'short-history', coverage: 0 });
  expect(body.data.content.entryFloorBp).toBe('5.99');
  await w.app.close();
  w = fundingWorld();
  ({ body } = await w.preview());
  expect(body.data.content.entryMedian).toEqual({ status: 'none', reason: 'unavailable', coverage: null });
  expect(body.data.content.entryFloorBp).toBe('5.99');
});

it('falls back, and still previews, when the sample store cannot be read', async () => {
  w = fundingWorld({ bookSamples: { read: () => { throw new Error('database is locked'); }, earliest: () => 0 } });
  const preview = await w.preview();
  expect(preview.status).toBe(200);
  expect(preview.body.data.content.entryMedian).toEqual({ status: 'none', reason: 'unavailable', coverage: null });
  expect(preview.body.data.content.entryFloorBp).toBe('5.99');
});

it('accepts the confirmed floor after the median moved, and keeps a manual floor over the median', async () => {
  let current = samples(10);
  w = fundingWorld({ bookSamples: { read: (...a) => current.read(...a), earliest: (v) => current.earliest(v) } });
  // Preview in a minute's last second and confirm in the next, so the confirm reads a new week.
  w.clock.t = Math.ceil(w.clock.t / 60_000) * 60_000 + 59_000;
  const preview = await w.preview();
  current = samples(30);
  w.clock.t += 2_000;
  const accepted = await w.accept(confirm(preview));
  expect(accepted.body.error?.label ?? accepted.status).toBe(202);
  expect(w.store.getPair('fi-intent-001')?.entryFloorBp).toBe('8');
  const manual = await w.preview({ entryFloorBp: '-3' });
  expect(manual.body.data.content.entryFloorBp).toBe('-3');
});

it('reads a pair\'s week once per minute however often it previews', async () => {
  let reads = 0;
  const week = samples(10);
  w = fundingWorld({ bookSamples: { read: (...a) => { reads++; return week.read(...a); }, earliest: week.earliest } });
  await w.preview();
  await w.preview({ quantity: '0.2' });
  expect(reads).toBe(2); // maker and hedge, once
  w.clock.t += 60_000;
  await w.preview();
  expect(reads).toBe(4);
});
