import { cmp, exact, sign } from './exact';
import type { RotateCategory, RotateMarginStatus } from './rotate-types';

const PRIORITY: readonly RotateCategory[] = [
  'IMPROVING',
  'PASS',
  'RISK_REDUCTION_ONLY',
  'WARN',
  'HOLD',
  'BLOCKED',
  'UNKNOWN',
];

export function classifyRotationCategory(input: {
  marginStatus: RotateMarginStatus;
  aprStatus: 'known' | 'unknown';
  dailyDeltaUsd: string | null;
  horizonDeltaUsd: string | null;
  hasCriticalMissing: boolean;
}): RotateCategory {
  if (input.hasCriticalMissing || input.marginStatus === 'UNKNOWN' || input.aprStatus === 'unknown') {
    return 'UNKNOWN';
  }
  if (input.marginStatus === 'BLOCKED') return 'BLOCKED';
  const daily = input.dailyDeltaUsd === null ? null : exact(input.dailyDeltaUsd);
  const delta = input.horizonDeltaUsd === null ? null : exact(input.horizonDeltaUsd);
  if (!daily || !delta) return 'UNKNOWN';
  if (input.marginStatus === 'RISK_REDUCTION_ONLY') return 'RISK_REDUCTION_ONLY';
  if (sign(daily) <= 0 || sign(delta) <= 0) return 'HOLD';
  if (input.marginStatus === 'WARN') return 'WARN';
  return input.marginStatus === 'IMPROVING' ? 'IMPROVING' : 'PASS';
}

/**
 * Ranks rotation candidates deterministically:
 * actionable categories come first (`IMPROVING > PASS > RISK_REDUCTION_ONLY > WARN > HOLD > BLOCKED`),
 * and `UNKNOWN` candidates are strictly sorted to the bottom.
 */
export function filterAndRankRotationCandidates<T extends { category: RotateCategory; dailyDeltaUsd: string | null; horizonDeltaUsd?: string | null }>(
  items: readonly T[],
): T[] {
  return [...items].sort((a, b) => {
    const pDiff = PRIORITY.indexOf(a.category) - PRIORITY.indexOf(b.category);
    if (pDiff !== 0) return pDiff;
    if (a.category === 'UNKNOWN') return 0;
    const aRaw = a.horizonDeltaUsd ?? a.dailyDeltaUsd;
    const bRaw = b.horizonDeltaUsd ?? b.dailyDeltaUsd;
    const aExact = aRaw === null ? null : exact(aRaw);
    const bExact = bRaw === null ? null : exact(bRaw);
    if (!aExact && !bExact) return 0;
    if (!aExact) return 1;
    if (!bExact) return -1;
    return cmp(bExact, aExact);
  });
}
