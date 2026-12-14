import type { LoopDeps } from './loop';
import { makerFastPoll } from './maker-fast-poll';
import { processSliceClaims } from './slice-claims';
import { TUNING, type Action } from './types';

export const SLEEP_GAP_MS = 60_000;
export type SleepGap = { fromMs: number; toMs: number };

/** Both regular and quote-driven checks run on the same reconcile writer. A quote
 * wake checks its deal and preserves the timer for the rest of the book. */
export function startLoopScheduler(
  deps: LoopDeps, tickPair: (deps: LoopDeps, pairId: string) => Promise<Action>, opts?: { signal?: AbortSignal },
): { wake: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let scheduledAt: number | null = null;
  let running = false;
  let wakeQueued = false;
  let quoteCheckQueued = false;
  const ready = new Set<string>();

  const arm = (delay: number): void => {
    if (timer) clearTimeout(timer);
    scheduledAt = Math.min(scheduledAt ?? Infinity, deps.clock.now() + delay);
    timer = setTimeout(run, delay);
  };

  const wake = (): void => {
    if (opts?.signal?.aborted) return;
    if (running) {
      wakeQueued = true;
      return;
    }
    arm(0);
  };

  const scheduleReady = (): void => {
    if (running || quoteCheckQueued || ready.size === 0 || opts?.signal?.aborted) return;
    quoteCheckQueued = true;
    setImmediate(() => {
      quoteCheckQueued = false;
      void run(false);
    });
  };

  const wakePair = (pairId: string): void => {
    if (opts?.signal?.aborted) return;
    ready.add(pairId);
    scheduleReady();
  };

  const tickDeps: LoopDeps = {
    ...deps,
    wakeOnEntryQuote: wakePair,
    wakeOnMakerQuote: wakePair,
  };

  const flagSleep = (): void => {
    const firedAt = deps.clock.now();
    const due = scheduledAt;
    scheduledAt = null;
    if (due === null || firedAt - due <= SLEEP_GAP_MS) return;
    try {
      deps.onSleep?.({ fromMs: due, toMs: firedAt });
    } catch (err) {
      console.error('[engine] sleep handler failed', err);
    }
  };

  async function run(fullPass = true): Promise<void> {
    if (fullPass) timer = null;
    if (opts?.signal?.aborted) return;
    if (running) {
      if (fullPass) wakeQueued = true;
      return;
    }
    if (!fullPass && ready.size === 0) return;
    running = true;
    if (fullPass) flagSleep();
    let acted = false;
    let makerOpen = false;
    let earliestRetryAt = Infinity;
    const fast = deps.tuning?.FAST_TICK_MS ?? TUNING.FAST_TICK_MS;
    const checked = new Set<string>();

    const checkPair = async (pairId: string): Promise<void> => {
      if (opts?.signal?.aborted) return;
      ready.delete(pairId);
      checked.add(pairId);
      try {
        const checkStartedAt = deps.clock.now();
        const action = await tickPair(tickDeps, pairId);
        if (action.type !== 'idle') acted = true;
        else if (makerFastPoll(deps.makerFastPoll, deps.store, pairId)) makerOpen = true;
        // A synchronous reject or insta-cancel sets the cooldown during the place tick.
        if ((action.type === 'place' && action.kind === 'maker') ||
            (action.type === 'idle' && action.reason === 'maker backoff')) {
          const pair = deps.store.getPair(pairId);
          if (pair && pair.makerNotBefore > checkStartedAt) {
            earliestRetryAt = Math.min(earliestRetryAt, pair.makerNotBefore);
          }
        }
      } catch (err) {
        if (opts?.signal?.aborted) return;
        try {
          deps.store.alert('error', pairId, `Deal check failed and retries on its own: ${(err as Error).message}`, deps.clock.now());
        } catch {
          console.error(`[engine] tick failed for ${pairId} (alert write also failed)`, err);
        }
      }
    };

    const checkReady = async (): Promise<void> => {
      // A completion arriving during these checks can wait for the next boundary.
      for (const pairId of [...ready]) await checkPair(pairId);
    };

    try {
      if (fullPass) {
        for (const pair of deps.store.listPairs({ activeOnly: true })) {
          if (ready.size > 0) await checkReady();
          if (!checked.has(pair.id)) await checkPair(pair.id);
        }
      }
      if (ready.size > 0) await checkReady();
      if (fullPass && deps.readClaimEvidence && !opts?.signal?.aborted) {
        await processSliceClaims(deps.store, deps.readClaimEvidence, () => deps.clock.now());
      }
    } catch (err) {
      console.error('[engine] loop pass failed', err);
    } finally {
      running = false;
      if (opts?.signal?.aborted) return;
      if (wakeQueued) {
        wakeQueued = false;
        arm(0);
      } else {
        // Later deals and claim reads may already have consumed this cooldown.
        const now = deps.clock.now();
        const idleDelay = makerOpen ? deps.makerFastPollMs ?? fast : deps.tuning?.TICK_MS ?? TUNING.TICK_MS;
        const baseDelay = acted ? fast : fullPass ? idleDelay : Infinity;
        const nextAt = Math.min(now + baseDelay, earliestRetryAt);
        if (fullPass || nextAt < (scheduledAt ?? Infinity)) arm(Math.max(0, nextAt - now));
      }
      scheduleReady();
    }
  }

  // Book fills left pending by an interrupted pass, including finished deals.
  try {
    deps.store.slices.bookPending(deps.clock.now());
  } catch (err) {
    console.error('[engine] slice catch-up booking failed', err);
  }
  void run();
  return { wake };
}
