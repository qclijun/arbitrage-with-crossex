import type { RiskSupplement } from './risk';

/** Historical start remains unchanged. Confirmed seconds exclude uncertain intervals
 * and never grow merely because a report or page is read again. */
export function fundingGapSeconds(history: RiskSupplement | null | undefined, now: number): number | null {
  if (!history || typeof history.fundingGapStartedAt !== 'number') return null;
  if (history.fundingGapConfirmedSeconds === undefined) return now - history.fundingGapStartedAt;
  const seconds = history.fundingGapConfirmedSeconds;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
    && typeof history.fundingGapObservedAt === 'number'
    && seconds <= history.fundingGapObservedAt - history.fundingGapStartedAt ? seconds : null;
}

export const fundingGapHistoryDetail = [{ label: 'Collector verified duration lower bound', value: 'UNKNOWN intervals excluded', unit: '',
  reason: 'Confirmed same-gap observations only; UNKNOWN intervals and time after the last verified observation are excluded.' }];
