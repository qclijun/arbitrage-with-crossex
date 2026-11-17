import { afterEach, expect, it } from 'vitest';
import { confirm, fundingWorld, SHORT_SYMBOL, type FundingWorld } from '../helpers/funding-intent-fixture';
import { defaultEntryFloorBp } from '../../src/server/funding/entry-floor';

let w: FundingWorld;
afterEach(async () => { await w?.app.close(); });

it.each([['+1', '1'], ['.5', '0.5'], ['1.', '1']])('normalizes preview floor %s before confirmation and persistence', async (entryFloorBp, expected) => {
  w = fundingWorld();
  const preview = await w.preview({ entryFloorBp });
  expect(preview.status).toBe(200);
  expect(preview.body.data.content.entryFloorBp).toBe(expected);
  expect((await w.accept(confirm(preview))).status).toBe(202);
  expect(w.store.getPair('fi-intent-001')?.entryFloorBp).toBe(expected);
});

it('previews the full hedge depth basis and defaults the floor two bp below it', async () => {
  w = fundingWorld();
  w.state.books[SHORT_SYMBOL] = { book: { bids: [[2500, 0.05], [2485, 0.1]], asks: [[2503, 10]], ts: 0 }, failure: null };
  const { body } = await w.preview({ quantity: '0.15', makerPrice: '2480' });
  expect(body.data.content.entrySpreadBp).toBe('40.160642570281124498');
  expect(body.data.content.entryFloorBp).toBe('38.16');
});

it('binds signed floors to the hash, rejects an old hash and persists the confirmed floor', async () => {
  w = fundingWorld();
  const first = await w.preview({ entryFloorBp: '-2.5' });
  const changed = await w.preview({ entryFloorBp: '25' });
  expect(changed.body.data.contentHash).not.toBe(first.body.data.contentHash);
  const mismatch = await w.accept({ ...confirm(changed), contentHash: first.body.data.contentHash });
  expect(mismatch.body.error.label).toBe('preview-mismatch');
  const accepted = await w.accept(confirm(changed));
  expect(accepted.status).toBe(202);
  expect(w.store.getPair('fi-intent-001')?.entryFloorBp).toBe('25');
});

it('accepts a confirmed default floor when only the current basis drops below it', async () => {
  w = fundingWorld();
  const preview = await w.preview();
  w.state.books[SHORT_SYMBOL] = { book: { bids: [[2497, 10]], asks: [[2503, 10]], ts: 0 }, failure: null };
  const accepted = await w.accept(confirm(preview));
  expect(accepted.body.error?.label ?? accepted.status).toBe(202);
  expect(w.store.getPair('fi-intent-001')?.entryFloorBp).toBe(preview.body.data.content.entryFloorBp);
});

it.each(['NaN', 'Infinity', '', '1e2', 5, null, '0.1234567890123456789'])('refuses non-decimal floor %s', async (entryFloorBp) => {
  w = fundingWorld();
  expect((await w.preview({ entryFloorBp })).status).toBe(400);
});

it('leaves at least 3 hedge-leg ticks of buffer when 3 ticks exceed 2 bp', () => {
  // DOGE-like hedge leg: price 0.05918, tick 0.00001 -> 1 tick = 1.68976 bp, 3 ticks = 5.06928 bp > 2 bp.
  expect(defaultEntryFloorBp('-0.68', '-0.17', { tick: '0.00001', price: '0.05918' })).toBe('-5.24');
  // ETH-like hedge leg: price 2500, tick 0.01 -> 3 ticks = 0.12 bp < 2 bp -> keeps 2 bp offset.
  expect(defaultEntryFloorBp('7.99', '10', { tick: '0.01', price: '2500' })).toBe('8');
});
