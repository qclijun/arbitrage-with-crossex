import axios from 'axios';
import { afterEach, expect, it, vi } from 'vitest';
import { restBookPolls } from '../../src/server/funding/book-samples';
import { axiosReply } from '../helpers/axios-reply';

const originalAdapter = axios.defaults.adapter;
afterEach(() => {
  axios.defaults.adapter = originalAdapter;
  vi.unstubAllEnvs();
});

it('samples OKX, Binance and Bybit over REST at 5 levels, not their 100 ms sockets', async () => {
  vi.stubEnv('GATE_PROXY', '');
  const urls: string[] = [];
  axios.defaults.adapter = async (config) => {
    const url = config.url!;
    urls.push(url);
    if (url.includes('instruments')) return axiosReply(config, { data: [{ ctVal: '0.1' }] });
    if (url.includes('okx.com')) return axiosReply(config, { data: [{ bids: [['2006.23', '920']], asks: [['2006.24', '415']] }] });
    if (url.includes('binance.com')) return axiosReply(config, { bids: [['1947.71', '115']], asks: [['1947.72', '3.5']] });
    return axiosReply(config, { retCode: 0, result: { b: [['2006.1', '9']], a: [['2006.2', '8']] } });
  };
  const polls = restBookPolls();
  for (const venue of ['OKX', 'BINANCE', 'BYBIT']) {
    const book = await polls.find((p) => p.venue === venue)!.read('ETH');
    expect(book?.bids.length, venue).toBe(1);
  }
  const books = urls.filter((u) => !u.includes('instruments'));
  expect(books).toHaveLength(3);
  expect(books.filter((u) => /[?&](limit|sz)=5$/.test(u))).toHaveLength(3);
});

it('polls each Binance contract quote, so a USDC leg keeps its own samples', async () => {
  vi.stubEnv('GATE_PROXY', '');
  const urls: string[] = [];
  axios.defaults.adapter = async (config) => {
    urls.push(config.url!);
    return axiosReply(config, { bids: [['1947.71', '115']], asks: [['1947.72', '3.5']] });
  };
  const binance = restBookPolls().filter((p) => p.venue === 'BINANCE');
  expect(binance.map((p) => p.quote)).toEqual(['USDT', 'USDC']);
  for (const poll of binance) await poll.read('ETH');
  expect(urls.map((u) => /symbol=(\w+)/.exec(u)?.[1])).toEqual(['ETHUSDT', 'ETHUSDC']);
});
