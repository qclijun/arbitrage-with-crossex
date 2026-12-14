import { describe, expect, it, vi } from 'vitest';
import type { Clients } from '../../src/core/clients';
import { tickPair } from '../../src/engine/loop';
import { A_CONTRACT, mkWorld } from './engine-sim';
import { fetchVenueBook, fetchVenueBookWithDiagnostics } from '../../src/core/estimate/books';
import { gateVenue } from '../../src/engine/venueGate';
const bookMocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../../src/core/estimate/books', () => ({
  fetchVenueBook: bookMocks.fetch,
  fetchVenueBookWithDiagnostics: vi.fn(async (...args: unknown[]) => ({ book: await bookMocks.fetch(...args), failure: null })),
}));

describe('quantity depth taker quote', () => {
  it('walks the opposite side exactly across levels and never extrapolates', async () => {
    vi.mocked(fetchVenueBook).mockResolvedValue({ bids: [[99, 1], [98, 2]], asks: [[101, 1], [103, 2]], ts: 0 });
    const venue = gateVenue(() => ({}) as Clients);
    expect(await venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '0.5')).toBe('101');
    expect(await venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '2')).toBe('102');
    expect(await venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'SELL', '2')).toBe('98.5');
    expect(await venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'SELL', '4')).toBeNull();
  });
  it('fails closed on missing, one-sided, crossed, malformed books and read errors', async () => {
    for (const book of [null, { bids: [], asks: [[101, 1]], ts: 0 }, { bids: [[102, 1]], asks: [[101, 1]], ts: 0 }, { bids: [[99, 1]], asks: [[101, 0]], ts: 0 }]) {
      vi.mocked(fetchVenueBook).mockResolvedValueOnce(book as Awaited<ReturnType<typeof fetchVenueBook>>);
      expect(await gateVenue(() => ({}) as Clients).takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '1')).toBeNull();
    }
    vi.mocked(fetchVenueBook).mockRejectedValueOnce(new Error('offline'));
    expect(await gateVenue(() => ({}) as Clients).takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '1')).toBeNull();
  });
  it('quotes tiny decimal quantities without losing scientific-notation levels', async () => {
    vi.mocked(fetchVenueBook).mockResolvedValue({ bids: [[99, 1e-8]], asks: [[101, 1e-8], [103, 1e-8]], ts: 0 });
    const venue = gateVenue(() => ({}) as Clients);
    expect(await venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '0.00000002')).toBe('102');
  });
  it('coalesces concurrent fresh reads of the same quantity quote', async () => {
    vi.mocked(fetchVenueBook).mockClear();
    let release!: (book: Awaited<ReturnType<typeof fetchVenueBook>>) => void;
    vi.mocked(fetchVenueBook).mockReturnValue(new Promise(resolve => { release = resolve; }));
    const venue = gateVenue(() => ({}) as Clients);
    const first = venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '1', undefined, true);
    const second = venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '1', undefined, true);
    expect(fetchVenueBook).toHaveBeenCalledTimes(1);
    release({ bids: [[99, 1]], asks: [[101, 1]], ts: 0 });
    expect(await Promise.all([first, second])).toEqual(['101', '101']);
  });
  it('exposes the underlying book failure without upstream response text', async () => {
    vi.mocked(fetchVenueBookWithDiagnostics).mockResolvedValueOnce({
      book: null,
      failure: { category: 'http', stage: 'book', httpStatus: 429, errorCode: 'ERR_BAD_REQUEST', elapsedMs: 220 },
    });
    const venue = gateVenue(() => ({}) as Clients);
    expect(await venue.takerQuote('DERIBIT_FUTURE_DOGE_USDC', 'BUY', '36940')).toBeNull();
    expect(venue.entryQuoteFailure?.('DERIBIT_FUTURE_DOGE_USDC', 'BUY', '36940')).toMatchObject({ category: 'http', stage: 'book', httpStatus: 429 });
  });
  it('a fresh read bypasses the 1 s price memo and refills it', async () => {
    const venue = gateVenue(() => ({}) as Clients);
    vi.mocked(fetchVenueBook).mockResolvedValueOnce({ bids: [[99, 1]], asks: [[101, 1]], ts: 0 });
    expect(await venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '1')).toBe('101');
    vi.mocked(fetchVenueBook).mockResolvedValueOnce({ bids: [[99, 1]], asks: [[105, 1]], ts: 0 });
    expect(await venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '1', undefined, true)).toBe('105');
    expect(await venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '1')).toBe('105');
  });

  it('anchors the 1 s cache TTL at receipt time so slow responses remain reusable', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
    try {
      vi.mocked(fetchVenueBook).mockClear();
      const venue = gateVenue(() => ({}) as Clients);
      vi.mocked(fetchVenueBook).mockImplementationOnce(
        () => new Promise(resolve => setTimeout(() => resolve({ bids: [[99, 1]], asks: [[101, 1]], ts: 0 }), 900)),
      );
      const first = venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '1');
      await vi.advanceTimersByTimeAsync(900); // receivedAt = 900
      expect(await first).toBe('101');
      await vi.advanceTimersByTimeAsync(200); // t=1_100: 200ms after receipt, 1_100ms after start
      expect(await venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '1')).toBe('101');
      expect(fetchVenueBook).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never caches null responses so transient book failures retry immediately', async () => {
    vi.mocked(fetchVenueBook).mockClear();
    const venue = gateVenue(() => ({}) as Clients);
    vi.mocked(fetchVenueBook)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ bids: [[99, 1]], asks: [[101, 1]], ts: 0 });
    expect(await venue.takerQuote('DERIBIT_FUTURE_BTC_USDC', 'BUY', '1')).toBeNull();
    expect(await venue.takerQuote('DERIBIT_FUTURE_BTC_USDC', 'BUY', '1')).toBe('101');
    expect(fetchVenueBook).toHaveBeenCalledTimes(2);
  });
});

