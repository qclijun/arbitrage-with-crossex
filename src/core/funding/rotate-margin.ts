import { ZERO, add, cmp, decimal, div, exact, mul, sign, sub, type Exact } from './exact';
import type { RotateMarginInput, RotateMarginResult, RotateMarginStatus } from './rotate-types';

export const ROTATE_IM_HARD_FLOOR = '1.05';
export const ROTATE_IM_WARN_FLOOR = '1.15';

const HARD = exact(ROTATE_IM_HARD_FLOOR)!;
const WARN = exact(ROTATE_IM_WARN_FLOOR)!;
const ONE = exact('1')!;

function maxExact(a: Exact, b: Exact): Exact {
  return cmp(a, b) >= 0 ? a : b;
}

function minExact(a: Exact, b: Exact): Exact {
  return cmp(a, b) <= 0 ? a : b;
}

function unknownResult(
  partial: Partial<RotateMarginResult>,
  reason: string,
): RotateMarginResult {
  return {
    status: 'UNKNOWN',
    beforeImUsd: partial.beforeImUsd ?? null,
    peakImUsd: partial.peakImUsd ?? null,
    afterImUsd: partial.afterImUsd ?? null,
    releasedImUsd: partial.releasedImUsd ?? null,
    newLegImUsd: partial.newLegImUsd ?? null,
    entryReserveUsd: partial.entryReserveUsd ?? null,
    availableBeforeUsd: partial.availableBeforeUsd ?? null,
    availableAfterReserveUsd: partial.availableAfterReserveUsd ?? null,
    beforeCoverage: partial.beforeCoverage ?? null,
    peakCoverage: partial.peakCoverage ?? null,
    afterCoverage: partial.afterCoverage ?? null,
    buffer105: partial.buffer105 ?? { before: null, peak: null, after: null },
    buffer115: partial.buffer115 ?? { before: null, peak: null, after: null },
    reason,
  };
}

/**
 * Pure margin & IM coverage/buffer simulation across Maker/Taker directions:
 * - New leg Maker: `beforeIm + newLegIm`
 * - Old leg Maker: `max(beforeIm, afterIm)`
 * - Both-taker, old first: `max(beforeIm, afterIm)`
 * - Both-taker, new first: `max(beforeIm, afterIm) + min(1, maxClip / qty) * newLegIm`
 * Hard block only when `availableAfterReserve < 0 || peakCov < 1.05 || afterCov < 1.05`.
 */
