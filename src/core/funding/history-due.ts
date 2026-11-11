/** When a cached leg needs a read this round; the refresher's only scheduling rule. */
import type { CachedHistoryLeg } from './history-cache';
import { lastSettlement, nextSettlement } from './history';
import { missingSettlements, recordsLeg } from './history-records';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** A venue's own word on a leg's settlement timing, from its current-rate feed. */
export interface SettlementHint { intervalHours: number; nextAt: number | null }

/**
 * Whether a leg needs an incremental read this round: never read, restored, a
 * failed attempt, a read missing the settlement due at its cutoff, an unknown
 * cadence, or a settlement by its cadence or its venue's feed since. A leg whose
 * records reach the cutoff (see `recordsLeg`) is not read again for nothing.
 */
export function legDue(prior: CachedHistoryLeg | undefined, cutoff: number, hint: SettlementHint | null): boolean {
  const leg = prior?.leg;
  const head = prior?.records.head;
  if (!prior || !leg || !head || head.restored || leg.lastAttempt?.outcome !== 'success') return true;
  // The venue had not posted the settlement at the read's cutoff yet, or only a
  // restored read had it: read until a read of this process returns it.
  const last = lastSettlement(leg, prior.cutoff);
  if (last !== null && !prior.records.records.get(`${last}:regular`)?.some((record) => !record.restored)) return true;
  if (prior.cutoff >= cutoff) return false;
  const byRule = nextSettlement(leg, prior.cutoff);
  if (byRule === null) return true;
  const feedNext = hint?.nextAt != null && hint.nextAt > prior.cutoff ? hint.nextAt : null;
  // The feed's last settlement, when it is after the read: the cadence changed under it.
  if (feedNext !== null && feedNext - hint!.intervalHours * 60 * MINUTE > prior.cutoff) return true;
  return Math.min(byRule, feedNext ?? Infinity) <= cutoff;
}

/** A settlement the leg's rules expect inside its proven ranges that no read has returned; refilled by reading (before, after]. */
export interface HistoryGap { settledAt: number; before: number; after: number; foundAt: number; triedAt: number | null; attempts: number }

/**
 * The leg's gaps at `at`, by the same rules its windows are evaluated with: a
 * known gap keeps its refill state; a filled one, or one a changed cadence no
 * longer expects, drops it.
 */
export function registerGaps(cached: CachedHistoryLeg, at: number): HistoryGap[] {
  const head = cached.records.head;
  if (!head) return [];
  const known = new Map((cached.gaps ?? []).map((gap) => [gap.settledAt, gap]));
  return missingSettlements(cached.records, recordsLeg(cached.leg, cached.records, head.cutoff).leg.rules).map((gap) => {
    const was = known.get(gap.settledAt);
    return { ...gap, foundAt: was?.foundAt ?? at, triedAt: was?.triedAt ?? null, attempts: was?.attempts ?? 0 };
  });
}

/**
 * Whether a gap found before this round is due a refill: next round first, then
 * twice the wait after each failed one, at most a day.
 */
export function gapDue(gap: HistoryGap, startedAt: number, intervalMs: number): boolean {
  if (gap.foundAt >= startedAt) return false;
  if (gap.triedAt === null) return true;
  // Rounds start a little after their interval mark; half an interval absorbs that jitter.
  return startedAt - gap.triedAt >= Math.min(intervalMs * 2 ** (gap.attempts - 1), DAY) - intervalMs / 2;
}