it('evicts a successful depth memo after a forced refresh fails', async () => {
  const venue = gateVenue(() => ({}) as Clients);
  vi.mocked(fetchVenueBook).mockReset()
    .mockResolvedValueOnce({ bids: [[99, 1]], asks: [[101, 1]], ts: 0 })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ bids: [[99, 1]], asks: [[102, 1]], ts: 0 });
  expect(await venue.takerQuote(A_CONTRACT, 'BUY', '1')).toBe('101');
  expect(await venue.takerQuote(A_CONTRACT, 'BUY', '1', undefined, true)).toBeNull();
  expect(await venue.takerQuote(A_CONTRACT, 'BUY', '1')).toBe('102');
});

it.each(['reject:POC_FILL_IMMEDIATELY', 'insta-cancel-bare'] as const)(
  'refreshes the best price at the first 300ms retry after %s', async directive => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const w = mkWorld({ pricePolicy: 'best', a: { tick: '0.1' }, deadlineInMs: null });
    try {
      const venue = gateVenue(() => ({}) as Clients);
      w.venue.bestQuote = venue.bestQuote.bind(venue);
      vi.mocked(fetchVenueBook).mockReset()
        .mockResolvedValueOnce({ bids: [[2500, 1]], asks: [[2500.2, 1]], ts: 0 })
        .mockResolvedValueOnce({ bids: [[2499, 1]], asks: [[2499.2, 1]], ts: 1 });
      w.venue.nextCreate = [directive];
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', price: '2500' });
      expect(w.store.getPair(w.pairId)?.postOnlyRejects).toBe(1);
      vi.advanceTimersByTime(300);
      w.clock.advance(300);
      expect(await tickPair(w.deps, w.pairId)).toMatchObject({ type: 'place', price: '2499' });
      expect(fetchVenueBook).toHaveBeenCalledTimes(2);
      expect(await venue.bestQuote(A_CONTRACT, 'BUY', '0.1')).toBe('2499');
      expect(fetchVenueBook).toHaveBeenCalledTimes(2);
    } finally {
      w.store.close();
      vi.useRealTimers();
    }
  },
);

it('ignores an older best read still in flight at retry and keeps the newer receipt', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const venue = gateVenue(() => ({}) as Clients);
    let release!: (book: Awaited<ReturnType<typeof fetchVenueBook>>) => void;
    vi.mocked(fetchVenueBook).mockReset()
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce({ bids: [[2499, 1]], asks: [[2499.2, 1]], ts: 1 });
    const old = venue.bestQuote(A_CONTRACT, 'BUY', '0.1');
    vi.advanceTimersByTime(300);
    const retry = venue.bestQuote(A_CONTRACT, 'BUY', '0.1', undefined, 0);
    expect(fetchVenueBook).toHaveBeenCalledTimes(2);
    expect(await retry).toBe('2499');
    release({ bids: [[2500, 1]], asks: [[2500.2, 1]], ts: 0 });
    expect(await old).toBe('2500');
    expect(await venue.bestQuote(A_CONTRACT, 'BUY', '0.1')).toBe('2499');
  } finally {
    vi.useRealTimers();
  }
});
