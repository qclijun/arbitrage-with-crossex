/** Shared pure-decide fixtures for the engine-decide*.test.ts suites. */
import type { OrderRow, PairRow } from '../../src/engine/types';
import type { DecideCtx } from '../../src/engine/decide';
import { legSpec, A_CONTRACT, B_CONTRACT } from './engine-sim';

export const ctx: DecideCtx = { touchA: '2500', bestA: '2500', bookOutageObservedAt: null, refB: '2500', refA: '2500', maxClip: '1000000' };

export function pairRow(over?: Partial<PairRow>): PairRow {
  return {
    id: 'p1',
    mode: 'OPENING',
    a: legSpec(A_CONTRACT, 'BUY'),
    b: legSpec(B_CONTRACT, 'SELL'),
    targetQty: '0.152',
    limitPrice: '2500',
    pricePolicy: 'fixed',
    autoPricePolicy: 'touch',
    deadlineAt: null,
    makerNotBefore: 0,
    hedgeNotBefore: 0,
    pocRejects: 0,
    hedgeRejectStreak: 0,
    repriceCount: 0, entryFloorRepriceCount: 0,
    lastMakerPlacementAt: 0,
    postOnlyRejects: 0,
    bookOutageStartedAt: 0,
        maxClip: null,
    clipBandBp: null,
    repegBehindBp: null,
    repegAutoBp: null,
    repegNotBefore: 0,
    haltKind: null,
    haltReason: null,
    reportJson: null,
    createdAt: 0,
    ...over,
  };
}

export function order(over: Partial<OrderRow>): OrderRow {
  return {
    pairId: 'p1',
    leg: 'A',
    seq: 1,
    clientId: 't-p1.A1',
    kind: 'maker',
    side: 'BUY',
    qty: '0.152',
    price: '2500',
    tif: 'poc',
    state: 'OPEN',
    venueOrderId: 'V1',
    cumQty: '0',
    avgFillPrice: '0',
    closeReason: null,
    cancelRequested: 0,
    quarantinedStatus: null,
    venueReason: null,
    readFailStreak: 0,
    venueAck: 2,
    createdAt: 0,
    resolvedAt: null,
    ...over,
  };
}

/** A leg-B hedge row (taker IOC), so freeze cases can be exercised without a maker. */
export function hedgeOrder(over?: Partial<OrderRow>): OrderRow {
  return order({
    leg: 'B',
    seq: 2,
    clientId: 't-p1.B2',
    kind: 'taker',
    side: 'SELL',
    price: null,
    tif: 'ioc',
    ...over,
  });
}
