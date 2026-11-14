import { afterEach, describe, expect, it } from 'vitest';
import { confirm, fundingWorld, LONG_SYMBOL, SHORT_SYMBOL, type FundingWorld } from '../helpers/funding-intent-fixture';

let w: FundingWorld;
afterEach(async () => { await w?.app.close(); });

function setup() {
  w = fundingWorld();
  w.state.account.assets = [{ coin: 'USDT', liability: '1000', exchangeType: 'CROSSEX' }];
}

describe('existing account debt at preview and admission', () => {
  it('leaves the pair\'s net funding to the pair: opening borrows nothing', async () => {
    setup();
    const debt = (await w.preview()).body.data;
    w.state.account.assets = [];
    const clean = (await w.preview()).body.data;
    expect(debt.content.amounts).toEqual(clean.content.amounts);
    expect(debt.content.amounts.daily).not.toBeNull();
    expect(debt.scenario.carry.amount).toMatchObject({ status: 'known', value: '0' });
  });

  it('still requires confirmation when an execution warning changes', async () => {
    setup();
    const preview = await w.preview();
    w.state.leverage[LONG_SYMBOL] = '5';
    const res = await w.accept(confirm(preview));
    expect(res.status).toBe(409);
    expect(res.body.error.label).toBe('preview-changed');
    expect(w.store.listPairs()).toEqual([]);
    expect(w.venue.createCalls).toEqual([]);
  });

  it('still requires confirmation when trading costs turn negative', async () => {
    setup();
    const preview = await w.preview();
    w.state.books[SHORT_SYMBOL] = { book: { bids: [[2400, 10]], asks: [[2604, 10]], ts: 0 }, failure: null };
    const res = await w.accept(confirm(preview));
    expect(res.status).toBe(409);
    expect(res.body.error.label).toBe('preview-changed');
    expect(res.body.preview.content.warnings).toContain('scenario-not-positive');
    expect(w.store.listPairs()).toEqual([]);
    expect(w.venue.createCalls).toEqual([]);
  });
});
