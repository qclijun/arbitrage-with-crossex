import { afterEach, describe, expect, it, vi } from 'vitest';
import { FUNDING_FEEDS } from '../../src/core/funding/feeds';
import { createOfficialFundingCatalog } from '../../src/core/funding/official-catalog';
import { createFundingServices } from '../../src/server/funding/services';

const symbol = 'BINANCE_FUTURE_BTC_USDT';
const rule = { symbol, exchangeType: 'BINANCE', businessType: 'FUTURE', state: 'live', delistTime: '0' };
const native = (status: string) => ({ symbols: [{ symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', marginAsset: 'USDT',
  status, contractType: 'PERPETUAL', underlyingType: 'COIN', onboardDate: 1_600_000_000_000 }] });

afterEach(() => vi.restoreAllMocks());

describe('funding services catalog admission', () => {
  it('uses a targeted catalog refresh immediately instead of waiting for the next market round', async () => {
    let now = 1_000_000;
    let status = 'TRADING';
    const catalog = createOfficialFundingCatalog({
      rules: async () => [rule], read: async () => native(status), now: () => now,
    });
    vi.spyOn(FUNDING_FEEDS, 'BINANCE').mockResolvedValue([{ base: 'BTC', quote: 'USDT', contractId: 'BTCUSDT',
      rate: 0.0001, rateText: '0.0001', intervalHours: 8, markPrice: null, nextFundingTime: null }]);
    const services = createFundingServices({ contracts: catalog.contracts, catalog });
    await services.runOnce();
    expect(services.funding.legOf(symbol)).toEqual({ venue: 'BINANCE', contractId: 'BTCUSDT' });

    status = 'DELISTED';
    now += 120_001;
    const blockers = await services.funding.ensureFresh!(['BINANCE']);
    expect(blockers).toEqual([]);
    expect(services.funding.legOf(symbol)).toBeNull();
  });
});
