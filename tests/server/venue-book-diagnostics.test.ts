import axios, { AxiosError } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchVenueBook, fetchVenueBookWithDiagnostics, warmLighterMarkets } from '../../src/core/estimate/books';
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

  it('preserves valid normalized books with no failure evidence', async () => {
    axios.defaults.adapter = async (config) => ({ data: { levels: [[{ px: '100', sz: '2' }], [{ px: '101', sz: '3' }]] }, status: 200, statusText: 'OK', headers: {}, config });
    const result = await fetchVenueBookWithDiagnostics('HYPERLIQUID', 'HYPE', 'USDC');
    expect(result.book?.bids).toEqual([[100, 2]]);
    expect(result.failure).toBeNull();
  });
});
