/** When a cached leg needs a read this round; the refresher's only scheduling rule. */
import type { CachedHistoryLeg } from './history-cache';
import { lastSettlement, nextSettlement } from './history';

const MINUTE = 60_000;

/** A venue's own word on a leg's settlement timing, from its current-rate feed. */
export interface SettlementHint { intervalHours: number; nextAt: number | null }

/**
 * Whether a leg needs a read this round. Not due: read at this cutoff already,
 * or nothing has settled since its read — then `carried` proves the read still
 * covers this cutoff. Due: never read, restored, a failed or partial attempt,
 * a read missing the settlement due at its cutoff, an unknown cadence, or a
 * settlement by its cadence or its venue's feed since. `resumes`: the leg has an
 * unfinished staged backfill, which continues by itself, so its failure alone
 * does not repeat a recent read already made at this cutoff.
 */
export function legDue(prior: CachedHistoryLeg | undefined, cutoff: number, hint: SettlementHint | null, now: number,
  resumes = false): { due: true } | { due: false; carried?: NonNullable<CachedHistoryLeg['carried']> } {
  const leg = prior?.leg;
  if (!prior || !leg || leg.restored || leg.verifiedAt === null) return { due: true };
  if (leg.lastAttempt?.outcome !== 'success' && !(resumes && prior.cutoff >= cutoff)) return { due: true };
  // The venue had not posted the settlement at the read's cutoff yet: read until it shows.
  const last = lastSettlement(leg, prior.cutoff);
  if (last !== null && !leg.events.some((event) => event.settledAt === last && event.kind === 'regular')) return { due: true };
  if (prior.cutoff >= cutoff) return { due: false };
  const byRule = nextSettlement(leg, prior.cutoff);
  if (byRule === null) return { due: true };
  const feedNext = hint?.nextAt != null && hint.nextAt > prior.cutoff ? hint.nextAt : null;
  // The feed's last settlement, when it is after the read: the cadence changed under it.
  if (feedNext !== null && feedNext - hint!.intervalHours * 60 * MINUTE > prior.cutoff) return { due: true };
  const next = Math.min(byRule, feedNext ?? Infinity);
  if (next <= cutoff) return { due: true };
  return { due: false, carried: { from: prior.cutoff, cutoff, next, at: now,
    evidence: `next-settlement-v1;rule=${byRule}${feedNext !== null ? `;feed=${feedNext}/${hint!.intervalHours}h` : ''}` } };
}
