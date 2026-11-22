import axios from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchRecentVenueBook, fetchVenueBookWithDiagnostics, RECENT_BOOK_MAX_AGE_MS } from '../../src/core/estimate/books';
import { axiosReply } from '../helpers/axios-reply';

const originalAdapter = axios.defaults.adapter;
const url = (base: string) => `https://www.deribit.com/api/v2/public/get_order_book?instrument_name=${base}_USDC-PERPETUAL&depth=100`;
const book = (bid: number) => ({ jsonrpc: '2.0', result: { state: 'open', bids: [[bid, 10]], asks: [[bid + 1, 10]] } });

afterEach(() => {
  axios.defaults.adapter = originalAdapter;
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Counts venue calls; each reply is served in order, `null` fails with HTTP 429. */
function venue(replies: (number | null)[]) {
  const calls: string[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  axios.defaults.adapter = async (config) => {
    calls.push(config.url!);
    await gate;
    const bid = replies.shift();
    if (bid === null || bid === undefined) {
      throw new axios.AxiosError('429', 'ERR_BAD_REQUEST', config, null, { status: 429 } as never);
    }
    return axiosReply(config, book(bid));
  };
  return { calls, release };
}

describe('recent venue books shared with display reads', () => {
  it('reuses a fresh trading read, then reads again once it is too old', async () => {
    vi.stubEnv('GATE_PROXY', '');
    vi.useFakeTimers({ toFake: ['Date'] });
    const v = venue([1, 2]);
    v.release();
    expect((await fetchVenueBookWithDiagnostics('DERIBIT', 'DOGE', 'USDC')).book?.bids).toEqual([[1, 10]]);
    expect((await fetchRecentVenueBook('DERIBIT', 'DOGE', 'USDC'))?.bids).toEqual([[1, 10]]);
    expect(v.calls).toHaveLength(1);
    vi.advanceTimersByTime(RECENT_BOOK_MAX_AGE_MS);
    expect((await fetchRecentVenueBook('DERIBIT', 'DOGE', 'USDC'))?.bids).toEqual([[2, 10]]);
    expect(v.calls).toHaveLength(2);
  });

  it('joins a read already in flight instead of issuing another', async () => {
    vi.stubEnv('GATE_PROXY', '');
    const v = venue([3]);
    const trading = fetchVenueBookWithDiagnostics('DERIBIT', 'ETH', 'USDC');
    const display = [fetchRecentVenueBook('DERIBIT', 'ETH', 'USDC'), fetchRecentVenueBook('DERIBIT', 'ETH', 'USDC')];
    v.release();
    expect((await trading).book?.bids).toEqual([[3, 10]]);
    expect((await Promise.all(display)).map((b) => b?.bids)).toEqual([[[3, 10]], [[3, 10]]]);
    expect(v.calls).toEqual([url('ETH')]);
  });

  it('never serves a failed read and keeps trading reads fresh', async () => {
    vi.stubEnv('GATE_PROXY', '');
    const v = venue([null, 4, 5]);
    v.release();
    expect(await fetchRecentVenueBook('DERIBIT', 'BTC', 'USDC')).toBeNull();
    expect((await fetchRecentVenueBook('DERIBIT', 'BTC', 'USDC'))?.bids).toEqual([[4, 10]]);
    // A trading read inside the reuse window still goes to the venue.
    expect((await fetchVenueBookWithDiagnostics('DERIBIT', 'BTC', 'USDC')).book?.bids).toEqual([[5, 10]]);
    expect(v.calls).toHaveLength(3);
  });
});
