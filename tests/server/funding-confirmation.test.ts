/** Confirmation binds order terms; live market estimates are rechecked, not frozen. */
import { afterEach, expect, it } from 'vitest';
import { confirm, fundingWorld, LONG_SYMBOL, SHORT_SYMBOL, type FundingWorld } from '../helpers/funding-intent-fixture';

let w: FundingWorld;
afterEach(async () => { await w?.app.close(); });

it.each([
  { makerLeg: 'long' as const, move: 'across', bid: 2499.7, ask: 2499.9, expectedBest: '2499.7' },
  { makerLeg: 'short' as const, move: 'across', bid: 2502.1, ask: 2502.3, expectedBest: '2502.3' },
  { makerLeg: 'long' as const, move: 'away', bid: 2500.0, ask: 2500.2, expectedBest: '2500' },
  { makerLeg: 'short' as const, move: 'away', bid: 2501.7, ask: 2501.9, expectedBest: '2501.9' },
])('re-checks a best $makerLeg maker preview at the fresh best when the book moves $move before acceptance', async ({
  makerLeg, bid, ask, expectedBest,
}) => {
  w = fundingWorld();
  const preview = await w.preview({ makerLeg });
  const symbol = makerLeg === 'long' ? LONG_SYMBOL : SHORT_SYMBOL;
  w.state.books[symbol] = { book: { bids: [[bid, 10]], asks: [[ask, 10]], ts: 0 }, failure: null };
  const res = await w.accept(confirm(preview));
  expect(res.body.error?.label ?? res.status).toBe(202);
  expect(w.store.getPair('fi-intent-001')).toMatchObject({ limitPrice: expectedBest, pricePolicy: 'best', targetQty: '0.15' });
  expect(res.body.data.content).toEqual(preview.body.data.content);
  expect(w.reads.calls).toBe(2);
  expect(w.venue.createCalls).toEqual([]);
});

// Guard, not a regression test for the fresh-best re-check: a typed price never follows the book.
it.each([
  { makerLeg: 'long' as const, makerPrice: '2499.9', bid: 2499.7, ask: 2499.9 },
  { makerLeg: 'short' as const, makerPrice: '2502.1', bid: 2502.1, ask: 2502.3 },
])('still refuses a fixed $makerLeg maker confirmation when the fresh book crosses the typed price', async ({
  makerLeg, makerPrice, bid, ask,
}) => {
  w = fundingWorld();
  const preview = await w.preview({ makerLeg, makerPrice });
  expect(preview.body.data.content.makerPricing).toBe('fixed');
  const symbol = makerLeg === 'long' ? LONG_SYMBOL : SHORT_SYMBOL;
  w.state.books[symbol] = { book: { bids: [[bid, 10]], asks: [[ask, 10]], ts: 0 }, failure: null };
  const res = await w.accept(confirm(preview));
  expect(res.status).toBe(409);
  expect(res.body.error.label).toBe('admission-refused');
  expect(res.body.preview.previewId).toBeNull();
  expect(res.body.preview.blockers).toContainEqual({
    code: 'scenario-unknown',
    message: `${makerLeg}:open:maker-price-crosses-book`,
  });
  expect(w.store.listPairs()).toEqual([]);
  expect(w.venue.createCalls).toEqual([]);
});

it.each([
  { name: 'margin', bid: 2502.9, ask: 2503.1 },
  { name: 'cost', bid: 2501.5, ask: 2502.5 },
])('accepts a fixed-price confirmation when only live $name estimates move', async ({ name, bid, ask }) => {
  w = fundingWorld();
  const preview = await w.preview({ makerPrice: '2499.9' });
  w.state.books[SHORT_SYMBOL] = { book: { bids: [[bid, 10]], asks: [[ask, 10]], ts: 0 }, failure: null };
  const live = await w.preview({ makerPrice: '2499.9' });
  if (name === 'margin') expect(live.body.data.content.legs.short.margin).not.toBe(preview.body.data.content.legs.short.margin);
  else expect(live.body.data.content.amounts).not.toEqual(preview.body.data.content.amounts);
  const res = await w.accept(confirm(preview));
  expect(res.body.error?.label ?? res.status).toBe(202);
  expect(w.store.getPair('fi-intent-001')).toMatchObject({ limitPrice: '2499.9', targetQty: '0.15' });
  expect(w.reads.calls).toBe(3);
});

it('still refuses a newly unaffordable book even when the confirmed price stays fixed', async () => {
  w = fundingWorld();
  const preview = await w.preview();
  w.state.account.availableMargin = '201';
  w.state.books[SHORT_SYMBOL] = { book: { bids: [[2999.9, 10]], asks: [[3000.1, 10]], ts: 0 }, failure: null };
  const res = await w.accept(confirm(preview));
  expect(res.body.error.label).toBe('admission-refused');
  expect(res.body.preview.blockers).toContainEqual(expect.objectContaining({ code: 'margin-insufficient' }));
  expect(w.store.listPairs()).toEqual([]);
  expect(w.venue.createCalls).toEqual([]);
});

it('still requires a new confirmation when fresh rules change the executable quantity', async () => {
  w = fundingWorld();
  const preview = await w.preview();
  w.state.rules.find((r) => r.symbol === SHORT_SYMBOL)!.lotSize = '0.02';
  const res = await w.accept(confirm(preview));
  expect(res.body.error.label).toBe('preview-changed');
  expect(res.body.preview.content.quantity).toBe('0.14');
  expect(w.store.listPairs()).toEqual([]);
});

it('still requires confirmation when fresh costs turn the holding scenario negative', async () => {
  w = fundingWorld();
  const preview = await w.preview();
  expect(preview.body.data.content.warnings).not.toContain('scenario-not-positive');
  w.state.books[SHORT_SYMBOL] = { book: { bids: [[2400, 10]], asks: [[2604, 10]], ts: 0 }, failure: null };
  const res = await w.accept(confirm(preview));
  expect(res.body.error.label).toBe('preview-changed');
  expect(res.body.preview.content.warnings).toContain('scenario-not-positive');
  expect(w.store.listPairs()).toEqual([]);
});

// Estimates (warnings included) ignore the entry price, so the confirmed floor is what pauses a worse best.
it('accepts a best maker quote that moved against the entry but keeps the confirmed floor', async () => {
  w = fundingWorld();
  const preview = await w.preview();
  expect(preview.body.data.content.makerPricing).toBe('best');
  w.state.books[LONG_SYMBOL] = { book: { bids: [[2540, 10]], asks: [[2540.2, 10]], ts: 0 }, failure: null };
  const res = await w.accept(confirm(preview));
  expect(res.body.error?.label ?? res.status).toBe(202);
  expect(w.store.getPair('fi-intent-001')).toMatchObject({
    limitPrice: '2540', pricePolicy: 'best', entryFloorBp: preview.body.data.content.entryFloorBp,
  });
  expect(w.venue.createCalls).toEqual([]);
});
