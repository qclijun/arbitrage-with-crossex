import { describe, expect, it } from 'vitest';
import type { AssetBorosOpen, AssetGroup, AssetPerpOpen } from '../../api/types';
import type { SlicesResponse } from '../../lib/fundingApplicability';
import { deriveAsset } from './assetModel';

const NOW = 1_795_900_000;
const PX = 90_000;

const perp = (venue: string, side: 'LONG' | 'SHORT', symbol: string, qty: number): AssetPerpOpen => ({
  symbol, venue, side, qty, notionalUsd: qty * PX, entryPrice: PX, markPrice: PX, leverage: 5,
  upnlUsd: 0, fundingUsd: 0, feesUsd: 0, imUsd: qty * PX / 5, openedAt: NOW - 86_400,
});
const boros = (venue: string, side: 'LONG' | 'SHORT'): AssetBorosOpen => ({
  marketId: 243, venue, spreadVenues: null, maturity: NOW + 20 * 86_400, collateral: 'BTC', side, sizeToken: 0.1224,
  notionalUsd: 0.1224 * PX, entryApr: 0.05, markApr: 0.05, floatingApr: 0.05, settleUsd: 0, mtmUsd: 0, imUsd: 100,
});
const group: AssetGroup = {
  base: 'BTC', supported: true, priceUsd: PX, earliestSec: NOW - 86_400, perpClosed: [], borosHistory: [],
  perpOpen: [
    perp('BYBIT', 'LONG', 'BYBIT_FUTURE_BTC_USDT', 0.262),
    perp('GATE', 'LONG', 'GATE_FUTURE_BTC_USDT', 0.3564),
    perp('HYPERLIQUID', 'SHORT', 'HYPERLIQUID_FUTURE_BTC_USDC', 0.3061),
    perp('LIGHTER', 'SHORT', 'LIGHTER_FUTURE_BTC_USDC', 0.3452),
    perp('OKX', 'LONG', 'OKX_FUTURE_BTC_USDT', 0.0329),
  ],
  // Two singles at one maturity: the four-leg unit behind Gate/HL's unclaimed 0.1224.
  borosOpen: [{ ...boros('GATE', 'LONG') }, { ...boros('HYPERLIQUID', 'SHORT'), marketId: 244 }],
};
const slice = (id: string, long: string, short: string, qty: string, reducible = qty): SlicesResponse['slices'][number] => ({
  id, kind: 'funding-two-leg', source: null, createdAt: 0,
  legs: [
    { leg: 'long', account: 'crossex', contract: `${long}_FUTURE_BTC_USDT`, side: 'long', unit: 'BTC', qty },
    { leg: 'short', account: 'crossex', contract: short === 'HYPERLIQUID' || short === 'LIGHTER' ? `${short}_FUTURE_BTC_USDC` : `${short}_FUTURE_BTC_USDT`, side: 'short', unit: 'BTC', qty },
  ],
  reducible: { long: { qty, reserved: '0', reducible }, short: { qty, reserved: '0', reducible } },
});
const SLICES = [
  ...['0.031', ...Array<string>(7).fill('0.033')].map((q, i) => slice(`fs-bybit-${i}`, 'BYBIT', 'LIGHTER', q)),
  slice('claim:7ca323a5', 'GATE', 'HYPERLIQUID', '0.1837', '0.1'),
  slice('fs-ba1043ee', 'GATE', 'LIGHTER', '0.0503'),
  slice('fs-okx', 'OKX', 'LIGHTER', '0.0329'),
];

const units = (d: ReturnType<typeof deriveAsset>) => [
  ...d.pairs.map((p) => `pair ${p.longVenue}/${p.shortVenue} ${p.size.toFixed(4)}`),
  ...d.perpOnly.map((p) => `${p.slices ? 'floating' : 'missing'} ${p.longVenue}/${p.shortVenue} ${p.size.toFixed(4)} ${p.missingLong}/${p.missingShort}`),
].sort();

