import { describe, expect, it, vi } from 'vitest';
import type { Clients } from '../../src/core/clients';
import { fetchVenueBook } from '../../src/core/estimate/books';
import { gateVenue } from '../../src/engine/venueGate';
vi.mock('../../src/core/estimate/books', () => ({ fetchVenueBook: vi.fn() }));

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
  it('a fresh read bypasses the 1 s price memo and refills it', async () => {
    const venue = gateVenue(() => ({}) as Clients);
    vi.mocked(fetchVenueBook).mockResolvedValueOnce({ bids: [[99, 1]], asks: [[101, 1]], ts: 0 });
    expect(await venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '1')).toBe('101');
    vi.mocked(fetchVenueBook).mockResolvedValueOnce({ bids: [[99, 1]], asks: [[105, 1]], ts: 0 });
    expect(await venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '1', undefined, true)).toBe('105');
    expect(await venue.takerQuote('BINANCE_FUTURE_ETH_USDT', 'BUY', '1')).toBe('105');
  });
});
