import type { CrossexInterestRate } from 'gate-api';
import { afterEach, describe, expect, it } from 'vitest';
import { confirm, fundingWorld, LONG_SYMBOL, SHORT_SYMBOL, type FundingWorld } from '../helpers/funding-intent-fixture';

let w: FundingWorld;
afterEach(async () => { await w?.app.close(); });

function setup(hourly: string) {
  w = fundingWorld();
  w.state.account.assets = [{ coin: 'USDT', liability: '1000', exchangeType: 'CROSSEX' }];
  w.state.interest = [{ coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: hourly, time: '0' }];
}

describe('informational borrow pricing at admission', () => {
  it.each([
    ['preview', 'resolve'], ['preview', 'reject'], ['accept', 'resolve'], ['accept', 'reject'],
  ])('%s finishes before an optional rate read can %s after the execution deadline', async (operation, outcome) => {
    setup('0.000001');
    const preview = operation === 'accept' ? await w.preview() : null;
    let settle!: () => void;
    let settled = false;
    w.reads.interestRates = () => new Promise<CrossexInterestRate[]>((resolve, reject) => {
      settle = () => {
        settled = true;
        if (outcome === 'resolve') resolve(w.state.interest as CrossexInterestRate[]);
        else reject(new Error('interest rate timeout'));
      };
    });
    // Only the optional request exceeds 10 s. Required reads are immediately ready.
    const timer = setTimeout(() => { w.clock.advance(10_001); settle(); }, 100);
    try {
      const res = operation === 'accept' ? await w.accept(confirm(preview!)) : await w.preview();
      expect(res.status).toBe(operation === 'accept' ? 202 : 200);
      expect(settled).toBe(false);
      if (operation === 'preview') {
        expect(res.body.data.blockers).toEqual([]);
        expect(res.body.data.content).toMatchObject({ borrow: 'unknown', amounts: { daily: null, normalHold: null } });
      } else expect(w.store.getPair('fi-intent-001')).toBeDefined();
      expect(w.venue.createCalls).toEqual([]);
      const content = JSON.stringify(res.body.data.content);
      settle();
      await Promise.resolve();
      expect(JSON.stringify(res.body.data.content)).toBe(content);
    } finally {
      clearTimeout(timer);
      settle();
    }
  });

  it.each([
    { before: '0.000001', after: '0.000004', negative: false },
    { before: '0.000004', after: '0.000001', negative: true },
  ])('accepts known borrow repricing from $before to $after across zero', async ({ before, after, negative }) => {
    setup(before);
    const preview = await w.preview();
    expect(preview.body.data.content.borrow).toBe('known:USDT');
    expect(preview.body.data.content.warnings.includes('scenario-borrow-not-positive')).toBe(negative);
    w.state.interest = [{ coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: after, time: '0' }];
    const repriced = await w.preview();
    expect(repriced.body.data.content.borrow).toBe('known:USDT');
    expect(repriced.body.data.content.warnings.includes('scenario-borrow-not-positive')).toBe(!negative);
    expect((await w.accept(confirm(preview))).status).toBe(202);
    expect(w.venue.createCalls).toEqual([]);
  });

  it('still requires confirmation when an execution warning changes alongside borrow repricing', async () => {
    setup('0.000001');
    const preview = await w.preview();
    w.state.interest = [{ coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: '0.000004', time: '0' }];
    w.state.leverage[LONG_SYMBOL] = '5';
    const res = await w.accept(confirm(preview));
    expect(res.status).toBe(409);
    expect(res.body.error.label).toBe('preview-changed');
    expect(w.store.listPairs()).toEqual([]);
    expect(w.venue.createCalls).toEqual([]);
  });

  it('does not extend the required execution evidence deadline when interest is unavailable', async () => {
    setup('0.000001');
    const preview = await w.preview();
    w.state.fail.add('interest');
    w.state.readMs = 10_000;
    const res = await w.accept(confirm(preview));
    expect(res.status).toBe(409);
    expect(res.body.error.label).toBe('preview-expired');
    expect(w.store.listPairs()).toEqual([]);
    expect(w.venue.createCalls).toEqual([]);
  });

  it('still requires confirmation when trading costs turn negative while borrow rates also change', async () => {
    setup('0.000001');
    const preview = await w.preview();
    w.state.interest = [{ coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: '0.000004', time: '0' }];
    w.state.books[SHORT_SYMBOL] = { book: { bids: [[2400, 10]], asks: [[2604, 10]], ts: 0 }, failure: null };
    const res = await w.accept(confirm(preview));
    expect(res.status).toBe(409);
    expect(res.body.error.label).toBe('preview-changed');
    expect(res.body.preview.content.warnings).toContain('scenario-not-positive');
    expect(w.store.listPairs()).toEqual([]);
    expect(w.venue.createCalls).toEqual([]);
  });
});
