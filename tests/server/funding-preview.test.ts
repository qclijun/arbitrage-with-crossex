/**
 * POST /api/funding/preview (ticket 12): one fresh read-only evidence round,
 * judged into the exact content a user would confirm. Unknown execution
 * evidence or a failing gate is a named blocker — the preview stays observable but
 * carries no acceptable id — and nothing is written or sent.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { deal, order } from '../helpers/slice-fixture';
import { CROSS_LONG, fundingWorld, LONG_SYMBOL, SHORT_SYMBOL, USDT_LONG, type FundingWorld } from '../helpers/funding-intent-fixture';

let w: FundingWorld;
afterEach(async () => {
  await w?.app.close();
});

const codes = (res: { body: any }) => res.body.data.blockers.map((b: { code: string }) => b.code);

describe('funding preview', () => {
  it('binds the exact candidate and final parameters, valid 60 s after reading, with no side effects', async () => {
    w = fundingWorld();
    w.state.readMs = 6_000;
    const res = await w.preview();
    expect(res.status).toBe(200);
    const { data } = res.body;
    expect(data.blockers).toEqual([]);
    expect(data.previewId).toEqual(expect.any(String));
    expect(data.expiresAt).toBe(data.readAt + 6_000 + 60_000);
    expect(data.expiresAt - w.clock.now()).toBe(60_000);
    expect(data.content).toMatchObject({
      candidateId: JSON.stringify(['ETH', 'OKX', 'ETH-USDT-SWAP', 'BINANCE', 'ETHUSDT']),
      quantityInput: '0.1505', quantity: '0.15', rounding: expect.stringContaining('0.001'),
      makerPrice: '2499.9', timeoutSec: 300, onExpiry: 'convert-to-taker', currency: 'USDT',
      legs: { long: { role: 'maker', side: 'BUY', leverage: '5' }, short: { role: 'hedge', side: 'SELL', leverage: '3' } },
      fees: { short: { maker: '0.0002', taker: '0.0005' }, long: { maker: '0.0001', taker: '0.00045' } },
      fx: 'none', borrow: 'not-applicable',
    });
    // Initial margin per leg: quantity × the leg's mid ÷ its leverage (0.15 × 2502 ÷ 3, 0.15 × 2500 ÷ 5).
    expect([data.content.legs.short.margin, data.content.legs.long.margin]).toEqual(['125.1', '75']);
    expect(data.content.warnings).toEqual(expect.arrayContaining(['maker-expiry-converts-remainder-to-taker', `leverage-change:${LONG_SYMBOL}:10->5`]));
    expect(data.content.amounts.normalOneTime).toMatch(/^-?\d+(\.\d{1,2})?$/);
    expect(w.venue.leverageCalls).toEqual([]);
    expect(w.venue.createCalls).toEqual([]);
    expect(w.store.listPairs()).toEqual([]);
  });

  it.each([
    ['fees', 'fees-unknown'],
    ['account', 'margin-unknown'],
    ['positions', 'positions-unknown'],
    ['openOrders', 'open-orders-unknown'],
    ['leverage', 'leverage-unread'],
    ['leverageMax', 'leverage-unknown'],
    ['rules', 'rules-unknown'],
  ])('a failed %s read blocks (%s) — never a pass', async (read, code) => {
    w = fundingWorld();
    w.state.fail.add(read);
    const res = await w.preview();
    expect(codes(res)).toContain(code);
    expect(res.body.data.previewId).toBeNull();
  });

  it('a rules failure is not also reported as an unreadable maker book', async () => {
    w = fundingWorld();
    w.state.fail.add('rules');
    expect(codes(await w.preview())).not.toContain('maker-price-unknown');
  });

  it('blocks a NaN fee rate, a thin book and a missing book as UNKNOWN, with the assumed tier never standing in', async () => {
    w = fundingWorld();
    w.state.fees[0].futureTakerFee = 'NaN';
    expect(codes(await w.preview())).toContain('fees-unknown');

    w.state.fees[0].futureTakerFee = '0.00045';
    w.state.books[SHORT_SYMBOL] = { book: { bids: [[2501.9, 0.01]], asks: [[2502.1, 0.01]], ts: 0 }, failure: null };
    const thin = await w.preview();
    expect(thin.body.data.blockers).toContainEqual({ code: 'scenario-unknown', message: expect.stringMatching(/depth-insufficient/) });

    w.state.books[SHORT_SYMBOL] = { book: null, failure: { category: 'timeout' } };
    expect(codes(await w.preview())).toContain('scenario-unknown');
  });

  it('blocks insufficient margin, leverage above the venue maximum and a closed admission switch', async () => {
    w = fundingWorld();
    w.state.account.availableMargin = '100';
    expect(codes(await w.preview())).toContain('margin-insufficient');
    w.state.account.availableMargin = '10000';
    expect(codes(await w.preview({ leverage: { short: '25', long: '5' } }))).toContain('leverage-above-maximum');
    w.store.admission.disable(w.clock.now());
    expect(codes(await w.preview())).toContain('admission-closed');
  });

  it('blocks history that is not admissible and a symbol not proven to be the ranked contract', async () => {
    w = fundingWorld();
    w.history.opts.admitted = false;
    expect(codes(await w.preview())).toContain('history-ineligible');
    w.history.opts.admitted = true;
    expect(codes(await w.preview({ long: { venue: 'HYPERLIQUID', contractId: 'BTC', symbol: LONG_SYMBOL } }))).toContain('symbol-unmapped');
  });

  it('blocks an opposite position, an open order and an active deal, but shares an unattributed same-side one', async () => {
    w = fundingWorld();
    w.state.positions = [{ symbol: LONG_SYMBOL, positionQty: '-0.2' }];
    expect(codes(await w.preview())).toContain('opposite-position');
    w.state.positions = [{ symbol: LONG_SYMBOL, positionQty: '0.2' }, { symbol: SHORT_SYMBOL, positionQty: '-8.025' }];
    expect(codes(await w.preview())).toEqual([]);
    w.state.positions = [];
    w.state.openOrders = [{ symbol: SHORT_SYMBOL }];
    expect(codes(await w.preview())).toContain('open-order');
    w.state.openOrders = [];
    deal(w.store, 'busy-deal', { contract: SHORT_SYMBOL, side: 'SELL' }, null, '0.1');
    expect(codes(await w.preview())).toContain('active-deal');
  });

  it('shares a same-side position only when every unit of it is a reconciled slice', async () => {
    w = fundingWorld();
    w.store.slices.create({
      id: 'old', kind: 'funding-two-leg', source: {}, now: 1, observed: { [LONG_SYMBOL]: '0', [SHORT_SYMBOL]: '0' },
      legs: [{ leg: 'long', contract: LONG_SYMBOL, side: 'long' }, { leg: 'short', contract: SHORT_SYMBOL, side: 'short' }],
    });
    deal(w.store, 'old-open', { contract: LONG_SYMBOL, side: 'BUY' }, { contract: SHORT_SYMBOL, side: 'SELL' }, '0.2', { mode: 'DONE' });
    w.store.slices.attach('old-open', 'old', 'open');
    order(w.store, 'old-open', 'A', '0.2', '0.2');
    order(w.store, 'old-open', 'B', '0.2', '0.2');
    w.store.slices.bookFills('old-open', 200);
    w.state.positions = [{ symbol: LONG_SYMBOL, positionQty: '0.2' }, { symbol: SHORT_SYMBOL, positionQty: '-0.2' }];
    expect(codes(await w.preview())).toEqual([]);

    w.state.positions = [{ symbol: LONG_SYMBOL, positionQty: '0.25' }, { symbol: SHORT_SYMBOL, positionQty: '-0.2' }];
    expect(codes(await w.preview())).toContain('contract-unreconciled');
  });

  it('needs no FX for a same-quote pair, and values USDC/USDT at par without reading a book', async () => {
    w = fundingWorld();
    const same = await w.preview({ long: { venue: 'BINANCE', contractId: 'ETHUSDT', symbol: USDT_LONG } });
    expect(same.body.data.content.fx).toBe('none');

    const cross = await w.preview({ long: { venue: 'HYPERLIQUID', contractId: 'ETH', symbol: CROSS_LONG } });
    expect(cross.body.data.blockers).toEqual([]);
    expect(cross.body.data.content.fx).toBe('parity:USDC=USDT');
    expect(cross.body.data.scenario.legs.long.fx).toMatchObject({ from: 'USDC', to: 'USDT', rate: '1', basis: 'assumed' });
  });

  it('charges known borrow carry, and leaves unpriced carry informational', async () => {
    w = fundingWorld();
    w.state.account.assets = [{ coin: 'USDT', liability: '1000', exchangeType: 'CROSSEX' }, { coin: 'USDC', liability: '0' }];
    w.state.interest = [{ coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: '0.00001', time: '0' }];
    const res = await w.preview();
    expect(res.body.data.content.borrow).toBe('known:USDT');
    expect(res.body.data.scenario.carry).toMatchObject({ item: 'borrow', rate: '0.00024', amount: { status: 'known', value: '0.24' } });
    w.state.interest = [];
    const unknown = await w.preview();
    expect(codes(unknown)).toEqual([]);
    expect(unknown.body.data.previewId).toEqual(expect.any(String));
    expect(unknown.body.data.content).toMatchObject({ borrow: 'unknown', amounts: { daily: null, normalHold: null } });
    expect(unknown.body.data.content.warnings).toContain('borrow-cost-unknown');
    expect(unknown.body.data.scenario.carry.amount.status).toBe('unknown');
  });

  it.each(['failed', 'invalid', 'conflicting'])('does not block on a %s interest rate', async (failure) => {
    w = fundingWorld();
    w.state.account.assets = [{ coin: 'USDT', liability: '1000', exchangeType: 'CROSSEX' }];
    if (failure === 'failed') w.state.fail.add('interest');
    else w.state.interest = failure === 'invalid'
      ? [{ coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: 'bad' }]
      : ['0.00001', '0.00002'].map((hourInterestRate) => ({ coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate }));
    const res = await w.preview();
    expect(codes(res)).toEqual([]);
    expect(res.body.data.previewId).toEqual(expect.any(String));
    expect(res.body.data.content.borrow).toBe('unknown');
    w.state.fail.add('account');
    expect(codes(await w.preview())).toContain('margin-unknown');
  });

  it.each(['short', 'long'])('prices the HL/Binance preview with %s maker using the liability wallet rate', async (makerLeg) => {
    w = fundingWorld();
    w.state.account.assets = [{ coin: 'USDT', liability: '1000', exchangeType: 'CROSSEX' }];
    w.state.interest = [
      { coin: 'USDT', exchangeType: 'BINANCE', hourInterestRate: '0.000006', time: '0' },
      { coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: '0.00001', time: '0' },
      { coin: 'USDT', exchangeType: 'OKX', hourInterestRate: '0.00000457', time: '0' },
    ];
    const res = await w.preview({
      short: { venue: 'HYPERLIQUID', contractId: 'ETH', symbol: CROSS_LONG },
      quantity: '4.462', makerLeg, leverage: { short: '25', long: '25' }, holdDays: '90',
    });
    expect(codes(res)).toEqual([]);
    expect(res.body.data.previewId).toEqual(expect.any(String));
    expect(res.body.data.scenario.carry).toMatchObject({
      item: 'borrow', rate: '0.00024', amount: { status: 'known', value: '0.24' },
    });
  });

  it.each([
    [{ timeoutSec: 29 }], [{ timeoutSec: 3601 }], [{ timeoutSec: 300.5 }], [{ makerLeg: undefined }],
    [{ leverage: { short: '3' } }], [{ quantity: '0' }], [{ quantity: '1e-3' }], [{ windowDays: 14 }],
  ])('refuses an invalid request without reading anything: %j', async (over) => {
    w = fundingWorld();
    const res = await w.preview(over);
    expect(res.status).toBe(400);
    expect(w.reads.calls).toBe(0);
  });

  it('refuses when the install has no funding history, instead of falling back to a plain pair', async () => {
    w = fundingWorld({ funding: false });
    expect((await w.preview()).status).toBe(503);
  });
});
