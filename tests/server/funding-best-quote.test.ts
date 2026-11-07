/** Funding two-leg deals quote at the same-side best: blank price follows the book,
 * a typed price stays put, and a re-peg without a price returns to the best. */
import { afterEach, expect, it } from 'vitest';
import { confirm, fundingWorld, LONG_SYMBOL, type FundingWorld } from '../helpers/funding-intent-fixture';
import { HOST } from './helpers/gate-nock';

let w: FundingWorld;
afterEach(async () => { await w?.app.close(); });

const repeg = (payload: object) =>
  w.app.inject({ method: 'POST', url: '/api/deals/fi-intent-001/repeg', headers: HOST, payload });

it('quotes at the best and follows it when no maker price is typed', async () => {
  w = fundingWorld();
  const preview = await w.preview({ timeoutSec: undefined });
  expect(preview.body.data.content).toMatchObject({ makerPricing: 'best', timeoutSec: 1_800 });
  const res = await w.accept(confirm(preview));
  expect(res.body.error?.label ?? res.status).toBe(202);
  const pair = w.store.getPair('fi-intent-001')!;
  expect(pair).toMatchObject({ pricePolicy: 'best', autoPricePolicy: 'best', limitPrice: '2499.9' });
  expect(pair.deadlineAt).toBe(res.body.data.acceptedAt + 1_800_000);
});

it('keeps a typed maker price fixed, and a re-peg returns to the same-side best, not one spread behind', async () => {
  w = fundingWorld();
  const preview = await w.preview({ makerPrice: '2499.5' });
  expect(preview.body.data.content.makerPricing).toBe('fixed');
  expect((await w.accept(confirm(preview))).status).toBe(202);
  expect(w.store.getPair('fi-intent-001')).toMatchObject({ pricePolicy: 'fixed', autoPricePolicy: 'best', limitPrice: '2499.5' });

  w.venue.books.set(LONG_SYMBOL, { bid: '2499.7', ask: '2500.3' });
  const res = await repeg({});
  expect(res.statusCode).toBe(200);
  expect(w.venue.bestQuoteCalls).toEqual([LONG_SYMBOL]);
  expect(w.store.getPair('fi-intent-001')).toMatchObject({ pricePolicy: 'best', limitPrice: '2499.7' });
});

it('keeps best quoting on the new preview a changed confirmation answers with', async () => {
  w = fundingWorld();
  const preview = await w.preview();
  w.state.fees[1].futureTakerFee = '0.0006';
  const res = await w.accept(confirm(preview));
  expect(res.body.error.label).toBe('preview-changed');
  expect(res.body.preview.content.makerPricing).toBe('best');
  expect((await w.accept(confirm({ body: { data: res.body.preview } }, 'intent-002'))).status).toBe(202);
  expect(w.store.getPair('fi-intent-002')).toMatchObject({ pricePolicy: 'best', autoPricePolicy: 'best' });
});
