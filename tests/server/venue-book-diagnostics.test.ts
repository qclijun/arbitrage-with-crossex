import axios, { AxiosError } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchVenueBook, fetchVenueBookWithDiagnostics, venueSizeMultiplier, warmLighterMarkets } from '../../src/core/estimate/books';
import diagnosticsContract from '../fixtures/venue-book-diagnostics.json';

const adapter = axios.defaults.adapter;
afterEach(() => {
  axios.defaults.adapter = adapter;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('safe public book failure diagnostics', () => {
  it.each(diagnosticsContract.errorCodes)('preserves the shared diagnostic contract code %s', async (code) => {
    vi.stubEnv('GATE_PROXY', '');
    axios.defaults.adapter = async (config) => { throw new AxiosError('private-body', code, config); };
    const { failure } = await fetchVenueBookWithDiagnostics('HYPERLIQUID', 'HYPE', 'USDC');
    expect(failure?.errorCode).toBe(code);
    expect(diagnosticsContract.categories).toContain(failure?.category);
    expect(diagnosticsContract.stages).toContain(failure?.stage);
  });

  it.each([
    ['ECONNABORTED', undefined, 'timeout'],
    ['ETIMEDOUT', undefined, 'timeout'],
    // Our own total deadline aborts the request, which axios reports as ERR_CANCELED.
    ['ERR_CANCELED', undefined, 'timeout'],
    ['ECONNRESET', undefined, 'network'],
    ['ENOTFOUND', undefined, 'network'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', undefined, 'tls'],
    ['ERR_BAD_REQUEST', 429, 'http'],
    ['ERR_BAD_RESPONSE', 503, 'http'],
  ])('classifies %s without retaining private error contents', async (code, status, category) => {
    vi.stubEnv('GATE_PROXY', '');
    vi.spyOn(performance, 'now').mockReturnValueOnce(10).mockReturnValueOnce(2510);
    axios.defaults.adapter = async (config) => {
      throw new AxiosError('private-proxy-secret', code, config, {}, status ? {
        data: 'private-response-secret', status, statusText: 'private-status', headers: {}, config,
      } : undefined);
    };
    const result = await fetchVenueBookWithDiagnostics('HYPERLIQUID', 'HYPE', 'USDC');
    expect(result).toEqual({ book: null, failure: {
      category, stage: 'book', errorCode: code, httpStatus: status ?? null, elapsedMs: 2500,
    } });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(await fetchVenueBook('HYPERLIQUID', 'HYPE', 'USDC')).toBeNull();
  });

  it('records HTTP 200 with invalid metadata and does not fetch the book', async () => {
    const transport = vi.fn(async (config) => ({ data: {}, status: 200, statusText: 'OK', headers: {}, config }));
    axios.defaults.adapter = transport;
    const result = await fetchVenueBookWithDiagnostics('OKX', 'DIAGNOSTIC', 'USDT');
    expect(result.failure).toMatchObject({ category: 'invalid-response', stage: 'metadata', httpStatus: 200 });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('records HTTP 200 for an empty book and drops unknown error codes', async () => {
    axios.defaults.adapter = async (config) => ({ data: { levels: [[], []] }, status: 200, statusText: 'OK', headers: {}, config });
    expect((await fetchVenueBookWithDiagnostics('HYPERLIQUID', 'HYPE', 'USDC')).failure)
      .toMatchObject({ category: 'invalid-response', stage: 'book', httpStatus: 200 });
    axios.defaults.adapter = async (config) => { throw new AxiosError('secret', 'secret-code', config); };
    expect((await fetchVenueBookWithDiagnostics('HYPERLIQUID', 'HYPE', 'USDC')).failure)
      .toMatchObject({ category: 'network', errorCode: null, httpStatus: null });
  });

  it('a boot warm-up fills LIGHTER market ids, so a later book skips discovery', async () => {
    vi.stubEnv('GATE_PROXY', '');
    const urls: string[] = [];
    axios.defaults.adapter = async (config) => {
      urls.push(config.url!);
      const data = config.url!.endsWith('/orderBooks')
        ? { order_books: [{ symbol: 'WARMX', market_id: 42, market_type: 'perp', status: 'active' }] }
        : {};
      return { data, status: 200, statusText: 'OK', headers: {}, config };
    };
    expect(await warmLighterMarkets()).toBe(1);
    const { failure } = await fetchVenueBookWithDiagnostics('LIGHTER', 'WARMX', 'USDC');
    expect(failure?.stage).toBe('book');
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain('market_id=42');
  });

  it('a cold LIGHTER discovery during the warm-up waits for it instead of fetching the list again', async () => {
    vi.stubEnv('GATE_PROXY', '');
    const urls: string[] = [];
    let release!: () => void;
    const listed = new Promise<void>((resolve) => { release = resolve; });
    axios.defaults.adapter = async (config) => {
      urls.push(config.url!);
      if (config.url!.endsWith('/orderBooks')) await listed;
      const data = config.url!.endsWith('/orderBooks')
        ? { order_books: [{ symbol: 'WAITX', market_id: 7, market_type: 'perp', status: 'active' }] }
        : {};
      return { data, status: 200, statusText: 'OK', headers: {}, config };
    };
    const warm = warmLighterMarkets();
    const book = fetchVenueBookWithDiagnostics('LIGHTER', 'WAITX', 'USDC');
    setTimeout(release, 50);
    await warm;
    expect((await book).failure?.stage).toBe('book');
    expect(urls.filter((u) => u.endsWith('/orderBooks'))).toHaveLength(1);
    expect(urls.at(-1)).toContain('market_id=7');
  });

  it('a failed warm-up lets a waiting LIGHTER lookup run its own discovery', async () => {
    vi.stubEnv('GATE_PROXY', '');
    const urls: string[] = [];
    let lists = 0;
    axios.defaults.adapter = async (config) => {
      urls.push(config.url!);
      if (config.url!.endsWith('/orderBooks') && ++lists === 1) throw new AxiosError('down', 'ECONNRESET', config);
      const data = config.url!.endsWith('/orderBooks')
        ? { order_books: [{ symbol: 'FAILX', market_id: 9, market_type: 'perp', status: 'active' }] }
        : {};
      return { data, status: 200, statusText: 'OK', headers: {}, config };
    };
    const warm = warmLighterMarkets().catch(() => 'failed');
    const book = await fetchVenueBookWithDiagnostics('LIGHTER', 'FAILX', 'USDC');
    expect(await warm).toBe('failed');
    expect(book.failure?.stage).toBe('book');
    expect(urls.filter((u) => u.endsWith('/orderBooks'))).toHaveLength(2);
    expect(urls.at(-1)).toContain('market_id=9');
  });

  it('a LIGHTER lookup waiting on a stalled warm-up still ends at its own 2.5 s budget', async () => {
    vi.stubEnv('GATE_PROXY', '');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    axios.defaults.adapter = async (config) => {
      await stalled;
      return { data: { order_books: [] }, status: 200, statusText: 'OK', headers: {}, config };
    };
    const warm = warmLighterMarkets().catch(() => 0);
    try {
      const book = fetchVenueBookWithDiagnostics('LIGHTER', 'STALLX', 'USDC');
      await vi.advanceTimersByTimeAsync(2500);
      expect((await book).failure).toMatchObject({ category: 'timeout', stage: 'discovery' });
    } finally {
      // Unstall the warm-up even if an assertion failed, so its marker cannot leak into later tests.
      release();
      await warm;
      vi.useRealTimers();
    }
  });

  it('a finished warm-up does not clear the marker of a later one', async () => {
    vi.stubEnv('GATE_PROXY', '');
    const urls: string[] = [];
    const gates: Array<() => void> = [];
    axios.defaults.adapter = async (config) => {
      urls.push(config.url!);
      let data = {};
      if (config.url!.endsWith('/orderBooks')) {
        const nth = gates.length;
        await new Promise<void>((resolve) => gates.push(resolve));
        // Only the second list knows OTHERX, so the first warm-up cannot satisfy the lookup.
        data = { order_books: nth === 0 ? [] : [{ symbol: 'OTHERX', market_id: 3, market_type: 'perp', status: 'active' }] };
      }
      return { data, status: 200, statusText: 'OK', headers: {}, config };
    };
    const first = warmLighterMarkets();
    const second = warmLighterMarkets();
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[0]();
    await first;
    await new Promise((r) => setTimeout(r, 0)); // let the first warm-up's cleanup run
    // The second warm-up is still in flight: a cold lookup must wait on it, not download the list itself.
    const book = fetchVenueBookWithDiagnostics('LIGHTER', 'OTHERX', 'USDC');
    await new Promise((r) => setTimeout(r, 20));
    const listsWhileWaiting = urls.filter((u) => u.endsWith('/orderBooks')).length;
    gates.forEach((open) => open());
    await second;
    expect(listsWhileWaiting).toBe(2);
    expect((await book).failure?.stage).toBe('book');
    expect(urls.filter((u) => u.endsWith('/orderBooks'))).toHaveLength(2);
  });

  it('preserves valid normalized books with no failure evidence', async () => {
    axios.defaults.adapter = async (config) => ({ data: { levels: [[{ px: '100', sz: '2' }], [{ px: '101', sz: '3' }]] }, status: 200, statusText: 'OK', headers: {}, config });
    const result = await fetchVenueBookWithDiagnostics('HYPERLIQUID', 'HYPE', 'USDC');
    expect(result.book?.bids).toEqual([[100, 2]]);
    expect(result.failure).toBeNull();
  });

  it('fetches Deribit linear USDC books at depth=100 in base-coin units with no metadata call', async () => {
    vi.stubEnv('GATE_PROXY', '');
    const urls: string[] = [];
    axios.defaults.adapter = async (config) => {
      urls.push(config.url!);
      const data = config.url!.includes('BTC_USDC-PERPETUAL')
        ? { jsonrpc: '2.0', result: { state: 'open', bids: [[62965.6, 2.1588]], asks: [[62965.7, 3.6246]] } }
        : { jsonrpc: '2.0', result: { state: 'open', bids: [[0.05884, 6171]], asks: [[0.05889, 280183]] } };
      return { data, status: 200, statusText: 'OK', headers: {}, config };
    };
    const btc = await fetchVenueBookWithDiagnostics('DERIBIT', 'BTC', 'USDC');
    const doge = await fetchVenueBookWithDiagnostics('DERIBIT', 'DOGE', 'USDC');
    expect(btc.failure).toBeNull();
    expect(btc.book).toMatchObject({ bids: [[62965.6, 2.1588]], asks: [[62965.7, 3.6246]] });
    expect(doge.failure).toBeNull();
    expect(doge.book).toMatchObject({ bids: [[0.05884, 6171]], asks: [[0.05889, 280183]] });
    expect(urls).toEqual([
      'https://www.deribit.com/api/v2/public/get_order_book?instrument_name=BTC_USDC-PERPETUAL&depth=100',
      'https://www.deribit.com/api/v2/public/get_order_book?instrument_name=DOGE_USDC-PERPETUAL&depth=100',
    ]);
    expect(await venueSizeMultiplier('DERIBIT', 'BTC', 'USDC')).toBe(1);
  });

  it('rejects non-USDC Deribit requests at setup as unsupported with zero HTTP requests', async () => {
    const transport = vi.fn(async (config) => ({ data: {}, status: 200, statusText: 'OK', headers: {}, config }));
    axios.defaults.adapter = transport;
    for (const quote of ['USDT', 'USD']) {
      const result = await fetchVenueBookWithDiagnostics('DERIBIT', 'BTC', quote);
      expect(result).toEqual({
        book: null,
        failure: { category: 'unsupported', stage: 'setup', httpStatus: null, errorCode: null, elapsedMs: expect.any(Number) },
      });
    }
    expect(await venueSizeMultiplier('DERIBIT', 'BTC', 'USD')).toBeNull();
    expect(transport).not.toHaveBeenCalled();
  });

  it('classifies Deribit HTTP, timeout, and JSON-RPC error failures without leaking upstream messages', async () => {
    vi.stubEnv('GATE_PROXY', '');
    axios.defaults.adapter = async (config) => {
      throw new AxiosError('private-deribit-secret', 'ERR_BAD_REQUEST', config, {}, {
        data: 'private-deribit-secret', status: 400, statusText: 'Bad Request', headers: {}, config,
      });
    };
    const badReq = await fetchVenueBookWithDiagnostics('DERIBIT', 'BTC', 'USDC');
    expect(badReq.failure).toMatchObject({ category: 'http', stage: 'book', httpStatus: 400, errorCode: 'ERR_BAD_REQUEST' });
    expect(JSON.stringify(badReq)).not.toContain('private-deribit-secret');

    axios.defaults.adapter = async (config) => {
      throw new AxiosError('private-deribit-secret', 'ECONNABORTED', config);
    };
    const timedOut = await fetchVenueBookWithDiagnostics('DERIBIT', 'BTC', 'USDC');
    expect(timedOut.failure).toMatchObject({ category: 'timeout', stage: 'book', httpStatus: null, errorCode: 'ECONNABORTED' });

    axios.defaults.adapter = async (config) => ({
      data: { jsonrpc: '2.0', error: { code: 10028, message: 'private-rate-limit' } },
      status: 200, statusText: 'OK', headers: {}, config,
    });
    const rpcErr = await fetchVenueBookWithDiagnostics('DERIBIT', 'BTC', 'USDC');
    expect(rpcErr.failure).toMatchObject({ category: 'invalid-response', stage: 'book', httpStatus: 200 });
    expect(JSON.stringify(rpcErr)).not.toContain('private-rate-limit');
  });
});
