import axios from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchVenueBook, fetchVenueBookWithDiagnostics } from '../../src/core/estimate/books';
import { axiosReply } from '../helpers/axios-reply';

const PROXY = 'http://127.0.0.1:17899';
const DIRECT_PROXY = 'http://127.0.0.1:17898';
const levels = { bids: [['100', '2']], asks: [['101', '3']] };
const originalAdapter = axios.defaults.adapter;

afterEach(() => {
  axios.defaults.adapter = originalAdapter;
  vi.unstubAllEnvs();
});

type Reply = { url: string; data?: unknown; method?: string; fail?: boolean };

// Replace only the HTTP transport; exercise request routing and book normalization.
function mockTransport(replies: Reply[], expectedProxy: string | null = PROXY): Reply[] {
  const pending = [...replies];
  const expected = expectedProxy ? new URL(expectedProxy) : null;
  axios.defaults.adapter = async (config) => {
    const agent = config.httpsAgent;
    const configuredRoute = expected && config.proxy === false && agent?.proxy?.hostname === expected.hostname
      && Number(agent.proxy.port) === Number(expected.port) && agent.proxy.protocol === expected.protocol && agent.keepAlive === true;
    if (expected ? !configuredRoute : config.proxy !== undefined) throw new Error('route unavailable');
    expect(config.timeout).toBe(2500);
    const index = pending.findIndex((item) => item.url === config.url
      && (item.method ?? 'get') === config.method);
    if (index < 0) throw new Error('unexpected request');
    const [reply] = pending.splice(index, 1);
    if (reply.fail) throw new Error('proxy unavailable');
    return axiosReply(config, reply.data);
  };
  return pending;
}

