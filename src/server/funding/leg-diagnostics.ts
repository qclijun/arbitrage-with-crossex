/**
 * Per-leg record health for the read-only diagnostics the page shows (ticket 06):
 * how far a leg's records reach, what is missing or conflicting, and when the
 * rolling re-read last ran. Pure, and computed only from the published cache.
 */
import type { CachedHistoryLeg } from '../../core/funding/history-cache';

export interface LegDiagnostics {
  /** The newest settled record: how far this leg's records reach. */
  coveredThrough: number | null;
  /** Missing settlements still open, each with its refill backoff. */
  gaps: number;
  /** Gaps a refill already tried and the venue still did not return. */
  retriedGaps: number;
  /** Settlement keys with unresolved conflicting values. */
  conflicts: number;
  /** When the newest rolling re-read of older history ran; null before the first. */
  reviewedAt: number | null;
}

const NONE: LegDiagnostics = { coveredThrough: null, gaps: 0, retriedGaps: 0, conflicts: 0, reviewedAt: null };

export function legDiagnostics(cached: CachedHistoryLeg | undefined): LegDiagnostics {
  if (!cached) return NONE;
  let coveredThrough = -Infinity;
  let conflicts = 0;
  for (const variants of cached.records.records.values()) {
    // A key with several values is unresolved until one wins two reads; a predicted
    // variant counts too, since the window reports it invalid rather than settled.
    if (variants.length > 1) conflicts += 1;
    for (const record of variants) {
      if (record.event.status === 'settled') coveredThrough = Math.max(coveredThrough, record.event.settledAt);
    }
  }
  const gaps = cached.gaps ?? [];
  return {
    coveredThrough: Number.isFinite(coveredThrough) ? coveredThrough : null,
    gaps: gaps.length,
    retriedGaps: gaps.filter((gap) => gap.attempts > 0).length,
    conflicts,
    // A leg's first read starts the review clock (end null); only a re-read moves the interval.
    reviewedAt: cached.review?.end != null ? cached.review.at : null,
  };
}
