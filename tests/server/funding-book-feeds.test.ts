import { describe, expect, it } from 'vitest';
import { hyperliquidFeed, okxFeed } from '../../src/server/funding/book-samples/feeds';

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
    const got = feed.parse(OKX_PUSH)!;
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
