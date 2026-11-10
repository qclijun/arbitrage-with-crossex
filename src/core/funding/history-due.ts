/** When a cached leg needs a read this round; the refresher's only scheduling rule. */
import type { CachedHistoryLeg } from './history-cache';
import { lastSettlement, nextSettlement } from './history';

const MINUTE = 60_000;

/** A venue's own word on a leg's settlement timing, from its current-rate feed. */
export interface SettlementHint { intervalHours: number; nextAt: number | null }

/**
 * Whether a leg needs an incremental read this round: never read, restored, a
 * failed attempt, a read missing the settlement due at its cutoff, an unknown
 * cadence, or a settlement by its cadence or its venue's feed since. A leg not
 * due is carried by its rule at evaluation (`recordsLeg`).
 */
export function legDue(prior: CachedHistoryLeg | undefined, cutoff: number, hint: SettlementHint | null): boolean {
  const leg = prior?.leg;
  const head = prior?.records.head;
  if (!prior || !leg || !head || head.restored || leg.lastAttempt?.outcome !== 'success') return true;
  // The venue had not posted the settlement at the read's cutoff yet: read until it shows.
  const last = lastSettlement(leg, prior.cutoff);
  if (last !== null && !prior.records.records.has(`${last}:regular`)) return true;
  if (prior.cutoff >= cutoff) return false;
  const byRule = nextSettlement(leg, prior.cutoff);
  if (byRule === null) return true;
  const feedNext = hint?.nextAt != null && hint.nextAt > prior.cutoff ? hint.nextAt : null;
  // The feed's last settlement, when it is after the read: the cadence changed under it.
  if (feedNext !== null && feedNext - hint!.intervalHours * 60 * MINUTE > prior.cutoff) return true;
  return Math.min(byRule, feedNext ?? Infinity) <= cutoff;
}
