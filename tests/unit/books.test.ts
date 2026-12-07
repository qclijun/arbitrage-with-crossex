import { describe, it, expect } from 'vitest';
import {
  nativeSymbol,
  parseBinanceBook,
  parseBybitBook,
  parseDeribitBook,
  parseGateBook,
  parseHlBook,
  parseKrakenBook,
  parseLighterBook,
  parseOkxBook,
  lighterMarketId,
  lighterMarketIds,
} from '../../src/core/estimate/books';

describe('nativeSymbol', () => {
  it('maps each venue to its own instrument id', () => {
    expect(nativeSymbol('BINANCE', 'BTC', 'USDT')).toBe('BTCUSDT');
    expect(nativeSymbol('ASTER', 'XRP', 'USDT')).toBe('XRPUSDT');
    expect(nativeSymbol('BYBIT', 'BTC', 'USDT')).toBe('BTCUSDT');
    expect(nativeSymbol('ASTER', 'ETH', 'USDT')).toBe('ETHUSDT');
    expect(nativeSymbol('OKX', 'BTC', 'USDT')).toBe('BTC-USDT-SWAP');
    // Kraken spells BTC as XBT; PF_BTCUSD is refused (400 invalidArgument, 2026-11-13).
    expect(nativeSymbol('KRAKEN', 'BTC', 'USD')).toBe('PF_XBTUSD');
    expect(nativeSymbol('KRAKEN', 'ETH', 'USD')).toBe('PF_ETHUSD');
    expect(nativeSymbol('HYPERLIQUID', 'BTC', 'USDC')).toBe('BTC');
    expect(nativeSymbol('LIGHTER', 'ETH', 'USDC')).toBe('ETH');
  });

  it('GATE always uses the USDT-settled contract regardless of the target quote', () => {
    expect(nativeSymbol('GATE', 'BTC', 'USDT')).toBe('BTC_USDT');
    expect(nativeSymbol('GATE', 'BTC', 'USDC')).toBe('BTC_USDT');
  });

  it('maps Deribit linear USDC perpetuals only and refuses other quotes', () => {
    expect(nativeSymbol('DERIBIT', 'BTC', 'USDC')).toBe('BTC_USDC-PERPETUAL');
    expect(nativeSymbol('DERIBIT', 'DOGE', 'USDC')).toBe('DOGE_USDC-PERPETUAL');
    expect(nativeSymbol('DERIBIT', 'BTC', 'USD')).toBeNull();
    expect(nativeSymbol('DERIBIT', 'BTC', 'USDT')).toBeNull();
    expect(nativeSymbol('DERIBIT', 'BTC', '')).toBeNull();
    expect(nativeSymbol('DERIBIT', 'BTC', 'usdc')).toBeNull();
    expect(nativeSymbol('DERIBIT', '', 'USDC')).toBeNull();
  });

  it('unknown venue (open-ended set) returns null', () => {
    expect(nativeSymbol('BITMEX', 'BTC', 'USDC')).toBeNull();
  });
});

describe('parseGateBook', () => {
  // Gate futures order_book: s = contract COUNT, scaled by quanto_multiplier.
  const payload = {
    id: 123456,
    current: 1719900000.1,
    update: 1719900000.0,
    asks: [
      { p: '65000.1', s: 100 },
      { p: '65001.2', s: 250 },
    ],
    bids: [{ p: '64999.9', s: 50 }],
  };

  it('scales contract counts by the quanto multiplier', () => {
    const b = parseGateBook(payload, 0.0001)!;
    expect(b.asks).toEqual([
      [65000.1, 0.01],
      [65001.2, 0.025],
    ]);
    expect(b.bids).toEqual([[64999.9, 0.005]]);
  });

  it('returns null on garbage', () => {
    expect(parseGateBook({ nope: true }, 0.0001)).toBeNull();
    expect(parseGateBook(null, 0.0001)).toBeNull();
    expect(parseGateBook('<html>', 0.0001)).toBeNull();
  });
});

describe('parseBinanceBook', () => {
  const payload = {
    lastUpdateId: 1,
    bids: [
      ['64999.90', '1.500'],
      ['64999.80', '2.000'],
    ],
    asks: [['65000.10', '0.750']],
  };

  it('reads base-qty string tuples', () => {
    const b = parseBinanceBook(payload)!;
    expect(b.bids).toEqual([
      [64999.9, 1.5],
      [64999.8, 2],
    ]);
    expect(b.asks).toEqual([[65000.1, 0.75]]);
  });

  it('returns null on garbage', () => {
    expect(parseBinanceBook({})).toBeNull();
    expect(parseBinanceBook(undefined)).toBeNull();
  });
});

describe('parseBybitBook', () => {
  const payload = {
    retCode: 0,
    result: {
      s: 'BTCUSDT',
      a: [['65000.10', '0.75']],
      b: [['64999.90', '1.5']],
      ts: 1719900000000,
    },
  };

  it('reads result.a/result.b', () => {
    const b = parseBybitBook(payload)!;
    expect(b.asks).toEqual([[65000.1, 0.75]]);
    expect(b.bids).toEqual([[64999.9, 1.5]]);
  });

  it('returns null on garbage', () => {
    expect(parseBybitBook({ retCode: 0, result: {} })).toBeNull();
    expect(parseBybitBook({})).toBeNull();
  });
});

