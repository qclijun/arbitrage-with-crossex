import { describe, expect, it } from 'vitest';
import type { FundingRuleSymbol } from '../../src/core/funding/contract-identity';
import { createOfficialFundingCatalog } from '../../src/core/funding/official-catalog';
import type { PublicRead } from '../../src/core/funding/official-public';

const rule = (venue: string, base: string): FundingRuleSymbol => ({
  symbol: `${venue}_FUTURE_${base}_USDT`, exchangeType: venue, businessType: 'FUTURE', state: 'live', delistTime: '0',
});
const binance = { symbols: [{ symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', marginAsset: 'USDT',
  status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN', onboardDate: 1_600_000_000_000 }] };
const okx = { code: '0', data: [{ instId: 'BTC-USDT-SWAP', instType: 'SWAP', ctType: 'linear', settleCcy: 'USDT',
  ctValCcy: 'BTC', state: 'live', listTime: '1600000000000' }] };

function world() {
  let now = 1_000_000;
  const calls: string[] = [];
  const fail = new Set<string>();
  const read: PublicRead = async (venue) => {
    calls.push(venue);
    if (fail.has(venue)) throw new Error(`${venue} down`);
    return venue === 'OKX' ? okx : binance;
  };
  const rules = async () => {
    calls.push('RULES');
    if (fail.has('RULES')) throw new Error('rules down');
    return [rule('BINANCE', 'BTC'), rule('OKX', 'BTC'), rule('ASTER', 'BTC')];
  };
  const create = () => createOfficialFundingCatalog({ rules, read, now: () => now });
  const catalog = create();
  return { catalog, restart: create, calls, fail, advance: (ms: number) => { now += ms; } };
}

describe('official catalog TTL', () => {
  it('reuses rules and every venue for 300 seconds, then refreshes each source', async () => {
    const w = world();
    await w.catalog.contracts();
    expect(w.calls.sort()).toEqual(['ASTER', 'BINANCE', 'OKX', 'RULES']);

    w.calls.length = 0;
    w.advance(299_999);
    await w.catalog.contracts();
    expect(w.calls).toEqual([]);

    w.advance(1);
    await w.catalog.contracts();
    expect(w.calls.sort()).toEqual(['ASTER', 'BINANCE', 'OKX', 'RULES']);
  });

  it('starts cold in a new process-local catalog even when the old cache is fresh', async () => {
    const w = world();
    await w.catalog.contracts();
    w.calls.length = 0;
    w.advance(1_000);
    await w.restart().contracts();
    expect(w.calls.sort()).toEqual(['ASTER', 'BINANCE', 'OKX', 'RULES']);
  });

  it('coalesces background and admission refreshes so an older response cannot overwrite newer state', async () => {
    let now = 1_000_000;
    let calls = 0;
    let hold = false;
    const releases: Array<() => void> = [];
    const catalog = createOfficialFundingCatalog({
      rules: async () => [rule('BINANCE', 'BTC')],
      read: async () => {
        calls += 1;
        if (hold) await new Promise<void>((resolve) => releases.push(resolve));
        return binance;
      },
      now: () => now,
    });
    await catalog.contracts();
    now += 300_000;
    hold = true;

    const background = catalog.contracts();
    await new Promise((resolve) => setImmediate(resolve));
    const admission = catalog.ensureFresh(['BINANCE']);
    await new Promise((resolve) => setImmediate(resolve));
    const concurrentReads = releases.length;
    for (const release of releases) release();
    await Promise.all([background, admission]);

    expect(concurrentReads).toBe(1);
    expect(calls).toBe(2);
    expect((await admission).blockers).toEqual([]);
  });

  it('accepts sources at exactly 120 seconds and refreshes only required sources one millisecond later', async () => {
    const w = world();
    await w.catalog.contracts();
    w.calls.length = 0;
    w.advance(120_000);
    expect((await w.catalog.ensureFresh(['BINANCE'])).blockers).toEqual([]);
    expect(w.calls).toEqual([]);

    w.advance(1);
    expect(w.catalog.freshnessBlockers(['BINANCE'])).toEqual([{ code: 'catalog-stale', message: 'catalog is stale for RULES, BINANCE' }]);
    expect((await w.catalog.ensureFresh(['BINANCE'])).blockers).toEqual([]);
    expect(w.calls.sort()).toEqual(['BINANCE', 'RULES']);
  });

  it('keeps failed venue evidence and refreshes only the stale requested venue for admission', async () => {
    const w = world();
    await w.catalog.contracts();
    w.advance(300_000);
    w.fail.add('OKX');
    const degraded = await w.catalog.contracts();
    expect(degraded.listings.map((l) => l.venue).sort()).toEqual(['ASTER', 'BINANCE', 'OKX']);
    expect(degraded.failures).toMatchObject({ OKX: { at: 1_300_000 } });
    expect(w.catalog.historyContext('OKX', 'BTC-USDT-SWAP')).toMatchObject({ listing: { at: 1_600_000_000_000 } });

    w.calls.length = 0;
    w.fail.clear();
    const fresh = await w.catalog.ensureFresh(['BINANCE', 'OKX']);
    expect(fresh.blockers).toEqual([]);
    expect(w.calls).toEqual(['OKX']);
  });

  it('does not re-stamp failed rules or venues and retries only those failed sources', async () => {
    const w = world();
    await w.catalog.contracts();
    w.advance(120_001);
    w.fail.add('RULES');
    w.fail.add('OKX');
    w.calls.length = 0;

    const failed = await w.catalog.ensureFresh(['BINANCE', 'OKX']);
    expect(w.calls.sort()).toEqual(['BINANCE', 'OKX', 'RULES']);
    expect(failed.blockers).toEqual([{ code: 'catalog-refresh-failed', message: 'catalog refresh failed for OKX, RULES' }]);
    expect(w.catalog.snapshot()?.listings.map((l) => l.venue).sort()).toEqual(['ASTER', 'BINANCE', 'OKX']);

    w.calls.length = 0;
    w.fail.clear();
    const recovered = await w.catalog.ensureFresh(['BINANCE', 'OKX']);
    expect(recovered.blockers).toEqual([]);
    expect(w.calls.sort()).toEqual(['OKX', 'RULES']);
  });
});
