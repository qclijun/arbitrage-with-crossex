import { describe, expect, it } from 'vitest';
import { binanceFeed, bybitFeed, gateFeed, hyperliquidFeed, okxFeed, type BookFeed } from '../../src/server/funding/book-samples/feeds';

/** The push a frame must parse to; a null or 'resync' answer fails the test. */
function pushOf(result: ReturnType<BookFeed['parse']>) {
  if (!result || result === 'resync') throw new Error(`expected a book push, got ${result}`);
  return result;
}

// Trimmed from live public pushes (2026-11-13).
const OKX_PUSH = JSON.stringify({
  arg: { channel: 'books5', instId: 'ETH-USDT-SWAP' },
  data: [{ asks: [['2006.24', '415.01', '0', '23'], ['2006.25', '20.32', '0', '2']],
    bids: [['2006.23', '920.11', '0', '26'], ['2006.22', '0.01', '0', '1']], instId: 'ETH-USDT-SWAP', ts: '1794532144804', seqId: 351200954 }],
});
const HL_PUSH = JSON.stringify({
  channel: 'l2Book',
  data: { coin: 'ETH', time: 1794532144074, levels: [
    [{ px: '2006.1', sz: '192.5083', n: 25 }, { px: '2006.0', sz: '63.3424', n: 18 }],
    [{ px: '2006.2', sz: '10.5', n: 3 }],
  ] },
});

describe('okxFeed', () => {
  it('subscribes books5 for each coin and scales contracts to coins by ctVal', async () => {
    const feed = okxFeed(async (_venue, base) => (base === 'ETH' ? 0.1 : null));
    expect(feed.url).toBe('wss://ws.okx.com/ws/v5/public');
    expect(feed.subscribe(['ETH', 'BTC']).map((f) => JSON.parse(f))).toEqual([{ op: 'subscribe', args: [
      { channel: 'books5', instId: 'ETH-USDT-SWAP' }, { channel: 'books5', instId: 'BTC-USDT-SWAP' }] }]);
    expect(feed.parse(OKX_PUSH)).toBeNull(); // no ctVal yet: sizes would be off tenfold
    await feed.prepare(['ETH', 'BTC']);
    const got = pushOf(feed.parse(OKX_PUSH));
    expect(got.base).toBe('ETH');
    expect(got.book.asks[0]![0]).toBe(2006.24);
    expect(got.book.asks[0]![1]).toBeCloseTo(41.501, 9);
    expect(got.book.bids[1]![1]).toBeCloseTo(0.001, 12);
    expect(feed.parse(OKX_PUSH.replace(/ETH-USDT/g, 'BTC-USDT'))).toBeNull();
  });

  it('ignores acks, notices and pongs', async () => {
    const feed = okxFeed(async () => 0.1);
    await feed.prepare(['ETH']);
    expect(feed.parse('pong')).toBeNull();
    expect(feed.parse(JSON.stringify({ event: 'subscribe', arg: { channel: 'books5', instId: 'ETH-USDT-SWAP' } }))).toBeNull();
    expect(feed.ping).toBe('ping');
  });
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

describe('binanceFeed', () => {
  it('subscribes depth5 snapshots on one combined stream, sizes already in coins', () => {
    const feed = binanceFeed();
    expect(feed.url).toBe('wss://fstream.binance.com/stream');
    expect(feed.subscribe(['ETH', 'BTC']).map((f) => JSON.parse(f))).toEqual([
      { method: 'SUBSCRIBE', params: ['ethusdt@depth5@100ms', 'btcusdt@depth5@100ms'], id: 1 }]);
    const push = JSON.stringify({ stream: 'ethusdt@depth5@100ms', data: { e: 'depthUpdate', s: 'ETHUSDT',
      b: [['1947.71', '115.017'], ['1947.70', '0.040']], a: [['1947.72', '3.567']] } });
    expect(feed.parse(push)).toEqual({ base: 'ETH', book: expect.objectContaining({
      bids: [[1947.71, 115.017], [1947.7, 0.04]], asks: [[1947.72, 3.567]] }) });
    // The keepalive is a harmless request the stream answers.
    expect(JSON.parse(feed.ping)).toEqual({ method: 'LIST_SUBSCRIPTIONS', id: 2 });
    expect(feed.parse(JSON.stringify({ result: ['ethusdt@depth5@100ms'], id: 2 }))).toBeNull();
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

describe('bybitFeed', () => {
  let nextU = 100;
  const frame = (type: 'snapshot' | 'delta', b: string[][], a: string[][], u = nextU++) =>
    JSON.stringify({ topic: 'orderbook.50.ETHUSDT', type, data: { s: 'ETHUSDT', b, a, u } });

  it('keeps a 50-level book from a snapshot and its deltas', () => {
    const feed = bybitFeed();
    expect(feed.subscribe(['ETH', 'BTC']).map((f) => JSON.parse(f))).toEqual([
      { op: 'subscribe', args: ['orderbook.50.ETHUSDT', 'orderbook.50.BTCUSDT'] }]);
    expect(feed.parse(frame('delta', [['1', '1']], []))).toBeNull(); // no snapshot yet
    expect(pushOf(feed.parse(frame('snapshot', [['100', '1'], ['99', '2']], [['101', '3'], ['102', '4']]))).book)
      .toMatchObject({ bids: [[100, 1], [99, 2]], asks: [[101, 3], [102, 4]] });
    // Size 0 deletes a level, any other size replaces it, a new price inserts in order.
    expect(pushOf(feed.parse(frame('delta', [['100', '0'], ['99.5', '7']], [['101', '1.5']]))).book)
      .toMatchObject({ bids: [[99.5, 7], [99, 2]], asks: [[101, 1.5], [102, 4]] });
    // A fresh snapshot replaces the whole book; u = 1 marks one after a service restart.
    expect(pushOf(feed.parse(frame('snapshot', [['90', '1']], [['91', '1']]))).book).toMatchObject({ bids: [[90, 1]], asks: [[91, 1]] });
    expect(pushOf(feed.parse(frame('delta', [['80', '1']], [['81', '1']], 1))).book).toMatchObject({ bids: [[80, 1]], asks: [[81, 1]] });
    expect(JSON.parse(feed.ping)).toEqual({ op: 'ping' });
    expect(feed.parse(JSON.stringify({ success: true, ret_msg: 'pong', op: 'ping' }))).toBeNull();
  });

  it('asks for a fresh snapshot when a delta skips an update id', () => {
    const feed = bybitFeed();
    feed.parse(frame('snapshot', [['100', '1']], [['101', '1']], 10));
    expect(feed.parse(frame('delta', [['99', '1']], [], 11))).not.toBeNull();
    expect(feed.parse(frame('delta', [['98', '1']], [], 13))).toBe('resync');
    // The broken book is gone until the next snapshot.
    expect(feed.parse(frame('delta', [['97', '1']], [], 14))).toBeNull();
    expect(feed.parse(frame('snapshot', [['90', '1']], [['91', '1']], 20))).not.toBeNull();
  });

  it('starts over from the next snapshot after a reconnect', () => {
    const feed = bybitFeed();
    feed.parse(frame('snapshot', [['100', '1']], [['101', '1']]));
    feed.subscribe(['ETH']); // a new socket subscribes again
    expect(feed.parse(frame('delta', [['99', '1']], []))).toBeNull();
  });
});
