import { expect, it, vi } from 'vitest';
import { mkWorld, A_CONTRACT, B_CONTRACT } from '../unit/engine-sim';
import { HOST, makeTestApp } from './helpers/gate-nock';

it.each([['+1', '1'], ['.5', '0.5'], ['1.', '1']])('saves %s as an engine-readable floor and uses it on the next tick', async (input, expected) => {
  const w = mkWorld();
  const app = makeTestApp({ engine: w });
  try {
    const result = await app.inject({ method: 'POST', url: `/api/deals/${w.pairId}/entry-floor`, headers: HOST, payload: { entryFloorBp: input } });
    expect(result.statusCode).toBe(200);
    expect(w.store.getPair(w.pairId)?.entryFloorBp).toBe(expected);
    w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
    await w.step();
    expect(w.venue.liveOrder(A_CONTRACT)).toBeDefined();
  } finally { await app.close(); w.store.close(); }
});

it('edits the floor as an intent in every phase, wakes the loop, and next tick uses it', async () => {
  const w = mkWorld();
  const wake = vi.fn();
  const app = makeTestApp({ engine: { ...w, wake } });
  try {
    w.store.updatePair(w.pairId, { entryFloorBp: '0' });
    await w.step();
    expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();
    const edit = (entryFloorBp: unknown) => app.inject({ method: 'POST', url: `/api/deals/${w.pairId}/entry-floor`, headers: HOST, payload: { entryFloorBp } });
    for (const invalid of [null, '', 'NaN', 'Infinity', 1, '1e2', '.', '+', '0.1234567890123456789', '1'.repeat(81)]) expect((await edit(invalid)).statusCode).toBe(400);
    expect((await edit('-100')).statusCode).toBe(200);
    expect(wake).toHaveBeenCalledOnce();
    await w.step();
    expect(w.venue.liveOrder(A_CONTRACT)).toBeDefined();
    w.store.updatePair(w.pairId, { mode: 'DONE' });
    expect((await edit('0')).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/deals/${w.pairId}`, headers: HOST })).json().data.pair.entryFloorBp).toBe('0');
  } finally { await app.close(); w.store.close(); }
});

it('exposes only the loop latest exact-quantity quote, preserving unknown and clearing old phase pauses', async () => {
  const w = mkWorld();
  const app = makeTestApp({ engine: w });
  const view = async () => (await app.inject({ url: `/api/deals/${w.pairId}`, headers: HOST })).json().data;
  try {
    w.store.updatePair(w.pairId, { entryFloorBp: '0' });
    expect((await view()).entrySpread).toBeNull();
    await w.step();
    const current = (await view()).entrySpread;
    expect(current.quantity).toBe('0.152');
    expect(Number(current.spreadBp)).toBeCloseTo(-0.04, 5);
    expect(current.pauseReason).toBe('入场价差超出下限，暂停挂单');
    const calls = w.venue.takerQuoteCalls.length;
    await view();
    expect(w.venue.takerQuoteCalls).toHaveLength(calls);
    w.venue.takerQuote = async () => null;
    await w.step();
    expect((await view()).entrySpread.spreadBp).toBeNull();
    w.store.updatePair(w.pairId, { mode: 'STOPPING' });
    expect((await view()).entrySpread).toBeNull();
  } finally { await app.close(); w.store.close(); }
});

it('projects actual entry spread from both legs weighted fill averages using hedge price denominator', async () => {
  const w = mkWorld({ limitPrice: '121', a: { side: 'SELL' }, b: { side: 'BUY' } });
  const app = makeTestApp({ engine: w });
  try {
    await w.step();
    w.venue.refPrices.set(B_CONTRACT, '100');
    const maker = w.venue.liveOrder(A_CONTRACT)!;
    w.venue.fill(maker.clientText, '0.076');
    await w.step();
    w.venue.refPrices.set(B_CONTRACT, '120');
    w.venue.fill(maker.clientText, '0.076');
    await w.step(4);
    const report = (await app.inject({ url: `/api/deals/${w.pairId}`, headers: HOST })).json().data.pair.reportJson;
    expect(JSON.parse(report)).toMatchObject({ aAvgFill: '121', bAvgFill: '110', actualEntrySpreadBp: '1000' });
  } finally { await app.close(); w.store.close(); }
});

it('does not mislabel a hedge-priority tick as an entry-spread pause', async () => {
  const w = mkWorld();
  const app = makeTestApp({ engine: w });
  try {
    w.store.updatePair(w.pairId, { entryFloorBp: '0' });
    w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
    await w.step();
    w.venue.fill(w.venue.liveOrder(A_CONTRACT)!.clientText, '0.05');
    w.venue.books.set(B_CONTRACT, { bid: '2499', ask: '2500' });
    await w.step();
    const view = (await app.inject({ url: `/api/deals/${w.pairId}`, headers: HOST })).json().data;
    expect(view.entrySpread.pauseReason).toBeNull();
  } finally { await app.close(); w.store.close(); }
});

it('reports the protective pause when the resting maker is unsafe but the current intent is safe', async () => {
  const w = mkWorld({ pricePolicy: 'best' });
  const app = makeTestApp({ engine: w });
  try {
    w.store.updatePair(w.pairId, { entryFloorBp: '0', limitPrice: null });
    w.venue.books.set(A_CONTRACT, { bid: '2500', ask: '2502' });
    w.venue.books.set(B_CONTRACT, { bid: '2501', ask: '2502' });
    await w.step();
    expect(w.venue.liveOrder(A_CONTRACT)).toBeDefined();
    w.venue.books.set(A_CONTRACT, { bid: '2499', ask: '2502' });
    w.venue.books.set(B_CONTRACT, { bid: '2499.5', ask: '2502' });
    await w.step();
    expect(w.venue.liveOrder(A_CONTRACT)).toBeUndefined();
    const snapshot = (await app.inject({ url: `/api/deals/${w.pairId}`, headers: HOST })).json().data.entrySpread;
    expect(Number(snapshot.spreadBp)).toBeGreaterThan(0);
    expect(snapshot.pauseReason).toBe('入场价差超出下限，暂停挂单');
  } finally { await app.close(); w.store.close(); }
});

it('keeps the last entry-spread observation after the deal is DONE, and never fakes the actual spread', async () => {
  const w = mkWorld();
  const app = makeTestApp({ engine: w });
  const view = async () => (await app.inject({ url: `/api/deals/${w.pairId}`, headers: HOST })).json().data;
  try {
    w.store.updatePair(w.pairId, { entryFloorBp: '0' });
    await w.step();
    const live = (await view()).entrySpread;
    expect(live.spreadBp).not.toBeNull();
    expect(live.pauseReason).toBe('入场价差超出下限，暂停挂单');

    w.store.updatePair(w.pairId, { mode: 'DONE' });
    const done = (await view()).entrySpread;
    // The quote that was live while the deal ran survives it — this is the only
    // record of a 0-fill deal's spread.
    expect(done).toMatchObject({ observedAt: live.observedAt, quantity: live.quantity, spreadBp: live.spreadBp });
    // The reading says which floor it was measured against and which phase
    // produced it, so a finished deal is never restyled as a current quote.
    expect(done.floor).toBe('0');
    expect(done.mode).toBe('OPENING');
    // The list and the detail view must agree on the same pair.
    const listed = (await app.inject({ url: '/api/deals', headers: HOST })).json().data
      .find((d: { pair: { id: string } }) => d.pair.id === w.pairId).entrySpread;
    expect(listed).toEqual(done);
    // ...but a finished deal is not "currently paused", and nothing filled, so
    // the ACTUAL entry spread stays unknown rather than borrowing the snapshot.
    expect(done.pauseReason).toBeNull();
    const report = w.store.getPair(w.pairId)!.reportJson;
    expect(report === null ? null : (JSON.parse(report) as { actualEntrySpreadBp: string | null }).actualEntrySpreadBp).toBeNull();

    // Changing the floor still invalidates the old observation (it was measured
    // against the old floor, so it is not the current reading).
    await app.inject({ method: 'POST', url: `/api/deals/${w.pairId}/entry-floor`, headers: HOST, payload: { entryFloorBp: '5' } });
    expect((await view()).entrySpread).toBeNull();
  } finally { await app.close(); w.store.close(); }
});

it('reports the exact capped and lot-rounded conversion quantity read by the loop', async () => {
  const w = mkWorld({ mode: 'CONVERTING', maxClip: '0.149', a: { lot: '0.1', minNotional: '200' } });
  const app = makeTestApp({ engine: w });
  try {
    w.store.updatePair(w.pairId, { entryFloorBp: '0' });
    await w.step();
    const current = (await app.inject({ url: `/api/deals/${w.pairId}`, headers: HOST })).json().data.entrySpread;
    expect(current.quantity).toBe('0.1');
    expect(current.pauseReason).toBe('入场价差超出下限，暂停转 taker');
    expect(w.venue.takerQuoteCalls.map(call => call.qty)).toEqual(['0.1', '0.1']);
  } finally { await app.close(); w.store.close(); }
});
