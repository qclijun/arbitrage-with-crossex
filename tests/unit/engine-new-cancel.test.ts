/**
 * CrossEx gateway `NEW -> CANCELLED` before resting is not a human STOP.
 *
 * Live incident 2026-12-13, deal `fi-ddc1f6ec…` (Lighter SELL / Deribit BUY,
 * 0.0416 BTC, auto-follow `'best'`): `sdk-confirm` read `sourceState="NEW"`
 * (accepted by CrossEx gateway, pending downstream routing), and 286 ms later
 * `order-read` returned `CANCELLED` with empty `reason` and `cumQty="0"`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tickPair } from '../../src/engine/loop';
import { TUNING } from '../../src/engine/types';
import { A_CONTRACT, mkWorld, assertInvariants, type World } from './engine-sim';

const dirs: string[] = [];
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-new-cancel-'));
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
    const runReopenCancel = async (name: string, advanceMs: number) => {
      const file = path.join(tempDir(), name);
      const w = mkWorld({ storePath: file, pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: 30 * 60_000 });
      setBook(w, '2499.9', '2500.1');
      w.venue.nextCreate = ['accept-new'];
      await stepChecked(w, 1);
      const ord = aOrders(w)[0];
      expect(ord.venueAck).toBe(1);
      w.store.close();

      const reopened = mkWorld({ storePath: file, reopen: true });
      reopened.clock.advance(advanceMs);
      reopened.venue.getOrder = async () => ({
        kind: 'found',
        snapshot: { venueOrderId: ord.venueOrderId!, rawStatus: 'CANCELLED', cumQty: '0', avgFillPrice: '0', reason: '' },
      });
      await stepChecked(reopened, 1);
      const res = { pair: reopened.store.getPair(reopened.pairId)!, order: aOrders(reopened)[0] };
      reopened.store.close();
      return res;
    };

    const within = await runReopenCancel('within.sqlite', 1_200);
    expect(within.pair.mode).toBe('OPENING');
    expect(within.pair.postOnlyRejects).toBe(1);
    expect(within.order.closeReason).toBe('venue-cancel-unrested');

    const expired = await runReopenCancel('expired.sqlite', TUNING.UNRESTED_NEW_MAX_MS + 1);
    expect(expired.pair.mode).toBe('STOPPING');
    expect(expired.order.closeReason).toBe('cancelled');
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
  });

  it('keeps labelled non-POC CANCELLED and EXPIRED on the conservative STOP path', async () => {
    // 1) Labelled non-POC CANCELLED after NEW within UNRESTED_NEW_MAX_MS
    const w1 = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w1, '2499.9', '2500.1');
    w1.venue.nextCreate = ['accept-new'];
    await stepChecked(w1, 1);
    w1.venue.setRawStatus(aOrders(w1)[0].clientId, 'CANCELLED', 'SELF_TRADE_PREVENTION');
    await stepChecked(w1, 1);
    expect(w1.store.getPair(w1.pairId)!.mode).toBe('STOPPING');
    expect(w1.store.getPair(w1.pairId)!.postOnlyRejects).toBe(0);
    expect(aOrders(w1)[0].closeReason).toBe('cancelled');

    // 2) Labelled non-POC CANCELLED inside the create round trip (PENDING)
    const w2 = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w2, '2499.9', '2500.1');
    w2.venue.nextCreate = ['insta-cancel-labelled'];
    await stepChecked(w2, 2); // tick 1 places & closes; tick 2 decide sees cancelled -> STOPPING
    expect(w2.store.getPair(w2.pairId)!.mode).toBe('STOPPING');
    expect(w2.store.getPair(w2.pairId)!.postOnlyRejects).toBe(0);
    expect(aOrders(w2)[0].closeReason).toBe('cancelled');

    // 3) EXPIRED with empty reason after NEW
    const w3 = bestWorld({ deadlineInMs: 30 * 60_000 });
    setBook(w3, '2499.9', '2500.1');
    w3.venue.nextCreate = ['accept-new'];
    await stepChecked(w3, 1);
    w3.venue.setRawStatus(aOrders(w3)[0].clientId, 'EXPIRED', '');
    await stepChecked(w3, 1);
    expect(w3.store.getPair(w3.pairId)!.mode).toBe('STOPPING');
    expect(w3.store.getPair(w3.pairId)!.postOnlyRejects).toBe(0);
    expect(aOrders(w3)[0].closeReason).toBe('cancelled');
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