describe('parseOkxBook', () => {
  const payload = {
    code: '0',
    data: [
      {
        asks: [['65000.1', '2', '0', '4']],
        bids: [['64999.9', '15', '0', '8']],
        ts: '1719900000000',
      },
    ],
  };

  it('scales contract counts by ctVal', () => {
    const b = parseOkxBook(payload, 0.01)!;
    expect(b.asks).toEqual([[65000.1, 0.02]]);
    expect(b.bids).toEqual([[64999.9, 0.15]]);
  });

  it('returns null on garbage', () => {
    expect(parseOkxBook({ code: '0', data: [] }, 0.01)).toBeNull();
    expect(parseOkxBook({}, 0.01)).toBeNull();
  });
});

describe('parseHlBook', () => {
  const payload = {
    coin: 'BTC',
    time: 1719900000000,
    levels: [
      [
        { px: '64999.9', sz: '1.5', n: 3 },
        { px: '64999.8', sz: '2.0', n: 1 },
      ],
      [{ px: '65000.1', sz: '0.75', n: 5 }],
    ],
  };

  it('reads levels[0]=bids, levels[1]=asks', () => {
    const b = parseHlBook(payload)!;
    expect(b.bids).toEqual([
      [64999.9, 1.5],
      [64999.8, 2],
    ]);
    expect(b.asks).toEqual([[65000.1, 0.75]]);
  });

  it('returns null on garbage', () => {
    expect(parseHlBook({ levels: [[]] })).toBeNull();
    expect(parseHlBook({})).toBeNull();
  });
});

describe('parseLighterBook', () => {
  const order = (price: string, qty: string) => ({
    order_index: 1,
    order_id: '1',
    owner_account_index: 7,
    initial_base_amount: qty,
    remaining_base_amount: qty,
    price,
    order_expiry: 1789532407887,
    transaction_time: 0,
  });
  const payload = {
    code: 200,
    total_asks: 3,
    asks: [order('2499.07', '0.0443'), order('2499.07', '0.5'), order('2499.10', '1.2')],
    total_bids: 2,
    bids: [order('2498.98', '1.3865'), order('2498.90', '0.25')],
  };

  it('merges single orders at one price into one level', () => {
    const b = parseLighterBook(payload)!;
    expect(b.asks).toEqual([
      [2499.07, 0.5443],
      [2499.1, 1.2],
    ]);
    expect(b.bids).toEqual([
      [2498.98, 1.3865],
      [2498.9, 0.25],
    ]);
  });

  it('returns null on garbage', () => {
    expect(parseLighterBook({ asks: [], bids: [] })).toBeNull();
    expect(parseLighterBook({})).toBeNull();
  });
});

describe('lighterMarketId', () => {
  const list = {
    code: 200,
    order_books: [
      { symbol: 'ETH/USDC', market_id: 2048, market_type: 'spot', status: 'active' },
      { symbol: 'ETH', market_id: 0, market_type: 'perp', status: 'active' },
      { symbol: 'BTC', market_id: 1, market_type: 'perp', status: 'active' },
      { symbol: 'OLD', market_id: 90, market_type: 'perp', status: 'inactive' },
    ],
  };

  it('finds the active perp market for a base coin, id 0 included', () => {
    expect(lighterMarketId(list, 'ETH')).toBe('0');
    expect(lighterMarketId(list, 'BTC')).toBe('1');
  });

  it('returns null for a spot-only, inactive or unknown coin', () => {
    expect(lighterMarketId(list, 'OLD')).toBeNull();
    expect(lighterMarketId(list, 'DOGE')).toBeNull();
    expect(lighterMarketId({}, 'ETH')).toBeNull();
  });

  it('lists every active perp once; the first active perp row per base decides', () => {
    const dup = { order_books: [
      ...list.order_books,
      { symbol: 'ETH', market_id: 77, market_type: 'perp', status: 'active' },
      { symbol: 'BAD', market_id: 'x', market_type: 'perp', status: 'active' },
      { symbol: 'BAD', market_id: 5, market_type: 'perp', status: 'active' },
    ] };
    expect([...lighterMarketIds(dup)]).toEqual([['ETH', '0'], ['BTC', '1']]);
    expect(lighterMarketId(dup, 'BAD')).toBeNull();
  });
});

describe('parseKrakenBook', () => {
  const payload = {
    result: 'success',
    orderBook: {
      bids: [
        [64999.9, 1.5],
        [64999.8, 2],
      ],
      asks: [[65000.1, 0.75]],
    },
  };

  it('reads numeric tuples under orderBook', () => {
    const b = parseKrakenBook(payload)!;
    expect(b.bids).toEqual([
      [64999.9, 1.5],
      [64999.8, 2],
    ]);
    expect(b.asks).toEqual([[65000.1, 0.75]]);
  });

  it('returns null on garbage', () => {
    expect(parseKrakenBook({ result: 'error' })).toBeNull();
    expect(parseKrakenBook(null)).toBeNull();
  });
});

