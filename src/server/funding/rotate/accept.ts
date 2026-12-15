import { createHash } from 'node:crypto';
import { CoreError } from '../../../core/errors';
import type { Admitted } from '../../../engine/admission';
import type { Store } from '../../../engine/db';
import { project } from '../../../engine/decide';
import { readEntrySpreadSnapshot } from '../../../engine/entry-spread-observation';
import { fx, fxMax, fxStr, FX_ZERO } from '../../../engine/fx';
import type { RotateIntentRow } from '../../../engine/rotate-intents';
import type { PairRow } from '../../../engine/types';
import type { RotateDealPlan } from './judge';
import { activeDealsOn } from '../../manualConflicts';
import type { RotateAcceptBody, RotatePreviewContent, RotateReceiptDto } from './request';
import type { RotatePreview } from './previews';

export type { RotateAcceptBody };

const INTENT_ID = /^[a-zA-Z0-9-]{6,36}$/;

export function parseRotateAcceptBody(body: unknown): RotateAcceptBody {
  const b = (body ?? {}) as Record<string, unknown>;
  const bad = (message: string) => new CoreError(message, 'validation');
  if (typeof b.intentId !== 'string' || !INTENT_ID.test(b.intentId)) {
    throw bad('intentId must be 6-36 chars of [a-zA-Z0-9-]');
  }
  if (typeof b.previewId !== 'string' || typeof b.contentHash !== 'string') {
    throw bad('previewId and contentHash are required');
  }
  if (typeof b.authorizeConversion !== 'boolean' || typeof b.acknowledgeRisks !== 'boolean') {
    throw bad('authorizeConversion and acknowledgeRisks must be true or false');
  }
  return {
    intentId: b.intentId,
    previewId: b.previewId,
    contentHash: b.contentHash,
    authorizeConversion: b.authorizeConversion,
    acknowledgeRisks: b.acknowledgeRisks,
  };
}

export const rotateFingerprintOf = (b: RotateAcceptBody): string =>
  createHash('sha256')
    .update(JSON.stringify([b.previewId, b.contentHash, b.authorizeConversion, b.acknowledgeRisks]))
    .digest('hex');

export type RotateWriteOutcome =
  | { kind: 'accepted' | 'existing'; intent: RotateIntentRow }
  | { kind: 'preview-consumed' }
  | { kind: 'conflict'; deals: string[] }
  | { kind: 'lock-busy'; message: string };

function dealRow(
  id: string,
  plan: RotateDealPlan,
  preview: RotatePreview,
  intentId: string,
  toSliceId: string,
  now: number,
): PairRow {
  const isTaker = preview.request.execution === 'both-taker';
  return {
    id,
    mode: isTaker ? 'CONVERTING' : 'OPENING',
    a: plan.a,
    b: plan.b,
    targetQty: plan.qty,
    limitPrice: isTaker ? null : plan.price,
    entryFloorBp: preview.judgement.content.entryFloorBp,
    pricePolicy: isTaker ? 'best' : (preview.judgement.content.makerPricing === 'fixed' ? 'fixed' : 'best'),
    autoPricePolicy: 'best',
    deadlineAt: isTaker ? null : now + plan.timeoutSec * 1000,
    makerNotBefore: 0,
    hedgeNotBefore: 0,
    pocRejects: 0,
    hedgeRejectStreak: 0,
    repriceCount: 0,
    entryFloorRepriceCount: 0,
    lastMakerPlacementAt: 0,
    postOnlyRejects: 0,
    bookOutageStartedAt: 0,
    maxClip: null,
    clipBandBp: null,
    haltReason: null,
    reportJson: null,
    createdAt: now,
    repegBehindBp: null,
    repegAutoBp: null,
    repegNotBefore: 0,
    haltKind: null,
    purpose: 'funding-two-leg',
    purposeContext: JSON.stringify({
      kind: 'rotate',
      intentId,
      fromSliceId: plan.fromSliceId,
      toSliceId,
      toAction: plan.targetMode === 'add' ? 'add' : 'open',
      candidateId: preview.judgement.content.candidateId,
    }),
    // Only the newly opened changed leg ever owns leverage; old changed leg and retained leg are untouched.
    leverage: [
      { leg: plan.newDealLeg, target: plan.newLegLeverage, state: 'pending', previous: null, detail: null },
    ],
  };
}

