import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FUNDING_FEEDS } from '../../src/core/funding/feeds';
import { FundingHistoryCache, legKey } from '../../src/core/funding/history-cache';
import { createFundingHistoryRefresher } from '../../src/core/funding/history-collector';
import { captureHistory, restoredSnapshot, type PersistedHistory } from '../../src/core/funding/history-persistence';
import { createOfficialHistorySources } from '../../src/core/funding/official-history';
import type { PublicRead } from '../../src/core/funding/official-public';
import type { Level } from '../../src/core/funding/scenario';
import { WINDOW_MINUTES, type BookSample } from '../../src/server/funding/book-samples/median';
import { openFundingHistoryStore } from '../../src/server/funding/history-store';
import { createFundingServices } from '../../src/server/funding/services';
import { fundingWorld, LEGS, type FundingWorld } from '../helpers/funding-intent-fixture';
import { CUTOFF, D, H, NOW, live } from '../helpers/funding-ranking-fixture';
import { run } from '../helpers/funding-history-stub';

let w: FundingWorld | undefined;
let dir: string | undefined;

afterEach(async () => {
  await w?.app.close();
  w = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (dir) { fs.rmSync(dir, { recursive: true, force: true }); dir = undefined; }
});

const USDC_LONG = 'BINANCE_FUTURE_ETH_USDC';

