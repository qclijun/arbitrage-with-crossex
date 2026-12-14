import { MAX_AGE_MS } from './entry-quote-refresh';
import type { Clock, VenuePort } from './types';

export interface QuotePollControl<T> {
  wake?: (pairId: string) => void;
  isCurrent: () => boolean;
  /** Non-price observations that remain relevant after the price TTL. */
  retainOnExpiry?: (value: T) => boolean;
}

export interface QuoteReceipt<T> {
  pending: false;
  value: T;
  startedAt: number;
  receiptAt: number;
  checkedAt: number;
  consume: () => void;
}

export type PolledQuote<T> = { pending: true; startedAt: number } | QuoteReceipt<T>;

type PollResult<T> = { value: T } | { error: unknown };
type PollReceipt<T> = PollResult<T> & { at: number };

interface InflightRead<T> {
  key: string;
  startedAt: number;
  waiting: boolean;
  receipt?: PollReceipt<T>;
}

/** Shared non-blocking quote poller: immediate memo hits resolve within one turn;
 * slow IO publishes once, wakes its deal, expires after MAX_AGE_MS, and is consumed explicitly. */
export function createOpeningQuotePoll<T>(priorAgeMs: (value: T) => number = () => 0) {
  const reads = new WeakMap<VenuePort, Map<string, InflightRead<T>>>();

  const expired = (receipt: PollReceipt<T>, now: number): boolean => {
    const elapsed = now - receipt.at;
    const priorAge = 'value' in receipt ? priorAgeMs(receipt.value) : 0;
    return elapsed < 0 || priorAge + elapsed >= MAX_AGE_MS;
  };

  const forget = (venue: VenuePort, pairId: string): void => {
    reads.get(venue)?.delete(pairId);
  };

  const completed = (
    pairs: Map<string, InflightRead<T>>, pairId: string, read: InflightRead<T>,
    receipt: { value: T; at: number }, checkedAt: number,
  ): QuoteReceipt<T> => ({
    pending: false, value: receipt.value, startedAt: read.startedAt, receiptAt: receipt.at, checkedAt,
    consume: () => {
      if (pairs.get(pairId) === read) pairs.delete(pairId);
    },
  });

  // One snapshot for the writer to check the key and TTL and use that same receipt.
  const published = (venue: VenuePort, pairId: string, now: number) => {
    const pairs = reads.get(venue);
    const read = pairs?.get(pairId);
    const receipt = read?.receipt;
    if (!pairs || !read || !receipt || !('value' in receipt)) return null;
    return { key: read.key, fresh: !expired(receipt, now), ...completed(pairs, pairId, read, receipt, now) };
  };

  const poll = async (
    venue: VenuePort,
    clock: Clock,
    pairId: string,
    key: string,
    fetch: () => Promise<T>,
    control?: QuotePollControl<T>,
  ): Promise<PolledQuote<T>> => {
    const discard = (receipt: PollReceipt<T>, now: number) =>
      expired(receipt, now) && !('value' in receipt && control?.retainOnExpiry?.(receipt.value));
    let pairs = reads.get(venue);
    if (!pairs) reads.set(venue, pairs = new Map());
    let read = pairs.get(pairId);
    if (!read || read.key !== key || (read.receipt && discard(read.receipt, clock.now()))) {
      const started: InflightRead<T> = { key, startedAt: clock.now(), waiting: false };
      pairs.set(pairId, started);
      read = started;
      const publish = (result: PollResult<T>): void => {
        if (pairs.get(pairId) !== started) return;
        if (started.waiting && control && !control.isCurrent()) {
          pairs.delete(pairId);
          return;
        }
        started.receipt = { ...result, at: clock.now() };
        if (started.waiting) control?.wake?.(pairId);
      };
      let pendingFetch: Promise<T>;
      try {
        pendingFetch = fetch();
      } catch (err) {
        pendingFetch = Promise.reject(err);
      }
      void pendingFetch.then(
        value => publish({ value }),
        error => publish({ error }),
      );
    }
    // Flush immediate adapter/cache results without joining a pending network request.
    if (!read.receipt) await new Promise<void>(resolve => setImmediate(resolve));
    const receipt = read.receipt;
    if (!receipt) {
      read.waiting = true;
      return { pending: true, startedAt: read.startedAt };
    }
    const now = clock.now();
    if (discard(receipt, now)) {
      if (pairs.get(pairId) === read) pairs.delete(pairId);
      control?.wake?.(pairId);
      return { pending: true, startedAt: now };
    }
    if ('error' in receipt) {
      if (pairs.get(pairId) === read) pairs.delete(pairId);
      throw receipt.error;
    }
    return completed(pairs, pairId, read, receipt, now);
  };

  return { forget, poll, published };
}