export function simulateRotationMargin(input: RotateMarginInput): RotateMarginResult {
  const mb = input.marginBalanceUsd === null ? null : exact(input.marginBalanceUsd);
  const im = input.initialMarginUsd === null ? null : exact(input.initialMarginUsd);
  const avail = input.availableMarginUsd === null ? null : exact(input.availableMarginUsd);
  const qty = input.rotateQty === null ? null : exact(input.rotateQty);
  const newNotional = input.newNotionalUsd === null ? null : exact(input.newNotionalUsd);
  const newLev = input.newLegLeverage === null ? null : exact(input.newLegLeverage);
  const reserve = input.entryReserveUsd === null ? null : exact(input.entryReserveUsd);

  const beforeCov = mb && im && sign(im) > 0 ? div(mb, im) : null;
  const beforeBuf105 = mb && im ? sub(mb, mul(HARD, im)) : null;
  const beforeBuf115 = mb && im ? sub(mb, mul(WARN, im)) : null;

  const basePartial: Partial<RotateMarginResult> = {
    beforeImUsd: im ? decimal(im, 2) : null,
    entryReserveUsd: reserve ? decimal(reserve, 2) : null,
    availableBeforeUsd: avail ? decimal(avail, 2) : null,
    beforeCoverage: beforeCov ? decimal(beforeCov, 4) : null,
    buffer105: { before: beforeBuf105 ? decimal(beforeBuf105, 2) : null, peak: null, after: null },
    buffer115: { before: beforeBuf115 ? decimal(beforeBuf115, 2) : null, peak: null, after: null },
  };

  if (!mb || !im || !avail || !qty || !newNotional || !newLev || !reserve || sign(im) <= 0 || sign(qty) <= 0 || sign(newLev) <= 0) {
    return unknownResult(basePartial, 'account margin, sizing, leverage, or cost reserve is unknown');
  }
  if (!input.oldPosition) {
    return unknownResult(basePartial, 'live old changed leg position missing');
  }
  const oldPosQty = exact(input.oldPosition.qty);
  const oldPosIm = exact(input.oldPosition.initialMarginUsd);
  if (!oldPosQty || !oldPosIm || sign(oldPosQty) <= 0 || sign(oldPosIm) <= 0 || cmp(qty, oldPosQty) > 0) {
    return unknownResult(basePartial, 'live old changed leg IM or quantity is missing or insufficient');
  }

  const releasedIm = div(mul(oldPosIm, qty), oldPosQty);
  if (cmp(im, releasedIm) < 0) {
    return unknownResult(basePartial, 'released IM exceeds account initial margin');
  }

  let newLegIm = div(newNotional, newLev);
  let existingImDelta = ZERO;
  if (input.existingNewPosition) {
    const exQty = exact(input.existingNewPosition.qty);
    const exVal = exact(input.existingNewPosition.positionValueUsd);
    const exIm = exact(input.existingNewPosition.initialMarginUsd);
    const exLev = exact(input.existingNewPosition.leverage);
    if (!exQty || !exVal || !exIm || !exLev || sign(exQty) <= 0 || sign(exVal) <= 0 || sign(exIm) <= 0 || sign(exLev) <= 0) {
      return unknownResult(basePartial, 'existing new-contract position margin fields unreadable');
    }
    const sizedAmount = maxExact(newNotional, div(mul(qty, exVal), exQty));
    // When keeping existing leverage, retain any higher tier IM rate; when changing leverage, engine sets newLev before placing.
    const rate = cmp(exLev, newLev) === 0 ? maxExact(div(exIm, exVal), div(ONE, newLev)) : div(ONE, newLev);
    newLegIm = mul(sizedAmount, rate);
    if (cmp(exLev, newLev) !== 0) {
      // Pre-order leverage reduction raises IM on the already-held position immediately.
      existingImDelta = maxExact(ZERO, sub(div(exVal, newLev), exIm));
    }
  }

  const baseIm = add(im, existingImDelta);
  const afterIm = add(sub(baseIm, releasedIm), newLegIm);
  if (sign(afterIm) <= 0) {
    return unknownResult(basePartial, 'post-rotation initial margin is non-positive');
  }

  let peakIm: Exact;
  if (input.execution === 'maker') {
    peakIm = input.leadLeg === 'new' ? add(baseIm, newLegIm) : maxExact(baseIm, afterIm);
  } else if (input.leadLeg === 'old') {
    peakIm = maxExact(baseIm, afterIm);
  } else {
    const clip = input.maxClipQty ? exact(input.maxClipQty) : null;
    const ratio = clip && sign(clip) > 0 ? minExact(ONE, div(clip, qty)) : ONE;
    peakIm = add(maxExact(baseIm, afterIm), mul(ratio, newLegIm));
  }

  const peakIncrease = maxExact(ZERO, sub(peakIm, im));
  const availableAfterReserve = sub(sub(avail, peakIncrease), reserve);
  const equityAfterReserve = sub(mb, reserve);
  const peakCov = div(equityAfterReserve, peakIm);
  const afterCov = div(equityAfterReserve, afterIm);

  const peakBuf105 = sub(equityAfterReserve, mul(HARD, peakIm));
  const afterBuf105 = sub(equityAfterReserve, mul(HARD, afterIm));
  const peakBuf115 = sub(equityAfterReserve, mul(WARN, peakIm));
  const afterBuf115 = sub(equityAfterReserve, mul(WARN, afterIm));

  let status: RotateMarginStatus;
  let reason: string | null = null;
  if (sign(availableAfterReserve) < 0 || cmp(peakCov, HARD) < 0 || cmp(afterCov, HARD) < 0) {
    status = 'BLOCKED';
    reason = sign(availableAfterReserve) < 0
      ? `available margin after peak IM & fee reserve is ${decimal(availableAfterReserve, 2)} (< 0)`
      : `IM coverage falls below ${ROTATE_IM_HARD_FLOOR}x (peak ${decimal(peakCov, 3)}x, after ${decimal(afterCov, 3)}x)`;
  } else if (cmp(beforeCov!, WARN) < 0 && cmp(afterCov, beforeCov!) > 0) {
    status = 'RISK_REDUCTION_ONLY';
    reason = `account is below ${ROTATE_IM_WARN_FLOOR}x warning threshold but rotation improves coverage (${decimal(beforeCov!, 3)}x -> ${decimal(afterCov, 3)}x)`;
  } else if (cmp(peakCov, WARN) < 0 || cmp(afterCov, WARN) < 0) {
    status = 'WARN';
    reason = `IM coverage enters [${ROTATE_IM_HARD_FLOOR}, ${ROTATE_IM_WARN_FLOOR}) warning zone (peak ${decimal(peakCov, 3)}x, after ${decimal(afterCov, 3)}x)`;
  } else {
    status = cmp(afterBuf115, beforeBuf115!) > 0 ? 'IMPROVING' : 'PASS';
  }

  return {
    status,
    beforeImUsd: decimal(im, 2),
    peakImUsd: decimal(peakIm, 2),
    afterImUsd: decimal(afterIm, 2),
    releasedImUsd: decimal(releasedIm, 2),
    newLegImUsd: decimal(newLegIm, 2),
    entryReserveUsd: decimal(reserve, 2),
    availableBeforeUsd: decimal(avail, 2),
    availableAfterReserveUsd: decimal(availableAfterReserve, 2),
    beforeCoverage: decimal(beforeCov!, 4),
    peakCoverage: decimal(peakCov, 4),
    afterCoverage: decimal(afterCov, 4),
    buffer105: {
      before: decimal(beforeBuf105!, 2),
      peak: decimal(peakBuf105, 2),
      after: decimal(afterBuf105, 2),
    },
    buffer115: {
      before: decimal(beforeBuf115!, 2),
      peak: decimal(peakBuf115, 2),
      after: decimal(afterBuf115, 2),
    },
    reason,
  };
}
