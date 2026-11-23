import { describe, expect, it } from 'vitest';
import { isFundingCoin, isFundingOpenCoin, isSupportedCoin } from '../../src/core/coins';

describe('isFundingCoin', () => {
  it('matches a funding asset in any case', () => {
    expect(isFundingCoin('SOL')).toBe(true);
    expect(isFundingCoin('sol')).toBe(true);
    expect(isFundingCoin('Xrp')).toBe(true);
    expect(isFundingCoin('DOGE')).toBe(true);
    expect(isFundingCoin('hype')).toBe(true);
  });

  it('refuses a base the funding page does not collect', () => {
    expect(isFundingCoin('LINK')).toBe(false);
    expect(isFundingCoin('')).toBe(false);
  });
});

describe('isFundingOpenCoin', () => {
  it('takes the app coins and the funding assets alike', () => {
    expect(isFundingOpenCoin('BTC')).toBe(true);
    expect(isFundingOpenCoin('hype')).toBe(true);
    expect(isFundingOpenCoin('doge')).toBe(true);
    expect(isFundingOpenCoin('USDT')).toBe(false);
  });

  it('stays wider than the coins an opening deal accepts', () => {
    // A funding open may hold DOGE; POST /deals still opens on SUPPORTED_COINS alone.
    expect(isFundingOpenCoin('DOGE')).toBe(true);
    expect(isSupportedCoin('DOGE')).toBe(false);
  });
});
