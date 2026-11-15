import type { Store } from './db';
import type { DecideCtx } from './decide-context';
import { ENTRY_MAKER_PAUSE_REASON, entrySpreadBelowFloor, entrySpreadBp, isEntrySpreadPauseReason, makerIntentPrice } from './entry-spread';
import type { Action, PairRow } from './types';

export interface EntrySpreadSnapshot {
  observedAt: number;
  quantity: string;
  spreadBp: string | null;
  pauseReason: string | null;
}

// The reconcile loop is the only writer. Nothing here performs venue reads or
// persists recovery state; after restart the readout stays unknown until a tick.
const latest = new WeakMap<Store, Map<string, EntrySpreadSnapshot & { floor: string; mode: string }>>();

export function recordEntrySpreadSnapshot(store: Store, pair: PairRow, ctx: DecideCtx, quantity: string, now: number, action: Action): string | null {
  if (pair.entryFloorBp == null || !pair.b || !['OPENING', 'CONVERTING'].includes(pair.mode)) return null;
  const priceA = pair.mode === 'CONVERTING' ? ctx.entryQuoteA : makerIntentPrice(pair, ctx);
  const spreadBp = entrySpreadBp(pair.a.side, priceA, ctx.entryQuoteB);
  const blocked = quantity !== '0' && entrySpreadBelowFloor(pair.a.side, priceA, ctx.entryQuoteB, pair.entryFloorBp);
  const restingBlocked = action.type === 'cancel' && entrySpreadBelowFloor(pair.a.side, action.order.price, ctx.entryQuoteB, pair.entryFloorBp);
  let entries = latest.get(store);
  if (!entries) latest.set(store, entries = new Map());
  entries.set(pair.id, {
    observedAt: now, quantity, spreadBp,
    pauseReason: action.type === 'idle' && isEntrySpreadPauseReason(action.reason) ? action.reason
      : (blocked || restingBlocked) && action.type === 'cancel' && action.reprice ? ENTRY_MAKER_PAUSE_REASON : null,
    floor: pair.entryFloorBp, mode: pair.mode,
  });
  return spreadBp;
}

export function readEntrySpreadSnapshot(store: Store, pair: PairRow): EntrySpreadSnapshot | null {
  const snapshot = latest.get(store)?.get(pair.id);
  if (!snapshot || pair.entryFloorBp == null || snapshot.floor !== pair.entryFloorBp || snapshot.mode !== pair.mode) return null;
  const { observedAt, quantity, spreadBp, pauseReason } = snapshot;
  return { observedAt, quantity, spreadBp, pauseReason };
}