export function writeRotateIntent(
  store: Store,
  locks: () => string | null,
  preview: RotatePreview,
  plan: RotateDealPlan,
  body: RotateAcceptBody,
  now: number,
): Admitted<RotateWriteOutcome> {
  return store.admission.admit<RotateWriteOutcome>(preview.generation, () => {
    const existing = store.rotateIntents.get(body.intentId);
    if (existing) return { kind: 'existing', intent: existing };
    if (store.rotateIntents.byPreview(preview.id)) return { kind: 'preview-consumed' };
    const lockMsg = locks();
    if (lockMsg) return { kind: 'lock-busy', message: lockMsg };
    const involved = Object.keys(plan.observed);
    const deals = activeDealsOn(store, involved);
    if (deals.length) return { kind: 'conflict', deals };

    const dealId = `ri-${body.intentId}`;
    const toAction: 'open' | 'add' = plan.targetMode === 'add' ? 'add' : 'open';
    const toSliceId = toAction === 'add' ? plan.targetSliceId! : `rs-${body.intentId}`;

    if (toAction === 'open') {
      store.slices.create({
        id: toSliceId,
        kind: 'funding-two-leg',
        now,
        observed: plan.observed,
        source: {
          kind: 'rotate',
          intentId: body.intentId,
          fromSliceId: plan.fromSliceId,
          candidateId: preview.judgement.content.candidateId,
        },
        legs: [
          { leg: 'short', contract: plan.shortContract, side: 'short' },
          { leg: 'long', contract: plan.longContract, side: 'long' },
        ],
      });
    } else if (store.slices.hasActiveDeal(toSliceId)) {
      return { kind: 'lock-busy', message: `target slice ${toSliceId} has an active deal in flight` };
    }

    store.createPair(dealRow(dealId, plan, preview, body.intentId, toSliceId, now));
    store.slices.attachRotation({
      dealId,
      fromSliceId: plan.fromSliceId,
      toSliceId,
      toAction,
    });
    const intent: RotateIntentRow = {
      id: body.intentId,
      fingerprint: rotateFingerprintOf(body),
      previewId: preview.id,
      fromSliceId: plan.fromSliceId,
      toSliceId,
      toAction,
      dealId,
      content: preview.judgement.content,
      acceptedAt: now,
    };
    store.rotateIntents.insert(intent);
    return { kind: 'accepted', intent };
  });
}

export function rotateReceipt(store: Store, intent: RotateIntentRow): RotateReceiptDto {
  const pair = store.getPair(intent.dealId)!;
  const orders = store.listOrders(pair.id);
  const p = project(pair, orders);
  const rotation = store.slices.rotationOf(pair.id);
  const oldDealLeg = rotation?.oldDealLeg ?? (pair.a.reduceOnly ? 'A' : 'B');
  const newDealLeg = rotation?.newDealLeg ?? (oldDealLeg === 'A' ? 'B' : 'A');
  const oldFilled = oldDealLeg === 'A' ? p.aFilled : p.bFilled;
  const newFilled = newDealLeg === 'A' ? p.aFilled : p.bFilled;
  return {
    intentId: intent.id,
    dealId: intent.dealId,
    fromSliceId: intent.fromSliceId,
    toSliceId: intent.toSliceId,
    toAction: intent.toAction,
    acceptedAt: intent.acceptedAt,
    content: intent.content as RotatePreviewContent,
    deal: {
      ...(pair.entryFloorBp != null ? { entryFloorBp: pair.entryFloorBp, entrySpread: readEntrySpreadSnapshot(store, pair) } : {}),
      mode: pair.mode,
      deadlineAt: pair.deadlineAt,
      targetQty: pair.targetQty,
      aFilled: p.aFilled,
      bFilled: p.bFilled,
      aAvgFill: store.avgFillPrice(pair.id, 'A'),
      bAvgFill: store.avgFillPrice(pair.id, 'B'),
      oldFilled,
      newFilled,
      migratedQty: rotation?.migratedQty ?? '0',
      aReserved: p.aReserved,
      bReserved: p.bReserved,
      aUnfilled: fxStr(fxMax(FX_ZERO, fx(pair.targetQty) - fx(p.aFilled))),
      filledGap: fxStr(fx(p.aFilled) - fx(p.bFilled)),
      unhedged: p.unhedged,
      haltReason: pair.haltReason,
      leverage: pair.leverage ?? null,
      report: pair.reportJson ? JSON.parse(pair.reportJson) : null,
      orders: orders.map((o) => ({
        clientId: o.clientId,
        leg: o.leg,
        kind: o.kind,
        side: o.side,
        qty: o.qty,
        cumQty: o.cumQty,
        avgFillPrice: o.avgFillPrice,
        state: o.state,
        closeReason: o.closeReason,
        quarantinedStatus: o.quarantinedStatus,
        venueReason: o.venueReason,
      })),
    },
  };
}