describe('public venue books use the configured proxy', () => {
  it.each(['ETH', 'BTC'])('loads Binance %s through the proxy', async (base) => {
    vi.stubEnv('GATE_PROXY', PROXY);
    const pending = mockTransport([
      { url: `https://fapi.binance.com/fapi/v1/depth?symbol=${base}USDT&limit=100`, data: levels },
    ]);
    const book = await fetchVenueBook('BINANCE', base, 'USDT');
    expect(book?.bids).toEqual([[100, 2]]);
    expect(book?.asks).toEqual([[101, 3]]);
    expect(pending).toEqual([]);
  });

  it('loads Hyperliquid POST books through the same proxy', async () => {
    vi.stubEnv('GATE_PROXY', PROXY);
    const pending = mockTransport([
      { url: 'https://api.hyperliquid.xyz/info', method: 'post',
        data: { levels: [[{ px: '100', sz: '2' }], [{ px: '101', sz: '3' }]] } },
    ]);
    expect((await fetchVenueBook('HYPERLIQUID', 'ETH', 'USDC'))?.bids).toEqual([[100, 2]]);
    expect(pending).toEqual([]);
  });

  it('loads OKX instrument metadata and book through the same proxy', async () => {
    vi.stubEnv('GATE_PROXY', PROXY);
    const pending = mockTransport([
      { url: 'https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=ETH-USDT-SWAP', data: { data: [{ ctVal: '0.1' }] } },
      { url: 'https://www.okx.com/api/v5/market/books?instId=ETH-USDT-SWAP&sz=100', data: { data: [levels] } },
    ]);
    expect((await fetchVenueBook('OKX', 'ETH', 'USDT'))?.bids).toEqual([[100, 0.2]]);
    expect(pending).toEqual([]);
  });

  it('loads Lighter market discovery and book through the same proxy', async () => {
    vi.stubEnv('GATE_PROXY', PROXY);
    const pending = mockTransport([
      { url: 'https://mainnet.zklighter.elliot.ai/api/v1/orderBooks',
        data: { order_books: [{ symbol: 'ETH', market_id: 0, market_type: 'perp', status: 'active' }] } },
      { url: 'https://mainnet.zklighter.elliot.ai/api/v1/orderBookOrders?market_id=0&limit=250',
        data: { bids: [{ price: '100', remaining_base_amount: '2' }], asks: [{ price: '101', remaining_base_amount: '3' }] } },
    ]);
    expect((await fetchVenueBook('LIGHTER', 'ETH', 'USDC'))?.bids).toEqual([[100, 2]]);
    expect(pending).toEqual([]);
  });

  it('loads Deribit USDC order books through the same proxy', async () => {
    vi.stubEnv('GATE_PROXY', PROXY);
    vi.stubEnv('BOOK_DIRECT_VENUES', ''); // a local .env may route Deribit direct
    const pending = mockTransport([
      {
        url: 'https://www.deribit.com/api/v2/public/get_order_book?instrument_name=DOGE_USDC-PERPETUAL&depth=100',
        data: { jsonrpc: '2.0', result: { state: 'open', bids: [[0.05884, 6171]], asks: [[0.05889, 280183]] } },
      },
    ]);
    const book = await fetchVenueBook('DERIBIT', 'DOGE', 'USDC');
    expect(book?.bids).toEqual([[0.05884, 6171]]);
    expect(book?.asks).toEqual([[0.05889, 280183]]);
    expect(pending).toEqual([]);
  });

  it('preserves fetching when no proxy is configured', async () => {
    vi.stubEnv('GATE_PROXY', '');
    const pending = mockTransport([
      { url: 'https://fapi.binance.com/fapi/v1/depth?symbol=ETHUSDT&limit=100', data: levels },
    ], null);
    expect((await fetchVenueBook('BINANCE', 'ETH', 'USDT'))?.bids).toEqual([[100, 2]]);
    expect(pending).toEqual([]);
  });

  it('sends only BOOK_DIRECT_VENUES books around the proxy', async () => {
    vi.stubEnv('GATE_PROXY', PROXY);
    vi.stubEnv('BOOK_DIRECT_VENUES', ' deribit ,KRAKEN');
    const pending = mockTransport([
      {
        url: 'https://www.deribit.com/api/v2/public/get_order_book?instrument_name=DOGE_USDC-PERPETUAL&depth=100',
        data: { jsonrpc: '2.0', result: { state: 'open', bids: [[0.05884, 6171]], asks: [[0.05889, 280183]] } },
      },
    ], null);
    expect((await fetchVenueBook('DERIBIT', 'DOGE', 'USDC'))?.bids).toEqual([[0.05884, 6171]]);
    expect(pending).toEqual([]);
    const proxied = mockTransport([
      { url: 'https://fapi.binance.com/fapi/v1/depth?symbol=ETHUSDT&limit=100', data: levels },
    ]);
    expect((await fetchVenueBook('BINANCE', 'ETH', 'USDT'))?.bids).toEqual([[100, 2]]);
    expect(proxied).toEqual([]);
  });

  it('routes an allowlisted background book and its metadata through the DIRECT listener', async () => {
    vi.stubEnv('GATE_PROXY', PROXY);
    vi.stubEnv('PUBLIC_MARKET_DATA_PROXY', DIRECT_PROXY);
    vi.stubEnv('PUBLIC_MARKET_DATA_DIRECT_HOSTS', 'api.gateio.ws');
    const pending = mockTransport([
      { url: 'https://api.gateio.ws/api/v4/futures/usdt/contracts/BTC_USDT', data: { quanto_multiplier: '1' } },
      { url: 'https://api.gateio.ws/api/v4/futures/usdt/order_book?contract=BTC_USDT&limit=50',
        data: { bids: [{ p: '100', s: '2' }], asks: [{ p: '101', s: '3' }] } },
    ], DIRECT_PROXY);
    const { book } = await fetchVenueBookWithDiagnostics('GATE', 'BTC', 'USDT', true);
    expect(book?.bids).toEqual([[100, 2]]);
    expect(pending).toEqual([]);
  });

  it('keeps other background books and every default live book on GATE_PROXY', async () => {
    vi.stubEnv('GATE_PROXY', PROXY);
    vi.stubEnv('PUBLIC_MARKET_DATA_PROXY', DIRECT_PROXY);
    vi.stubEnv('PUBLIC_MARKET_DATA_DIRECT_HOSTS', 'api.gateio.ws');
    const background = mockTransport([
      { url: 'https://fapi.binance.com/fapi/v1/depth?symbol=BTCUSDT&limit=100', data: levels },
    ]);
    expect((await fetchVenueBookWithDiagnostics('BINANCE', 'BTC', 'USDT', true)).book?.bids).toEqual([[100, 2]]);
    expect(background).toEqual([]);
    const live = mockTransport([
      { url: 'https://fapi.binance.com/fapi/v1/depth?symbol=BTCUSDT&limit=100', data: levels },
    ]);
    expect((await fetchVenueBook('BINANCE', 'BTC', 'USDT'))?.bids).toEqual([[100, 2]]);
    expect(live).toEqual([]);
  });

  it('keeps proxy failures UNKNOWN rather than retrying through a different route', async () => {
    vi.stubEnv('GATE_PROXY', PROXY);
    const pending = mockTransport([
      { url: 'https://fapi.binance.com/fapi/v1/depth?symbol=ETHUSDT&limit=100', fail: true },
    ]);
    expect(await fetchVenueBook('BINANCE', 'ETH', 'USDT')).toBeNull();
    expect(pending).toEqual([]);
  });
});
