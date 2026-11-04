/**
 * POST /api/funding/preview carries each leg's venue execution time as a hedge
 * (spec A): exchange-side create → fill of filled MARKET IOC orders in the
 * CrossEx order history. Read-only, cached, outside the confirmed content.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fundingWorld, type FundingWorld } from '../helpers/funding-intent-fixture';

let w: FundingWorld;
afterEach(async () => {
  await w?.app.close();
});

const order = (symbol: string, ms: number, over: Record<string, string> = {}) =>
  ({ symbol, type: 'MARKET', timeInForce: 'IOC', executedQty: '0.1', createTime: '1000', updateTime: String(1000 + ms), ...over });

describe('funding preview execution time', () => {
  it('reports samples, median and max per leg venue from filled market IOC orders only', async () => {
    w = fundingWorld();
    // Default request: short OKX (hedge), long BINANCE (maker).
    w.state.historyOrders = [
      order('OKX_FUTURE_ETH_USDT', 7),
      order('BINANCE_FUTURE_ETH_USDT', 400), order('BINANCE_FUTURE_BTC_USDT', 500), order('BINANCE_FUTURE_ETH_USDT', 900),
      order('OKX_FUTURE_ETH_USDT', 5000, { type: 'LIMIT', timeInForce: 'GTC' }),
      order('OKX_FUTURE_ETH_USDT', 5000, { executedQty: '0' }),
      order('OKX_FUTURE_ETH_USDT', 5000, { executedQty: 'n/a' }),
      order('OKX_SPOT_ETH_USDT', 5000),
    ];
    const { body } = await w.preview();
    expect(body.data.executionTime).toEqual({
      short: { samples: 1, medianMs: 7, maxMs: 7 },
      long: { samples: 3, medianMs: 500, maxMs: 900 },
    });
  });

  it('is UNKNOWN without records or when the read fails, and never touches the confirmed content or its blockers', async () => {
    w = fundingWorld();
    w.state.historyOrders = [order('OKX_FUTURE_ETH_USDT', 7)];
    const known = (await w.preview()).body.data;
    expect(known.executionTime).toEqual({ short: { samples: 1, medianMs: 7, maxMs: 7 }, long: null });
    await w.app.close();

    w = fundingWorld();
    w.state.fail.add('historyOrders');
    const failed = (await w.preview()).body.data;
    expect(failed.executionTime).toEqual({ short: null, long: null });
    expect(failed.blockers).toEqual([]);
    expect(failed.previewId).toEqual(expect.any(String));
    expect(failed.contentHash).toBe(known.contentHash);
  });

  it('reuses one history read across previews within the cache window', async () => {
    w = fundingWorld();
    const spy = vi.spyOn(w.reads, 'historyOrders');
    await w.preview();
    await w.preview();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
