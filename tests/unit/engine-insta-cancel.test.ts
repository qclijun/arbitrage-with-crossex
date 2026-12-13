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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tickPair } from '../../src/engine/loop';
import { TUNING } from '../../src/engine/types';
import { A_CONTRACT, B_CONTRACT, mkWorld, assertInvariants, type World } from './engine-sim';

const dirs: string[] = [];
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-insta-cancel-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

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

describe('CrossEx gateway NEW -> CANCELLED before resting', () => {
  it('replays fi-ddc1f6ec (NEW at confirm, CANCELLED 286ms later): requotes on post-only budget', async () => {
    const w = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w, '2499.9', '2500.1');
    w.venue.nextCreate = ['accept-new'];

    await tickPair(w.deps, w.pairId); // create confirm sees NEW -> state=OPEN, venueAck=1
    assertInvariants(w);
    const first = aOrders(w)[0];
    expect(first.state).toBe('OPEN');
    expect(first.venueAck).toBe(1);

    w.clock.advance(286);
    w.venue.setRawStatus(first.clientId, 'CANCELLED');
    await tickPair(w.deps, w.pairId);
    assertInvariants(w);

    const pair = w.store.getPair(w.pairId)!;
    expect(pair.mode).toBe('OPENING');
    expect(pair.postOnlyRejects).toBe(1);
    expect(pair.pocRejects).toBe(0);
    expect(pair.reportJson).toBeNull();
    expect(aOrders(w)[0]).toMatchObject({ state: 'CLOSED', cumQty: '0', closeReason: 'venue-cancel-unrested', venueAck: 1 });

    w.clock.advance(TUNING.POC_BACKOFF_MS);
    await stepChecked(w, 1);
    expect(aOrders(w).filter((o) => o.state === 'OPEN')).toHaveLength(1);
  });

  it('keeps NEW -> NEW -> CANCELLED within UNRESTED_NEW_MAX_MS as venue-cancel-unrested', async () => {
    const w = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w, '2499.9', '2500.1');
    w.venue.nextCreate = ['accept-new'];

    await stepChecked(w, 2); // tick 1 create=NEW, tick 2 read=NEW
    const first = aOrders(w)[0];
    expect(first.venueAck).toBe(1);

    w.venue.setRawStatus(first.clientId, 'CANCELLED');
    await stepChecked(w, 1);

    const pair = w.store.getPair(w.pairId)!;
    expect(pair.mode).toBe('OPENING');
    expect(pair.postOnlyRejects).toBe(1);
    expect(aOrders(w)[0].closeReason).toBe('venue-cancel-unrested');
  });

  it('treats NEW -> OPEN -> CANCELLED as a human STOP (venueAck reached 2)', async () => {
    const w = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w, '2499.9', '2500.1');
    w.venue.nextCreate = ['accept-new'];

    await stepChecked(w, 1); // confirm sees NEW (venueAck=1)
    const first = aOrders(w)[0];
    w.venue.setRawStatus(first.clientId, 'OPEN');
    await stepChecked(w, 1); // read sees OPEN (venueAck=2)
    expect(aOrders(w)[0].venueAck).toBe(2);

    w.venue.venueCancel(first.clientId);
    await stepChecked(w, 1);

    expect(w.store.getPair(w.pairId)!.mode).toBe('STOPPING');
    expect(w.store.getPair(w.pairId)!.postOnlyRejects).toBe(0);
    expect(aOrders(w)[0].closeReason).toBe('cancelled');
  });

  it('falls back to conservative STOP when NEW -> CANCELLED exceeds UNRESTED_NEW_MAX_MS on local clock', async () => {
    const w = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w, '2499.9', '2500.1');
    w.venue.nextCreate = ['accept-new'];

    await stepChecked(w, 1);
    w.clock.advance(TUNING.UNRESTED_NEW_MAX_MS); // total age now TICK_MS + UNRESTED_NEW_MAX_MS > max
    w.venue.setRawStatus(aOrders(w)[0].clientId, 'CANCELLED');
    await stepChecked(w, 1);

    expect(w.store.getPair(w.pairId)!.mode).toBe('STOPPING');
    expect(aOrders(w)[0].closeReason).toBe('cancelled');
  });

  it('falls back to conservative STOP when venue updateTime - createTime exceeds UNRESTED_NEW_MAX_MS', async () => {
    const w = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w, '2499.9', '2500.1');
    w.venue.nextCreate = ['accept-new'];

    await tickPair(w.deps, w.pairId);
    const first = aOrders(w)[0];
    w.venue.setTimestamps(first.clientId, 1_000_000, 1_000_000 + TUNING.UNRESTED_NEW_MAX_MS + 1);
    w.venue.setRawStatus(first.clientId, 'CANCELLED');
    w.clock.advance(200);
    await tickPair(w.deps, w.pairId);

    expect(w.store.getPair(w.pairId)!.mode).toBe('STOPPING');
    expect(aOrders(w)[0].closeReason).toBe('cancelled');
  });

  it('falls back to conservative STOP if a read outage occurred between NEW and CANCELLED', async () => {
    const w = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w, '2499.9', '2500.1');
    w.venue.nextCreate = ['accept-new'];

    await stepChecked(w, 1);
    w.venue.readsFail = true;
    await stepChecked(w, 1); // readFailStreak becomes 1 (OPEN may have been missed)
    expect(aOrders(w)[0].readFailStreak).toBe(1);

    w.venue.readsFail = false;
    w.venue.setRawStatus(aOrders(w)[0].clientId, 'CANCELLED');
    await stepChecked(w, 1);

    expect(w.store.getPair(w.pairId)!.mode).toBe('STOPPING');
    expect(aOrders(w)[0].closeReason).toBe('cancelled');
  });

  it('falls back to conservative STOP if an unclassifiable quarantined status appeared between NEW and CANCELLED', async () => {
    // Crash right after observeOpen persisted quarantinedStatus (before cancelRequested=1),
    // then next tick reads CANCELLED -> quarantinedStatus !== null forces conservative STOP.
    const w = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w, '2499.9', '2500.1');
    w.venue.nextCreate = ['accept-new'];

    await stepChecked(w, 1);
    const ord = aOrders(w)[0];
    w.store.updateOrder(w.pairId, 'A', ord.seq, { quarantinedStatus: 'ALIEN_STATE' });

    w.venue.setRawStatus(ord.clientId, 'CANCELLED');
    await stepChecked(w, 1);

    expect(w.store.getPair(w.pairId)!.mode).toBe('STOPPING');
    expect(w.store.getPair(w.pairId)!.postOnlyRejects).toBe(0);
    expect(aOrders(w)[0].closeReason).toBe('cancelled');

    // Without a crash, quarantine freeze triggers an engine cancel (cancelRequested=1),
    // which also never counts as venue-cancel-unrested or touches postOnlyRejects.
    const w2 = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w2, '2499.9', '2500.1');
    w2.venue.nextCreate = ['accept-new'];
    await stepChecked(w2, 1);
    const ord2 = aOrders(w2)[0];
    w2.venue.setRawStatus(ord2.clientId, 'ALIEN_STATE');
    await stepChecked(w2, 1);
    expect(aOrders(w2)[0]).toMatchObject({ quarantinedStatus: 'ALIEN_STATE', cancelRequested: 1 });
    w2.venue.setRawStatus(ord2.clientId, 'CANCELLED');
    await stepChecked(w2, 1);
    expect(w2.store.getPair(w2.pairId)!.postOnlyRejects).toBe(0);
    expect(aOrders(w2).find((o) => o.seq === ord2.seq)!.closeReason).toBe('cancelled');
  });

  it('treats confirm-error synthetic NEW as unconfirmed (STOP if cancelled next, requote if real NEW read first)', async () => {
    // 1) confirm-error directly followed by CANCELLED -> conservative STOP
    const w1 = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w1, '2499.9', '2500.1');
    w1.venue.nextCreate = ['confirm-error'];

    await stepChecked(w1, 1);
    expect(aOrders(w1)[0]).toMatchObject({ state: 'OPEN', venueAck: 0 });

    w1.venue.setRawStatus(aOrders(w1)[0].clientId, 'CANCELLED');
    await stepChecked(w1, 1);
    expect(w1.store.getPair(w1.pairId)!.mode).toBe('STOPPING');
    expect(aOrders(w1)[0].closeReason).toBe('cancelled');

    // 2) confirm-error followed by a real read returning NEW (venueAck=1) then CANCELLED -> requotes
    const w2 = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w2, '2499.9', '2500.1');
    w2.venue.nextCreate = ['confirm-error'];

    await stepChecked(w2, 1);
    const ord2 = aOrders(w2)[0];
    expect(ord2.venueAck).toBe(0);
    w2.venue.setRawStatus(ord2.clientId, 'NEW');
    await stepChecked(w2, 1); // real read confirms gateway NEW -> venueAck=1
    expect(aOrders(w2)[0].venueAck).toBe(1);

    w2.venue.setRawStatus(ord2.clientId, 'CANCELLED');
    await stepChecked(w2, 1);
    expect(w2.store.getPair(w2.pairId)!.mode).toBe('OPENING');
    expect(w2.store.getPair(w2.pairId)!.postOnlyRejects).toBe(1);
    expect(aOrders(w2)[0].closeReason).toBe('venue-cancel-unrested');
  });

  it('persists venueAck across SQLite restarts and enforces the age window after reopen', async () => {
    const file1 = path.join(tempDir(), 'within.sqlite');
    const w1 = mkWorld({ storePath: file1, pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: 30 * 60_000 });
    setBook(w1, '2499.9', '2500.1');
    w1.venue.nextCreate = ['accept-new'];
    await stepChecked(w1, 1);
    const ord1 = aOrders(w1)[0];
    expect(ord1.venueAck).toBe(1);
    w1.store.close();

    const w1Reopen = mkWorld({ storePath: file1, reopen: true });
    w1Reopen.clock.advance(1_200); // within UNRESTED_NEW_MAX_MS
    w1Reopen.venue.getOrder = async () => ({
      kind: 'found',
      snapshot: { venueOrderId: ord1.venueOrderId!, rawStatus: 'CANCELLED', cumQty: '0', avgFillPrice: '0', reason: '' },
    });
    await stepChecked(w1Reopen, 1);
    expect(w1Reopen.store.getPair(w1Reopen.pairId)!.mode).toBe('OPENING');
    expect(w1Reopen.store.getPair(w1Reopen.pairId)!.postOnlyRejects).toBe(1);
    expect(aOrders(w1Reopen)[0].closeReason).toBe('venue-cancel-unrested');
    w1Reopen.store.close();

    const file2 = path.join(tempDir(), 'expired.sqlite');
    const w2 = mkWorld({ storePath: file2, pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: 30 * 60_000 });
    setBook(w2, '2499.9', '2500.1');
    w2.venue.nextCreate = ['accept-new'];
    await stepChecked(w2, 1);
    const ord2 = aOrders(w2)[0];
    w2.store.close();

    const w2Reopen = mkWorld({ storePath: file2, reopen: true });
    w2Reopen.clock.advance(TUNING.UNRESTED_NEW_MAX_MS + 1);
    w2Reopen.venue.getOrder = async () => ({
      kind: 'found',
      snapshot: { venueOrderId: ord2.venueOrderId!, rawStatus: 'CANCELLED', cumQty: '0', avgFillPrice: '0', reason: '' },
    });
    await stepChecked(w2Reopen, 1);
    expect(w2Reopen.store.getPair(w2Reopen.pairId)!.mode).toBe('STOPPING');
    expect(aOrders(w2Reopen)[0].closeReason).toBe('cancelled');
    w2Reopen.store.close();
  });

  it('keeps leg-A maker alive while a leg-B hedge reports gateway NEW', async () => {
    const w = bestWorld({ target: '0.152', deadlineInMs: 30 * 60_000 });
    setBook(w, '2499.9', '2500.1');
    await stepChecked(w, 1); // leg A placed (OPEN)
    const maker = aOrders(w)[0];
    expect(maker.state).toBe('OPEN');

    w.venue.fill(maker.clientId, '0.05');
    w.venue.nextCreate = ['accept-new']; // leg B hedge create returns NEW
    await stepChecked(w, 1);

    const hedge = w.store.listOrders(w.pairId).find((o) => o.leg === 'B')!;
    expect(hedge.state).toBe('OPEN'); // not PENDING -> does not freeze or cancel resting maker A
    expect(aOrders(w).find((o) => o.seq === maker.seq)!.state).toBe('OPEN');
    expect(w.venue.orders.get(maker.clientId)!.rawStatus).toBe('OPEN');

    // Leg B finishes filling, then remaining A fills and hedges to DONE
    w.venue.fill(hedge.clientId, '0.05');
    await stepChecked(w, 1);
    expect(w.store.listOrders(w.pairId).find((o) => o.leg === 'B')!.state).toBe('CLOSED');

    w.venue.fill(maker.clientId, '0.102');
    await stepChecked(w, 3);
    const pair = w.store.getPair(w.pairId)!;
    expect(pair.mode).toBe('DONE');
    const report = JSON.parse(pair.reportJson!) as { aFilled: string; bFilled: string };
    expect(report).toMatchObject({ aFilled: '0.152', bFilled: '0.152' });
    expect(w.venue.createCalls.filter((c) => c.includes('A'))).toHaveLength(1);
    expect(B_CONTRACT).toBeDefined();
  });

  it('keeps non-best NEW -> CANCELLED on pocRejects and stops honestly at 5', async () => {
    const w = mkWorld({ target: '0.152', deadlineInMs: 30 * 60_000 }); // 'fixed' policy
    for (let i = 0; i < TUNING.MAX_POC_REJECTS; i++) {
      w.venue.nextCreate.push('accept-new');
      await stepChecked(w, 1); // create -> NEW
      const latest = aOrders(w).at(-1)!;
      w.venue.setRawStatus(latest.clientId, 'CANCELLED');
      await stepChecked(w, 1); // read CANCELLED -> pocRejects++
      w.clock.advance(TUNING.POC_BACKOFF_MS);
    }
    for (let i = 0; i < 10 && w.store.getPair(w.pairId)!.mode !== 'DONE'; i++) await stepChecked(w, 1);

    const pair = w.store.getPair(w.pairId)!;
    expect(pair.mode).toBe('DONE');
    expect(pair.pocRejects).toBe(TUNING.MAX_POC_REJECTS);
    expect(pair.postOnlyRejects).toBe(0);
    expect(JSON.parse(pair.reportJson!).reason).toMatch(/crossing the market/);
  });
});
