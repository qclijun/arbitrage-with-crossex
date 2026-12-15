import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../../src/engine/db';
import { tickPair } from '../../src/engine/loop';
import { reconcileContract } from '../../src/engine/slice-reconcile';
import { deal, order } from '../helpers/slice-fixture';
import { FakeVenue, VirtualClock } from '../unit/engine-sim';
import { HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';

const SHORT_OLD = 'OKX_FUTURE_ETH_USDT';
const LONG_RET = 'BINANCE_FUTURE_ETH_USDT';
const SHORT_NEW = 'BYBIT_FUTURE_ETH_USDT';

const top = (bid: number, ask: number, size = 10) => ({
  book: { bids: [[bid, size]] as Array<[number, number]>, asks: [[ask, size]] as Array<[number, number]>, ts: 0 },
  failure: null,
});

function mkAcceptWorld() {
  const store = new Store(':memory:', { programVersion: '9.9.9' });
  const venue = new FakeVenue();
  const clock = new VirtualClock();
  store.admission.enable(clock.now());

  store.slices.create({
    id: 'slice-src',
    kind: 'funding-two-leg',
    source: { test: true },
    legs: [
      { leg: 'short', contract: SHORT_OLD, side: 'short' },
      { leg: 'long', contract: LONG_RET, side: 'long' },
    ],
    observed: { [SHORT_OLD]: '0', [LONG_RET]: '0' },
    now: 1,
  });
  deal(store, 'seed-open', { contract: LONG_RET, side: 'BUY' }, { contract: SHORT_OLD, side: 'SELL' }, '2', { mode: 'DONE', createdAt: 10 });
  store.slices.attach('seed-open', 'slice-src', 'open');
  order(store, 'seed-open', 'A', '2', '2');
  order(store, 'seed-open', 'B', '2', '2');
  store.slices.bookFills('seed-open', 15);

  venue.leverage.set(SHORT_NEW, '3');
  venue.leverage.set(SHORT_OLD, '5');
  venue.leverage.set(LONG_RET, '5');
  venue.refPrices.set(SHORT_OLD, '2500');
  venue.refPrices.set(SHORT_NEW, '2502');
  venue.books.set(SHORT_OLD, { bid: '2499', ask: '2501' });
  venue.books.set(LONG_RET, { bid: '2499.5', ask: '2500.5' });
  venue.books.set(SHORT_NEW, { bid: '2501', ask: '2503' });

  const state = {
    rules: [SHORT_OLD, LONG_RET, SHORT_NEW].map((symbol) => ({
      symbol,
      state: 'live',
      businessType: 'FUTURE',
      lotSize: '0.1',
      minSize: '0.1',
      minNotional: '5',
      tickSize: '0.01',
      maxMarketSize: '100',
      maxLimitSize: '100',
    })),
    leverageMax: new Map([[SHORT_NEW, 20], [LONG_RET, 20], [SHORT_OLD, 20]]),
    leverage: { [SHORT_NEW]: '3' } as Record<string, unknown>,
    fees: [
      { exchangeType: 'OKX', futureMakerFee: '0.0002', futureTakerFee: '0.0005' },
      { exchangeType: 'BINANCE', futureMakerFee: '0.0001', futureTakerFee: '0.00045' },
      { exchangeType: 'BYBIT', futureMakerFee: '0.0002', futureTakerFee: '0.00055' },
    ],
    books: {
      [SHORT_OLD]: top(2499, 2501),
      [LONG_RET]: top(2499.5, 2500.5),
      [SHORT_NEW]: top(2501, 2503),
    } as Record<string, ReturnType<typeof top>>,
    account: {
      marginBalance: '6000',
      initialMargin: '2000',
      availableMargin: '4000',
      assets: [{ coin: 'USDT', exchangeType: 'CROSSEX', equity: '4000', liability: '0', borrowingInitialMargin: '0', borrowingMaintenanceMargin: '0' }],
    },
    rates: [{ coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: '0.00001' }],
    positions: [
      { symbol: SHORT_OLD, positionSide: 'SHORT', positionQty: '-2', initialMargin: '1000', positionValue: '5000', leverage: '5' },
      { symbol: LONG_RET, positionSide: 'LONG', positionQty: '2', initialMargin: '1000', positionValue: '5000', leverage: '5' },
    ] as Array<Record<string, unknown>>,
    openOrders: [] as Array<{ symbol: string }>,
  };

  const reads = {
    rules: async () => state.rules as never,
    leverageMax: async () => state.leverageMax,
    leverage: async () => state.leverage,
    fees: async () => state.fees,
    book: async (ex: string, b: string, q: string) => state.books[`${ex}_FUTURE_${b}_${q}`] as never,
    account: async () => state.account as never,
    positions: async () => state.positions,
    openOrders: async () => state.openOrders,
    historyOrders: async () => [],
    interestRates: async () => state.rates,
  };

  const legOfMap: Record<string, { venue: string; contractId: string }> = {
    [SHORT_OLD]: { venue: 'OKX', contractId: 'ETH-USDT-SWAP' },
    [LONG_RET]: { venue: 'BINANCE', contractId: 'ETHUSDT' },
    [SHORT_NEW]: { venue: 'BYBIT', contractId: 'ETHUSDT' },
  };

  let app!: FastifyInstance;
  const twapJobs = { list: () => [], sending: () => false } as never;
  const rebalanceJobs = { read: () => null } as never;
  app = makeTestApp({
    engine: { store, venue, clock },
    funding: { history: { recheck: () => ({ admitted: false, reason: 'history-cold-start' }) }, legOf: (s) => legOfMap[s] ?? null, reads },
    twaps: { jobs: twapJobs },
    rebalance: { jobs: rebalanceJobs },
    readClaimEvidence: async () => ({
      readAt: clock.now(),
      contracts: [SHORT_OLD, LONG_RET, SHORT_NEW],
      positions: Object.fromEntries(state.positions.map((p) => [String(p.symbol), String(p.positionQty)])),
      openOrders: [],
      boros: [],
    }),
  });

  const send = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const res = await app.inject({ method, url, headers: HOST, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.json() };
  };

  const preview = (over: Record<string, unknown> = {}) =>
    send('POST', '/api/funding/rotate/preview', {
      fromSliceId: 'slice-src',
      retainedSide: 'long',
      newLeg: { venue: 'BYBIT', contractId: 'ETHUSDT', symbol: SHORT_NEW },
      quantity: '1',
      execution: 'both-taker',
      leadLeg: 'old',
      newLegLeverage: '7',
      timeoutSec: 300,
      ...over,
    });

  const confirmBody = (prev: { body: any }, intentId = 'rot-intent-001', over: Record<string, unknown> = {}) => ({
    intentId,
    previewId: prev.body.data.previewId,
    contentHash: prev.body.data.contentHash,
    authorizeConversion: true,
    acknowledgeRisks: true,
    ...over,
  });

  return {
    app,
    store,
    venue,
    clock,
    state,
    send,
    preview,
    confirmBody,
    accept: (body: Record<string, unknown>) => send('POST', '/api/funding/rotate/intents', body),
    tick: async (dealId: string, n = 1) => {
      for (let i = 0; i < n; i++) {
        await tickPair({ store, venue, clock }, dealId);
        clock.advance(1000);
      }
    },
  };
}

let w: ReturnType<typeof mkAcceptWorld> | undefined;
afterEach(async () => {
  await w?.app.close();
  nock.cleanAll();
  w = undefined;
});

describe('POST /api/funding/rotate/intents & concurrent locks', () => {
  it('atomically creates target slice, mixed deal (leverage ONLY on new leg), and executes tick-by-tick', async () => {
    w = mkAcceptWorld();
    const prev = await w.preview();
    expect(prev.body.data.blockers).toEqual([]);
    const res = await w.accept(w.confirmBody(prev));
    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({
      intentId: 'rot-intent-001',
      dealId: 'ri-rot-intent-001',
      fromSliceId: 'slice-src',
      toSliceId: 'rs-rot-intent-001',
      toAction: 'open',
    });

    const pair = w.store.getPair('ri-rot-intent-001')!;
    expect(pair.a).toMatchObject({ contract: SHORT_OLD, side: 'BUY', reduceOnly: true });
    expect(pair.b).toMatchObject({ contract: SHORT_NEW, side: 'SELL' });
    expect(pair.b?.reduceOnly).toBeUndefined();
    expect(pair.leverage).toEqual([{ leg: 'B', target: '7', state: 'pending', previous: null, detail: null }]);

    // Engine ticks: sets leverage ONLY on SHORT_NEW, fills old & new, migrates LONG_RET
    await w.tick('ri-rot-intent-001', 4);
    expect(w.venue.leverageCalls).toEqual([{ contract: SHORT_NEW, leverage: '7' }]);
    expect(w.store.getPair('ri-rot-intent-001')!.mode).toBe('DONE');
    expect(w.store.slices.get('slice-src')!.legs.map((l) => [l.leg, l.qty])).toEqual([['short', '1'], ['long', '1']]);
    expect(w.store.slices.get('rs-rot-intent-001')!.legs.map((l) => [l.leg, l.qty])).toEqual([['short', '1'], ['long', '1']]);
    expect(reconcileContract(w.store.slices.contractState(LONG_RET), '2')).toMatchObject({ status: 'reconciled', unattributed: '0' });
  });

  it('handles idempotent duplicate replay, intent-conflict, preview expiry/single-use, and unknown lookup', async () => {
    w = mkAcceptWorld();
    const prev = await w.preview();

    // Unknown lookup before acceptance returns pending with until
    const preLookup = await w.send('GET', `/api/funding/rotate/intents/rot-intent-001?previewId=${prev.body.data.previewId}`);
    expect(preLookup.status).toBe(404);
    expect(preLookup.body.error.label).toBe('intent-unknown');
    expect(preLookup.body.lateAcceptance).toEqual({ possible: true, until: prev.body.data.expiresAt });

    const first = await w.accept(w.confirmBody(prev));
    expect(first.status).toBe(202);

    // Same intentId + same payload => 200 duplicate
    w.clock.advance(70_000);
    const dup = await w.accept(w.confirmBody(prev));
    expect(dup.status).toBe(200);
    expect(dup.body.data.duplicate).toBe(true);

    // Same intentId + different payload => 409 intent-conflict
    const conflict = await w.accept(w.confirmBody(prev, 'rot-intent-001', { contentHash: 'a'.repeat(64) }));
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.label).toBe('intent-conflict');

    // Different intentId reusing consumed preview => 409 preview-consumed + lookup proves 'never'
    const reused = await w.accept(w.confirmBody(prev, 'rot-intent-002'));
    expect(reused.status).toBe(409);
    expect(reused.body.error.label).toBe('preview-consumed');
    const postLookup = await w.send('GET', `/api/funding/rotate/intents/rot-intent-002?previewId=${prev.body.data.previewId}`);
    expect(postLookup.body.lateAcceptance).toEqual({ possible: false, reason: 'preview-consumed' });

    // Expired preview returns 409 with replacement preview (finish first rotation so preview2 is unblocked)
    await w.tick('ri-rot-intent-001', 4);
    w.state.positions = [
      { symbol: SHORT_OLD, positionSide: 'SHORT', positionQty: '-1', initialMargin: '500', positionValue: '2500', leverage: '5' },
      { symbol: LONG_RET, positionSide: 'LONG', positionQty: '2', initialMargin: '1000', positionValue: '5000', leverage: '5' },
      { symbol: SHORT_NEW, positionSide: 'SHORT', positionQty: '-1', initialMargin: '500', positionValue: '2500', leverage: '7' },
    ];
    const prev2 = await w.preview();
    expect(prev2.body.data.previewId).toEqual(expect.any(String));
    w.clock.advance(60_000);
    const exp = await w.accept(w.confirmBody(prev2, 'rot-intent-003'));
    expect(exp.status).toBe(409);
    expect(exp.body.error.label).toBe('preview-expired');
    expect(exp.body.preview.previewId).not.toBe(prev2.body.data.previewId);
  });

  it('blocks concurrent close on retained leg, concurrent claim on retained leg, and blocks new TWAP/Rebalance while rotation is active', async () => {
    w = mkAcceptWorld();
    const prev = await w.preview();
    await w.accept(w.confirmBody(prev));

    // Concurrent slice close on slice-src / retained leg is refused!
    mockGateGet('/rule/symbols', {
      body: [SHORT_OLD, LONG_RET, SHORT_NEW].map((symbol) => ({
        symbol, state: 'live', business_type: 'FUTURE', lot_size: '0.1', min_size: '0.1', min_notional: '5', tick_size: '0.01', max_market_size: '100', max_limit_size: '100',
      })),
    });
    mockGateGet('/positions', {
      body: [
        { symbol: SHORT_OLD, position_qty: '-2' },
        { symbol: LONG_RET, position_qty: '2' },
      ],
      times: 2,
    });
    mockGateGet('/accounts', { fixture: 'account.json' });
    const closeAttempt = await w.send('POST', '/api/deals', {
      id: 'close-while-rot',
      a: { symbol: LONG_RET, side: 'SELL', reduceOnly: true },
      b: { symbol: SHORT_OLD, side: 'BUY', reduceOnly: true },
      qty: '0.5',
      execution: 'taker',
      purpose: 'reduce',
      slice: { id: 'slice-src' },
    });
    expect(closeAttempt.status).toBe(409);

    // Concurrent claim preview on retained leg is refused because contract is in-flight!
    const claimAttempt = await w.send('POST', '/api/slices/claims/preview', {
      kind: 'funding-two-leg',
      legs: [
        { contract: LONG_RET, side: 'long', qty: '0.1' },
        { contract: SHORT_OLD, side: 'short', qty: '0.1' },
      ],
      boros: [],
    });
    expect(claimAttempt.status).toBe(409);

    // Concurrent TWAP start is blocked while active rotation deal is running!
    const twapAttempt = await w.send('POST', '/api/twap', {
      clientId: 'twap-blocked',
      deal: { a: { symbol: SHORT_NEW, side: 'BUY' }, qty: '0.1', execution: 'taker', purpose: 'manual' },
      durationSec: 600,
      slices: 2,
    });
    expect(twapAttempt.status).toBe(409);
    expect(twapAttempt.body.error.message).toMatch(/deal is still running/i);

    // Concurrent Rebalance start is blocked!
    const rebAttempt = await w.send('POST', '/api/rebalance', {
      kind: 'move',
      route: 'mix',
      costUsd: 1,
      realizeQty: [],
    });
    expect(rebAttempt.status).toBe(409);
    expect(rebAttempt.body.error.message).toMatch(/deal is still running/i);
  });

  it('supports Ticket 03 default add into single eligible existing slice and disables active/unreconciled target slices', async () => {
    w = mkAcceptWorld();
    // Seed an existing target slice on (SHORT_NEW, LONG_RET) holding 1.0
    w.store.slices.create({
      id: 'slice-dst-existing',
      kind: 'funding-two-leg',
      source: { existing: true },
      legs: [{ leg: 'short', contract: SHORT_NEW, side: 'short' }, { leg: 'long', contract: LONG_RET, side: 'long' }],
      observed: { [SHORT_NEW]: '0', [LONG_RET]: '2' },
      now: 20,
    });
    deal(w.store, 'seed-dst', { contract: LONG_RET, side: 'BUY' }, { contract: SHORT_NEW, side: 'SELL' }, '1', { mode: 'DONE', createdAt: 25 });
    w.store.slices.attach('seed-dst', 'slice-dst-existing', 'open');
    order(w.store, 'seed-dst', 'A', '1', '1');
    order(w.store, 'seed-dst', 'B', '1', '1');
    w.store.slices.bookFills('seed-dst', 28);
    w.state.positions = [
      { symbol: SHORT_OLD, positionSide: 'SHORT', positionQty: '-2', initialMargin: '1000', positionValue: '5000', leverage: '5' },
      { symbol: LONG_RET, positionSide: 'LONG', positionQty: '3', initialMargin: '1500', positionValue: '7500', leverage: '5' },
      { symbol: SHORT_NEW, positionSide: 'SHORT', positionQty: '-1', initialMargin: '500', positionValue: '2500', leverage: '3' },
    ];

    const prevSingle = await w.preview();
    expect(prevSingle.body.data.content.defaultTargetMode).toBe('add');
    expect(prevSingle.body.data.content.defaultTargetSliceId).toBe('slice-dst-existing');
    expect(prevSingle.body.data.content.targetMode).toBe('add');
    expect(prevSingle.body.data.content.targetSliceId).toBe('slice-dst-existing');

    // Accept without explicit override -> adds into slice-dst-existing!
    const acc = await w.accept(w.confirmBody(prevSingle, 'rot-add-001'));
    expect(acc.status).toBe(202);
    expect(acc.body.data.toSliceId).toBe('slice-dst-existing');
    expect(acc.body.data.toAction).toBe('add');
    await w.tick('ri-rot-add-001', 4);
    expect(w.store.slices.get('slice-dst-existing')!.legs.map((l) => [l.leg, l.qty])).toEqual([['short', '2'], ['long', '2']]);
    expect(w.store.slices.get('slice-src')!.legs.map((l) => [l.leg, l.qty])).toEqual([['short', '1'], ['long', '1']]);

    // Add a second matching slice -> defaultTargetMode becomes 'new'!
    w.store.slices.create({
      id: 'slice-dst-second',
      kind: 'funding-two-leg',
      source: { second: true },
      legs: [{ leg: 'short', contract: SHORT_NEW, side: 'short' }, { leg: 'long', contract: LONG_RET, side: 'long' }],
      observed: { [SHORT_NEW]: '-2', [LONG_RET]: '3' },
      now: 100,
    });
    deal(w.store, 'seed-dst-2', { contract: LONG_RET, side: 'BUY' }, { contract: SHORT_NEW, side: 'SELL' }, '0.5', { mode: 'DONE', createdAt: 105 });
    w.store.slices.attach('seed-dst-2', 'slice-dst-second', 'open');
    order(w.store, 'seed-dst-2', 'A', '0.5', '0.5');
    order(w.store, 'seed-dst-2', 'B', '0.5', '0.5');
    w.store.slices.bookFills('seed-dst-2', 110);
    w.state.positions[1]!.positionQty = '3.5';
    w.state.positions[2]!.positionQty = '-1.5';

    const prevMulti = await w.preview();
    expect(prevMulti.body.data.content.targetSliceOptions).toHaveLength(2);
    expect(prevMulti.body.data.content.defaultTargetMode).toBe('new');
    expect(prevMulti.body.data.content.targetMode).toBe('new');

    // Make slice-dst-second have an active deal -> disabled in options and blocked if explicitly passed with add
    deal(w.store, 'busy-dst-2', { contract: SHORT_NEW, side: 'BUY', reduceOnly: true }, null, '0.2');
    w.store.slices.attach('busy-dst-2', 'slice-dst-second', 'reduce');
    const prevDisabled = await w.preview({ targetMode: 'add', targetSliceId: 'slice-dst-second' });
    const secondOpt = prevDisabled.body.data.content.targetSliceOptions.find((o: any) => o.sliceId === 'slice-dst-second');
    expect(secondOpt.eligible).toBe(false);
    expect(secondOpt.disabledReason).toBe('active-deal-in-flight');
    expect(prevDisabled.body.data.blockers.map((b: any) => b.code)).toContain('target-slice-ineligible');
  });
});