describe('deriveAsset with the slice ledger', () => {
  it('builds the ledger units and the Boros four-leg unit from the rest', () => {
    const d = deriveAsset(group, {}, 0, NOW, undefined, null, SLICES);
    expect(units(d)).toEqual([
      'floating BYBIT/LIGHTER 0.2620 0/0',
      'floating GATE/HYPERLIQUID 0.1837 0/0',
      'floating GATE/LIGHTER 0.0503 0/0',
      'floating OKX/LIGHTER 0.0329 0/0',
      'pair GATE/HYPERLIQUID 0.1224',
    ]);
    expect(d.unpairedPerps).toEqual([]);
    expect(d.ownershipUnknown).toBe(false);
    const claim = d.perpOnly.find((p) => p.longVenue === 'GATE' && p.shortVenue === 'HYPERLIQUID')!;
    expect(claim.slices).toEqual([{ id: 'claim:7ca323a5', reducible: 0.1 }]);
    expect([claim.long.sizeBase, claim.short.sizeBase].map((n) => n.toFixed(4))).toEqual(['0.1837', '0.1837']);
  });

  it('keeps a slice leg whose partner is not held out of every pair', () => {
    const g: AssetGroup = { ...group, perpOpen: [perp('BYBIT', 'LONG', 'BYBIT_FUTURE_BTC_USDT', 0.1), perp('LIGHTER', 'SHORT', 'LIGHTER_FUTURE_BTC_USDC', 0.1)], borosOpen: [] };
    const d = deriveAsset(g, {}, 0, NOW, undefined, null, [slice('fs-gone', 'BYBIT', 'DERIBIT', '0.1')]);
    expect(units(d)).toEqual([]);
    expect(d.unpairedPerps.map((p) => `${p.venue} ${p.sizeBase}`).sort()).toEqual(['BYBIT 0.1', 'LIGHTER 0.1']);
  });

  it('claims a Binance USDC twin leg for the funding slices naming it (live 2026-12 BTC book)', () => {
    const twinSlice = (id: string): SlicesResponse['slices'][number] => ({
      id, kind: 'funding-two-leg', source: null, createdAt: 0,
      legs: [
        { leg: 'long', account: 'crossex', contract: 'BINANCE_FUTURE_BTC_USDC', side: 'long', unit: 'BTC', qty: '0.021' },
        { leg: 'short', account: 'crossex', contract: 'HYPERLIQUID_FUTURE_BTC_USDC', side: 'short', unit: 'BTC', qty: '0.021' },
      ],
      reducible: { long: { qty: '0.021', reserved: '0', reducible: '0.021' }, short: { qty: '0.021', reserved: '0', reducible: '0.021' } },
    });
    const g: AssetGroup = {
      ...group,
      borosOpen: [],
      perpOpen: [
        { ...perp('BINANCE', 'LONG', 'BINANCE_FUTURE_BTC_USDC', 0.084), quoteTwin: true },
        perp('BYBIT', 'LONG', 'BYBIT_FUTURE_BTC_USDT', 0.021),
        perp('HYPERLIQUID', 'SHORT', 'HYPERLIQUID_FUTURE_BTC_USDC', 0.105),
      ],
    };
    const d = deriveAsset(g, {}, 0, NOW, undefined, null, [
      ...Array<number>(4).fill(0).map((_, i) => twinSlice(`fs-twin-${i}`)),
      slice('fs-bybit', 'BYBIT', 'HYPERLIQUID', '0.021'),
    ]);
    expect(units(d)).toEqual([
      'floating BINANCE/HYPERLIQUID 0.0840 0/0',
      'floating BYBIT/HYPERLIQUID 0.0210 0/0',
    ]);
    expect(d.unpairedPerps).toEqual([]);
    const binance = d.perpOnly.find((p) => p.longVenue === 'BINANCE')!;
    expect(binance.long.symbol).toBe('BINANCE_FUTURE_BTC_USDC');
    expect(binance.slices).toHaveLength(4);
  });

  it('marks ownership unknown when the ledger is unreadable', () => {
    const d = deriveAsset(group, {}, 0, NOW, undefined, null, null);
    expect(d.ownershipUnknown).toBe(true);
    expect(d.perpOnly.some((p) => p.slices)).toBe(false);
  });
});
