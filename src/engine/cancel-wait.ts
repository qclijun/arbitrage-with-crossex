import type { VenuePort } from './types';

const cancelAcks = new WeakMap<VenuePort, Map<string, number>>();

export function markCancelAcked(venue: VenuePort, clientId: string, untilMs: number): void {
  let byOrder = cancelAcks.get(venue);
  if (!byOrder) cancelAcks.set(venue, byOrder = new Map());
  byOrder.set(clientId, untilMs);
}

export function isCancelAckWaiting(venue: VenuePort, clientId: string, now: number): boolean {
  const byOrder = cancelAcks.get(venue);
  const until = byOrder?.get(clientId);
  if (until === undefined) return false;
  if (now >= until) {
    byOrder!.delete(clientId);
    return false;
  }
  return true;
}

export function forgetCancelAck(venue: VenuePort, clientId: string): void {
  cancelAcks.get(venue)?.delete(clientId);
}
