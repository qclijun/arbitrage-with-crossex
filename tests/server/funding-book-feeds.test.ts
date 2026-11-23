import { describe, expect, it } from 'vitest';
import { gateFeed, hyperliquidFeed, type BookFeed } from '../../src/server/funding/book-samples/feeds';

/** The push a frame must parse to; a null or 'resync' answer fails the test. */
function pushOf(result: ReturnType<BookFeed['parse']>) {
  if (!result || result === 'resync') throw new Error(`expected a book push, got ${result}`);
  return result;
}

// Trimmed from live public pushes (2026-11-13).
const HL_PUSH = JSON.stringify({
  channel: 'l2Book',
  data: { coin: 'ETH', time: 1794532144074, levels: [
    [{ px: '2006.1', sz: '192.5083', n: 25 }, { px: '2006.0', sz: '63.3424', n: 18 }],
    [{ px: '2006.2', sz: '10.5', n: 3 }],
  ] },
});

describe('hyperliquidFeed', () => {
  it('subscribes l2Book per coin and reads levels[0] as bids', () => {
    const feed = hyperliquidFeed();
    expect(feed.subscribe(['ETH', 'BTC']).map((f) => JSON.parse(f))).toEqual([
      { method: 'subscribe', subscription: { type: 'l2Book', coin: 'ETH' } },
      { method: 'subscribe', subscription: { type: 'l2Book', coin: 'BTC' } },
    ]);
    expect(feed.parse(HL_PUSH)).toEqual({ base: 'ETH', book: expect.objectContaining({
      bids: [[2006.1, 192.5083], [2006, 63.3424]], asks: [[2006.2, 10.5]] }) });
    expect(JSON.parse(feed.ping)).toEqual({ method: 'ping' });
    expect(feed.parse(JSON.stringify({ channel: 'pong' }))).toBeNull();
    expect(feed.parse(JSON.stringify({ channel: 'subscriptionResponse', data: {} }))).toBeNull();
  });
});

describe('gateFeed', () => {
  it('subscribes 5-level order_book snapshots and scales contracts by quanto_multiplier', async () => {
    const feed = gateFeed(async (venue, base, quote) => (venue === 'GATE' && base === 'ETH' && quote === 'USDT' ? 0.01 : null));
    expect(feed.subscribe(['ETH']).map((f) => JSON.parse(f))).toEqual([
      { time: expect.any(Number), channel: 'futures.order_book', event: 'subscribe', payload: ['ETH_USDT', '5', '0'] }]);
    const push = JSON.stringify({ channel: 'futures.order_book', event: 'all', result: { contract: 'ETH_USDT',
      asks: [{ p: '1947.66', s: 6772 }, { p: '1947.69', s: 0 }], bids: [{ p: '1947.65', s: 412 }] } });
    expect(feed.parse(push)).toBeNull();
    await feed.prepare(['ETH']);
    const got = pushOf(feed.parse(push));
    expect(got.base).toBe('ETH');
    // A zero-size row inside a snapshot is no level.
    expect(got.book.asks).toHaveLength(1);
    expect(got.book.asks[0]![1]).toBeCloseTo(67.72, 9);
    expect(got.book.bids[0]![1]).toBeCloseTo(4.12, 9);
    expect(JSON.parse(feed.ping)).toEqual({ channel: 'futures.ping' });
    expect(feed.parse(JSON.stringify({ channel: 'futures.order_book', event: 'subscribe', result: { status: 'success' } }))).toBeNull();
  });
});
