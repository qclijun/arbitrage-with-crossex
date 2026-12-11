import type { Store } from './db';
import type { DecideCtx } from './decide-context';
import { ENTRY_MAKER_PAUSE_REASON, entrySpreadBelowFloor, entrySpreadBp, isEntrySpreadPauseReason, makerIntentPrice } from './entry-spread';
import type { Action, EntryQuoteFailure, PairRow } from './types';

export interface EntrySpreadSnapshot {
  observedAt: number;
  quantity: string;
  spreadBp: string | null;
  pauseReason: string | null;
  quoteFailure: EntryQuoteFailure | null;
  /** The floor this reading was measured against (still equal to the pair's own). */
  floor: string;
  /** The phase that produced it — a finished deal is described by an earlier one. */
  mode: string;
}

// The reconcile loop is the only writer. Nothing here performs venue reads or
// persists recovery state; after restart the readout stays unknown until a tick.
const latest = new WeakMap<Store, Map<string, EntrySpreadSnapshot>>();

export function recordEntrySpreadSnapshot(store: Store, pair: PairRow, ctx: DecideCtx, quantity: string, now: number, action: Action): string | null {
  if (pair.entryFloorBp == null || !pair.b || !['OPENING', 'CONVERTING'].includes(pair.mode)) return null;
  const priceA = pair.mode === 'CONVERTING' ? ctx.entryQuoteA : makerIntentPrice(pair, ctx, now);
  const intentSpreadBp = entrySpreadBp(pair.a.side, priceA, ctx.entryQuoteB);
  const restingBlocked = action.type === 'cancel' && entrySpreadBelowFloor(pair.a.side, action.order.price, ctx.entryQuoteB, pair.entryFloorBp);
  const snapshotSpreadBp = intentSpreadBp ?? (
    restingBlocked && action.type === 'cancel' && action.reprice === 'entry-floor'
      ? entrySpreadBp(pair.a.side, action.order.price, ctx.entryQuoteB)
      : null
  );
  let entries = latest.get(store);
  if (!entries) latest.set(store, entries = new Map());
  entries.set(pair.id, {
    observedAt: now, quantity, spreadBp: snapshotSpreadBp,
    pauseReason: snapshotSpreadBp === null ? null
      : action.type === 'idle' && isEntrySpreadPauseReason(action.reason) ? action.reason
      : restingBlocked && action.type === 'cancel' && action.reprice === 'entry-floor' ? ENTRY_MAKER_PAUSE_REASON : null,
    quoteFailure: snapshotSpreadBp === null ? ctx.entryQuoteBFailure ?? null : null,
    floor: pair.entryFloorBp, mode: pair.mode,
  });
  return intentSpreadBp;
}

export function readEntrySpreadSnapshot(store: Store, pair: PairRow): EntrySpreadSnapshot | null {
  const snapshot = latest.get(store)?.get(pair.id);
  if (!snapshot || pair.entryFloorBp == null || snapshot.floor !== pair.entryFloorBp) return null;
  const { observedAt, quantity, spreadBp, pauseReason, quoteFailure, floor, mode } = snapshot;
  // A FINISHED deal keeps its last observation: it is the only record of the
  // spread that was live while the deal ran, and dropping it because the mode
  // moved on turned a diagnosable 0-fill deal into two bare UNKNOWNs. The pause
  // notice is NOT carried over — a done deal is not paused right now — and the
  // ACTUAL entry spread still comes from fills alone, never from this snapshot.
  // Every other mode still reads only an observation of ITSELF: a live phase must
  // never be described by a snapshot another phase produced. `mode` says which
  // phase the reading belongs to, so a newer one can never restyle an old number.
  const historical = mode !== pair.mode;
  if (historical && pair.mode !== 'DONE') return null;
  return { observedAt, quantity, spreadBp, pauseReason: historical ? null : pauseReason, quoteFailure: quoteFailure ?? null, floor, mode };
}