it('blocks same-venue Binance USDT/USDC pairs during preview with same-venue-pair', async () => {
  const world = fundingWorld();
  w = world;
  LEGS[USDC_LONG] = { venue: 'BINANCE', contractId: 'ETHUSDC' };
  world.state.rules.push({
    symbol: USDC_LONG, state: 'live', businessType: 'FUTURE', lotSize: '0.001',
    minSize: '0.001', minNotional: '5', tickSize: '0.01', maxMarketSize: '100', maxLimitSize: '100',
  });
  world.state.leverageMax.set(USDC_LONG, 50);
  world.state.leverage[USDC_LONG] = '10';
  world.state.books[USDC_LONG] = { book: { bids: [[2499.9, 10]], asks: [[2500.1, 10]], ts: 0 }, failure: null };
  try {
    const res = await world.preview({
      short: { venue: 'BINANCE', contractId: 'ETHUSDT', symbol: 'BINANCE_FUTURE_ETH_USDT' },
      long: { venue: 'BINANCE', contractId: 'ETHUSDC', symbol: USDC_LONG },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.previewId).toBeNull();
    expect(res.body.data.blockers.map((b: { code: string }) => b.code)).toContain('same-venue-pair');
  } finally {
    delete LEGS[USDC_LONG];
  }
});

it('does not borrow BINANCE USDT book samples when previewing a BINANCE USDC leg', async () => {
  const books: Record<string, { bids: Level[]; asks: Level[] }> = {
    BINANCE: { bids: [['2497.5', '10']], asks: [['2600', '10']] },
    OKX: { bids: [['2500', '10']], asks: [['2600', '10']] },
  };
  const bookSamples = {
    read: (venue: string, base: string, since: number): BookSample[] => (base !== 'ETH' || !books[venue] ? []
      : Array.from({ length: WINDOW_MINUTES }, (_, i) => ({ minute: since + 1 + i, ...books[venue]! }))),
  };
  const world = fundingWorld({ bookSamples });
  w = world;
  LEGS[USDC_LONG] = { venue: 'BINANCE', contractId: 'ETHUSDC' };
  world.state.rules.push({
    symbol: USDC_LONG, state: 'live', businessType: 'FUTURE', lotSize: '0.001',
    minSize: '0.001', minNotional: '5', tickSize: '0.01', maxMarketSize: '100', maxLimitSize: '100',
  });
  world.state.leverageMax.set(USDC_LONG, 50);
  world.state.leverage[USDC_LONG] = '10';
  world.state.books[USDC_LONG] = { book: { bids: [[2499.9, 10]], asks: [[2500.1, 10]], ts: 0 }, failure: null };
  try {
    const res = await world.preview({
      short: { venue: 'OKX', contractId: 'ETH-USDT-SWAP', symbol: 'OKX_FUTURE_ETH_USDT' },
      long: { venue: 'BINANCE', contractId: 'ETHUSDC', symbol: USDC_LONG },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.blockers).toEqual([]);
    expect(res.body.data.content).toMatchObject({
      currency: 'USDT',
      fx: 'parity:USDC=USDT',
      entryMedian: { status: 'none', reason: 'unavailable' },
    });
  } finally {
    delete LEGS[USDC_LONG];
  }
});

function binanceHistoryReader(cutoff: number): { read: PublicRead; requests: string[] } {
  const requests: string[] = [];
  const start = cutoff - 400 * D;
  const read: PublicRead = async (_venue, url) => {
    const q = new URL(url).searchParams;
    const symbol = q.get('symbol')!;
    const startTime = Number(q.get('startTime'));
    const endTime = Number(q.get('endTime'));
    requests.push(`${symbol}:${startTime}:${endTime}`);
    const rate = symbol === 'BTCUSDC' ? '0.0001' : '0.0002';
    const out: Array<{ symbol: string; fundingTime: number; fundingRate: string; rateType: string }> = [];
    for (let t = start; t <= cutoff; t += 8 * H) {
      if (t >= startTime && t <= endTime) out.push({ symbol, fundingTime: t, fundingRate: rate, rateType: 'Regular' });
    }
    return out.slice(0, 1000);
  };
  return { read, requests };
}

const btcUsdt = { venue: 'BINANCE', contractId: 'BTCUSDT' };
const btcUsdc = { venue: 'BINANCE', contractId: 'BTCUSDC' };
const evaluateLeg = (cache: FundingHistoryCache, key: typeof btcUsdc, days: 30 | 365) =>
  cache.evaluate({ underlying: 'BTC', short: key, long: key, days }, Date.now())!;

async function seedBinanceHistoryFile(tempDir: string): Promise<string> {
  const file = path.join(tempDir, 'funding-history.sqlite');
  const store = openFundingHistoryStore(file);
  await store.load();
  const { read } = binanceHistoryReader(CUTOFF);
  const sources = createOfficialHistorySources({
    read,
    now: Date.now,
    context: () => ({ listing: { at: CUTOFF - 400 * D, evidence: 'official onboardDate', kind: 'listed-at' }, rules: [] }),
  });
  let saved: PersistedHistory | null = null;
  await run(createFundingHistoryRefresher({
    cache: new FundingHistoryCache(),
    sources,
    legs: async () => [btcUsdt, btcUsdc],
    inferCadence: true,
    persist: (snapshot) => { saved = captureHistory(snapshot); },
  }));
  await store.save(saved!);
  store.close();
  return file;
}

it('restores Binance USDT and USDC 365d history distinctly across restart and confirms both on one incremental read', async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-binance-usdc-'));
  vi.useFakeTimers({ now: NOW });
  const file = await seedBinanceHistoryFile(dir);

  const reopened = openFundingHistoryStore(file);
  const loaded = await reopened.load();
  reopened.close();
  if (loaded.outcome !== 'restored') throw new Error(loaded.outcome);
  const cache = new FundingHistoryCache();
  cache.restore(restoredSnapshot(loaded.state));

  const usdcRestored = evaluateLeg(cache, btcUsdc, 365);
  const usdtRestored = evaluateLeg(cache, btcUsdt, 365);
  expect(usdcRestored).toMatchObject({ coverage: 'complete', historyEligible: false, short: { restored: true } });
  expect(usdtRestored).toMatchObject({ coverage: 'complete', historyEligible: false, short: { restored: true } });
  expect(cache.snapshot()!.legs.get(legKey(btcUsdc))!.records.records.get(`${CUTOFF}:regular`)![0]!.event.rate).toBe('0.0001');
  expect(cache.snapshot()!.legs.get(legKey(btcUsdt))!.records.records.get(`${CUTOFF}:regular`)![0]!.event.rate).toBe('0.0002');

  vi.setSystemTime(NOW + 10 * 60_000);
  const { read, requests } = binanceHistoryReader(CUTOFF);
  const sources = createOfficialHistorySources({
    read,
    now: Date.now,
    context: () => ({ listing: { at: CUTOFF - 400 * D, evidence: 'official onboardDate', kind: 'listed-at' }, rules: [] }),
  });
  await run(createFundingHistoryRefresher({ cache, sources, legs: async () => [btcUsdt, btcUsdc], inferCadence: true }));
  // Only one incremental read per leg; no 365d backfill re-fetch.
  expect(requests).toHaveLength(2);
  expect(evaluateLeg(cache, btcUsdc, 365)).toMatchObject({ coverage: 'complete', historyEligible: true });
  expect(evaluateLeg(cache, btcUsdt, 365)).toMatchObject({ coverage: 'complete', historyEligible: true });
});

it('retains restored Binance USDC and USDT history across boot catalog failure, then refreshes on recovery', async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-binance-usdc-retain-'));
  vi.useFakeTimers({ now: NOW });
  const file = await seedBinanceHistoryFile(dir);

  vi.spyOn(FUNDING_FEEDS, 'BINANCE').mockResolvedValue([]);
  const { read, requests } = binanceHistoryReader(CUTOFF);
  const sources = createOfficialHistorySources({
    read,
    now: Date.now,
    context: () => ({ listing: { at: CUTOFF - 400 * D, evidence: 'official onboardDate', kind: 'listed-at' }, rules: [] }),
  });
  let ready = false;
  const store = openFundingHistoryStore(file);
  const services = createFundingServices({
    persistence: store,
    sources,
    contracts: async () => ({
      listings: ready ? [
        { ...live('BINANCE', 'BTCUSDT', 'BTC'), symbol: 'BINANCE_FUTURE_BTC_USDT' },
        { ...live('BINANCE', 'BTCUSDC', 'BTC'), symbol: 'BINANCE_FUTURE_BTC_USDC' },
      ] : [],
      rejected: ready ? [] : [
        { symbol: 'BINANCE_FUTURE_BTC_USDT', reason: 'native-source-failed' },
        { symbol: 'BINANCE_FUTURE_BTC_USDC', reason: 'native-source-failed' },
      ],
    }),
  });
  services.start();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(evaluateLeg(services.funding.history, btcUsdc, 365)).toMatchObject({
    coverage: 'complete', historyEligible: false, short: { restored: true },
  });
  expect(requests).toHaveLength(0);

  ready = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(requests).toHaveLength(2);
  expect(evaluateLeg(services.funding.history, btcUsdc, 365)).toMatchObject({ coverage: 'complete', historyEligible: true });
  expect(evaluateLeg(services.funding.history, btcUsdt, 365)).toMatchObject({ coverage: 'complete', historyEligible: true });
  services.stop();
  store.close();
});
