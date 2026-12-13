/**
 * Ticket 01 (maker-insta-cancel): a maker that NEVER RESTED is not a user STOP.
 *
 * Live incident 2026-11-21 05:42 +08, deal `fi-84354599…` (Lighter SELL /
 * Bybit BUY, 0.033 BTC, auto-follow `'best'`): the quote was read at 27.283,
 * placed at 27.639, and the venue killed it 25 ms after the create —
 * `state=CANCELLED`, `reason=""`, `executedQty=0`. CrossEx's own gateway reports
 * a would-cross POC as `state=REJECT` + `label: ORDER_POC_IMMEDIATE`, but the
 * venue's kill arrived with no such label, so the generic `'cancelled'` encoding
 * made decide() read it as "the user cancelled on the venue" and the deal
 * finished four seconds after it started.
 *
 * A human cannot have cancelled an order that never rested, and a user Stop goes
 * through the route (mode=STOPPING) — it never reaches that OPENING branch. So
 * the shape must draw the post-only budget (requote → convert), NOT a stop. The
 * "rested then cancelled by the venue" STOP semantics must survive untouched.
 */
import { describe, expect, it } from 'vitest';
import { TUNING } from '../../src/engine/types';
import { A_CONTRACT, mkWorld, assertInvariants, type World } from './engine-sim';

async function stepChecked(w: World, n = 1): Promise<void> {
  for (let i = 0; i < n; i++) {
    await w.step(1);
    assertInvariants(w);
  }
}

function setBook(w: World, bid: string, ask: string): void {
  w.venue.books.set(A_CONTRACT, { bid, ask });
}

function bestWorld(over?: Parameters<typeof mkWorld>[0]): World {
  return mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, ...over });
}

function aOrders(w: World) {
  return w.store.listOrders(w.pairId).filter((o) => o.leg === 'A');
}

describe('a venue cancel of an order that never rested requotes', () => {
  it('counts toward the post-only budget instead of stopping the deal', async () => {
    const w = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w, '2499.9', '2500.1');
    w.venue.nextCreate = ['insta-cancel-bare'];

    await stepChecked(w, 1); // placed, then killed inside the same create round trip

    const pair = w.store.getPair(w.pairId)!;
    expect(pair.mode).toBe('OPENING'); // red today: STOPPING → DONE within two ticks
    expect(pair.postOnlyRejects).toBe(1);
    expect(pair.pocRejects).toBe(0); // the clip budget is untouched
    expect(pair.reportJson).toBeNull();

    const [killed] = aOrders(w);
    expect(killed.state).toBe('CLOSED');
    expect(killed.cumQty).toBe('0');
    // NOT 'cancelled': that spelling means "a human cancelled it on the venue".
    expect(killed.closeReason).toBe('venue-cancel-unrested');

    // ...and it really does try again once the post-only backoff clears.
    w.clock.advance(TUNING.POC_BACKOFF_MS);
    await stepChecked(w, 1);
    expect(aOrders(w).filter((o) => o.state === 'OPEN')).toHaveLength(1);
  });

  it('spends the whole post-only budget, then completes the remainder with taker', async () => {
    const w = bestWorld({ target: '0.152', deadlineInMs: 30 * 60_000 });
    setBook(w, '2499.9', '2500.1');
    w.venue.nextCreate = Array(TUNING.MAX_POST_ONLY_REJECTS).fill('insta-cancel-bare');

    let peak = 0;
    for (let i = 0; i < 400 && w.store.getPair(w.pairId)!.mode !== 'DONE'; i++) {
      peak = Math.max(peak, w.store.getPair(w.pairId)!.postOnlyRejects);
      await stepChecked(w, 1);
    }

    const pair = w.store.getPair(w.pairId)!;
    expect(pair.mode).toBe('DONE');
    expect(peak).toBe(TUNING.MAX_POST_ONLY_REJECTS);
    expect(pair.pocRejects).toBe(0);
    const report = JSON.parse(pair.reportJson!) as { aFilled: string; bFilled: string };
    expect(report.aFilled).toBe('0.152');
    expect(report.bFilled).toBe('0.152');
    expect([...w.venue.orders.values()].some((o) => o.contract === A_CONTRACT && o.tif === 'ioc')).toBe(true);
  });
});

describe('only the create round trip proves an order never rested', () => {
  it('a LATER read of a PENDING maker keeps the conservative STOP reading', async () => {
    const w = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w, '2499.9', '2500.1');
    w.venue.nextCreate = ['unknown-delivered']; // we never learned what happened to it

    await stepChecked(w, 1); // create outcome unknown → PENDING, pair frozen
    const pending = aOrders(w)[0];
    expect(pending.state).toBe('PENDING');

    // It could have rested (and a human could then have killed it) — the ladder
    // read below is a LATER observation, so it must not be reclassified as a
    // post-only kill just because the row is still PENDING.
    w.venue.setRawStatus(pending.clientId, 'CANCELLED');
    await stepChecked(w, 1);

    const pair = w.store.getPair(w.pairId)!;
    expect(pair.mode).toBe('STOPPING');
    expect(pair.postOnlyRejects).toBe(0);
    expect(aOrders(w)[0].closeReason).toBe('cancelled');
  });
});

describe('non-best deals keep the old budget and destination', () => {
  it('the same unrested cancel draws pocRejects and stops honestly at 5', async () => {
    const w = mkWorld({ target: '0.152', deadlineInMs: 30 * 60_000 }); // 'fixed' policy
    w.venue.nextCreate = Array(TUNING.MAX_POC_REJECTS).fill('insta-cancel-bare');

    for (let i = 0; i < 200 && w.store.getPair(w.pairId)!.mode !== 'DONE'; i++) await stepChecked(w, 1);

    const pair = w.store.getPair(w.pairId)!;
    expect(pair.mode).toBe('DONE');
    expect(pair.pocRejects).toBe(TUNING.MAX_POC_REJECTS);
    expect(pair.postOnlyRejects).toBe(0); // a non-'best' deal never carries this budget
    expect(JSON.parse(pair.reportJson!).reason).toMatch(/crossing the market/);
  });
});

describe('the user-STOP semantics are unchanged', () => {
  it('a maker that RESTED and was then cancelled on the venue is still a STOP', async () => {
    const w = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w, '2499.9', '2500.1');
    await stepChecked(w, 1);
    const resting = aOrders(w).find((o) => o.state === 'OPEN')!;
    expect(resting).toBeDefined();

    w.venue.venueCancel(resting.clientId); // the user kills it on the venue UI
    await stepChecked(w, 1);

    const pair = w.store.getPair(w.pairId)!;
    expect(pair.mode).toBe('STOPPING');
    expect(pair.postOnlyRejects).toBe(0);
    expect(aOrders(w)[0].closeReason).toBe('cancelled');
  });
});

describe('taker clips are not makers', () => {
  it('an unrested TAKER cancel still draws the clip budget, never the post-only one', async () => {
    const w = mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, b: null, mode: 'CONVERTING', deadlineInMs: 30 * 60_000 });
    setBook(w, '2499.9', '2500.1');
    w.venue.nextCreate = ['insta-cancel-bare'];

    await stepChecked(w, 2);

    const pair = w.store.getPair(w.pairId)!;
    expect(pair.pocRejects).toBe(1);
    expect(pair.postOnlyRejects).toBe(0);
    expect(aOrders(w)[0].closeReason).toBe('cancelled'); // honest: it was a taker whiff
  });
});
