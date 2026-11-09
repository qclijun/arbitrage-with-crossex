/**
 * A staged backfill job the venue keeps answering badly at one page would hold
 * that job, and the long windows it proves, forever. A new job at a later
 * cutoff asks for different pages, so a job is dropped after `rounds`
 * consecutive content failures at one position. Process memory only.
 */
import type { HistoryAttemptReason } from './history-cache';
import type { CollectionProgress } from './history-collection';

/** Failures from a page's content, not the network or the budget: retrying the same request repeats them. */
const STALLING: ReadonlySet<HistoryAttemptReason> = new Set(['source-error', 'pagination-stalled', 'settlement-unnormalized']);

/** Returns whether the leg's job, after this attempt, should be dropped. */
export function backfillStallTracker(rounds: number) {
  const stalls = new Map<string, { at: string; rounds: number }>();
  return (id: string, job: CollectionProgress, reason: HistoryAttemptReason | null): boolean => {
    const at = reason && STALLING.has(reason) && !job.done ? `${job.cutoff}:${job.segment}:${job.cursor}` : null;
    const count = at && stalls.get(id)?.at === at ? stalls.get(id)!.rounds + 1 : 1;
    if (at && count < rounds) stalls.set(id, { at, rounds: count });
    else stalls.delete(id);
    return at !== null && count >= rounds;
  };
}
