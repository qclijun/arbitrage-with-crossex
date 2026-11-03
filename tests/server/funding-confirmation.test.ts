/** Confirmation binds order terms; live market estimates are rechecked, not frozen. */
import { afterEach, expect, it } from 'vitest';
import { confirm, fundingWorld, LONG_SYMBOL, SHORT_SYMBOL, type FundingWorld } from '../helpers/funding-intent-fixture';

let w: FundingWorld;
afterEach(async () => { await w?.app.close(); });

it.each(['long', 'short'] as const)('keeps the previewed best %s maker price when the book moves before acceptance', async (makerLeg) => {
  w = fundingWorld();
  const preview = await w.preview({ makerLeg });
  const price = preview.body.data.content.makerPrice;
  const symbol = makerLeg === 'long' ? LONG_SYMBOL : SHORT_SYMBOL;
  const mid = makerLeg === 'long' ? 2500.1 : 2502.1;
  w.state.books[symbol] = { book: { bids: [[mid - 0.1, 10]], asks: [[mid + 0.1, 10]], ts: 0 }, failure: null };
  const res = await w.accept(confirm(preview));
  expect(res.body.error?.label ?? res.status).toBe(202);
  expect(w.store.getPair('fi-intent-001')).toMatchObject({ limitPrice: price, pricePolicy: 'fixed', targetQty: '0.15' });
  expect(res.body.data.content).toEqual(preview.body.data.content);
  expect(w.reads.calls).toBe(2);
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
