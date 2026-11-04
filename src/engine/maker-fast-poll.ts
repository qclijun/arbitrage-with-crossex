import type { Store } from './db';

/** D (engine-config.json makerFastPoll): an OPEN maker keeps the loop at FAST_TICK_MS so its fill is seen sooner. */
export function makerFastPoll(enabled: boolean | undefined, store: Store, pairId: string): boolean {
  return !!enabled && store.listOrders(pairId).some((o) => o.kind === 'maker' && o.state === 'OPEN');
}