describe('parseDeribitBook', () => {
  // Live-probed 2026-11-20: BTC_USDC-PERPETUAL has contract_size=0.0001 and fractional
  // base amounts; DOGE_USDC-PERPETUAL has contract_size=1. Both books report base coin qty.
  const btcPayload = {
    jsonrpc: '2.0',
    result: {
      timestamp: 1795114455799,
      state: 'open',
      instrument_name: 'BTC_USDC-PERPETUAL',
      bids: [
        [62965.5, 0.1501],
        [62965.6, 2.1588],
        [62965.4, 0.2495],
      ],
      asks: [
        [62966.0, 0.1501],
        [62965.7, 3.6246],
        [62966.9, 2.7389],
      ],
    },
  };

  const dogePayload = {
    jsonrpc: '2.0',
    result: {
      timestamp: 1795114458758,
      state: 'open',
      instrument_name: 'DOGE_USDC-PERPETUAL',
      bids: [
        [0.05884, 6171.0],
        [0.05883, 1102869.0],
      ],
      asks: [
        [0.05889, 280183.0],
        [0.0589, 548651.0],
      ],
    },
  };

  it('reads base-coin amounts verbatim without contract_size scaling and sorts best-first', () => {
    const btc = parseDeribitBook(btcPayload)!;
    expect(btc.bids).toEqual([
      [62965.6, 2.1588],
      [62965.5, 0.1501],
      [62965.4, 0.2495],
    ]);
    expect(btc.asks).toEqual([
      [62965.7, 3.6246],
      [62966.0, 0.1501],
      [62966.9, 2.7389],
    ]);
    const doge = parseDeribitBook(dogePayload)!;
    expect(doge.bids).toEqual([
      [0.05884, 6171],
      [0.05883, 1102869],
    ]);
    expect(doge.asks).toEqual([
      [0.05889, 280183],
      [0.0589, 548651],
    ]);
  });

  it('drops zero, negative, and non-numeric levels', () => {
    const b = parseDeribitBook({
      result: {
        state: 'open',
        bids: [
          [100, 0],
          [99, -1],
          ['bad', 1],
          [98, 1.5],
        ],
        asks: [[101, 2.5]],
      },
    })!;
    expect(b.bids).toEqual([[98, 1.5]]);
    expect(b.asks).toEqual([[101, 2.5]]);
  });

  it('returns null on JSON-RPC errors, missing or non-open state, empty books, or garbage', () => {
    expect(parseDeribitBook({ jsonrpc: '2.0', error: { code: -32602, message: 'Invalid params' } })).toBeNull();
    expect(parseDeribitBook({ result: { state: 'closed', bids: [[100, 1]], asks: [[101, 1]] } })).toBeNull();
    expect(parseDeribitBook({ result: { bids: [[100, 1]], asks: [[101, 1]] } })).toBeNull();
    expect(parseDeribitBook({ result: { state: 'open', bids: [], asks: [] } })).toBeNull();
    expect(parseDeribitBook(null)).toBeNull();
    expect(parseDeribitBook({})).toBeNull();
  });
});

describe('normalization invariants', () => {
  it('sorts bids desc and asks asc even when the venue sends them unsorted', () => {
    const b = parseBinanceBook({
      bids: [
        ['100', '1'],
        ['102', '1'],
        ['101', '1'],
      ],
      asks: [
        ['105', '1'],
        ['103', '1'],
        ['104', '1'],
      ],
    })!;
    expect(b.bids.map((l) => l[0])).toEqual([102, 101, 100]);
    expect(b.asks.map((l) => l[0])).toEqual([103, 104, 105]);
  });

  it('drops zero/negative/non-numeric levels', () => {
    const b = parseBinanceBook({
      bids: [
        ['100', '0'],
        ['99', '-1'],
        ['abc', '1'],
        ['98', '1'],
      ],
      asks: [],
    })!;
    expect(b.bids).toEqual([[98, 1]]);
    expect(b.asks).toEqual([]);
  });
});

describe('Aster book', () => {
  it("reads Aster's Binance-shaped depth from its own API", async () => {
    const { default: axios } = await import('axios');
    const { vi } = await import('vitest');
    const { fetchVenueBook } = await import('../../src/core/estimate/books');
    const get = vi.spyOn(axios, 'get').mockResolvedValueOnce({
      data: { lastUpdateId: 1, bids: [['1795.52', '22.274'], ['1795.51', '22.274']], asks: [['1795.53', '31.915']] },
    });
    const book = await fetchVenueBook('ASTER', 'ETH', 'USDT');
    expect(get.mock.calls[0][0]).toBe('https://fapi.asterdex.com/fapi/v1/depth?symbol=ETHUSDT&limit=100');
    expect(book?.bids[0]).toEqual([1795.52, 22.274]);
    expect(book?.asks[0]).toEqual([1795.53, 31.915]);
    get.mockRestore();
  });
});
