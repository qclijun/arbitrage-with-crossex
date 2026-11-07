import type { CrossexAccount, CrossexAccountAsset, CrossexInterestRate } from 'gate-api';
import { describe, expect, it } from 'vitest';
import { borrowEvidence } from '../../src/server/funding/gates';

const asset = (exchangeType = 'CROSSEX', liability = '1000', coin = 'USDT'): CrossexAccountAsset => ({
  coin, exchangeType, liability, borrowingInitialMargin: '0', borrowingMaintenanceMargin: '0',
});
const account: CrossexAccount = {
  userId: 'test', availableMargin: '10000', marginBalance: '10000', initialMargin: '0', maintenanceMargin: '0',
  initialMarginRate: '0', maintenanceMarginRate: '0', positionMode: 'SINGLE', createTime: '0', updateTime: '0',
  assets: [asset()],
};
const rate = (wallet: string, hourly: string): CrossexInterestRate => ({
  coin: 'USDT', exchangeType: wallet, hourInterestRate: hourly, time: '0',
});
const borrow = (rates: CrossexInterestRate[] | null, a: Pick<CrossexAccount, 'assets'> = account) =>
  borrowEvidence({ ...account, ...a }, rates, ['USDT', 'USDC'], 100);

describe('funding borrow wallet rates', () => {
  it('ignores other wallets, including malformed rates', () => {
    expect(borrow([rate('BINANCE', 'bad'), rate('CROSSEX', '0.00001'), rate('OKX', '0.00002')]))
      .toMatchObject({ status: 'known', currency: 'USDT', principal: '1000', dailyRate: '0.00024', at: 100 });
  });

  it('weights separate same-coin wallet liabilities by principal', () => {
    const a = { assets: [
      asset(), asset('GATE', '3000'),
    ] };
    expect(borrow([rate('CROSSEX', '0.00001'), rate('GATE', '0.00002')], a))
      .toMatchObject({ status: 'known', principal: '4000', dailyRate: '0.00042' });
    expect(borrow([rate('CROSSEX', '0.00001')], a)).toEqual({ status: 'unknown', reason: 'interest-rate-unknown' });
  });

  it('accepts a proven zero rate and equivalent decimal duplicates', () => {
    expect(borrow([rate('CROSSEX', '0')])).toMatchObject({ status: 'known', dailyRate: '0' });
    expect(borrow([rate('CROSSEX', '0.00001'), rate('CROSSEX', '0.0000100')]))
      .toMatchObject({ status: 'known', dailyRate: '0.00024' });
  });

  it.each([
    null, [], [rate('BINANCE', '0.00001')], [rate('', '0.00001')],
    [rate('CROSSEX', '-0.00001')], [rate('CROSSEX', 'bad')], [rate('CROSSEX', '')],
    [rate('CROSSEX', '0.00001'), rate('CROSSEX', '0.00002')],
    [rate('CROSSEX', '0.00001'), rate('CROSSEX', 'bad')],
    [{ ...rate('CROSSEX', '0.00001'), coin: 'USDC' }],
  ])('keeps an absent, invalid or conflicting wallet rate UNKNOWN: %j', (rates) => {
    expect(borrow(rates)).toEqual({ status: 'unknown', reason: 'interest-rate-unknown' });
  });

  it('requires the liability wallet even when a coin rate is unique', () => {
    expect(borrow([rate('CROSSEX', '0.00001')], { assets: [asset('')] }))
      .toEqual({ status: 'unknown', reason: 'interest-rate-unknown' });
  });

  it.each(['bad', '-1000'])('does not model an invalid liability %s', (liability) => {
    expect(borrow([rate('CROSSEX', '0.00001')], { assets: [asset('CROSSEX', liability)] }))
      .toEqual({ status: 'unknown', reason: 'liabilities-unmodeled' });
  });

  it('keeps mixed quote-currency debt UNKNOWN', () => {
    expect(borrow([rate('CROSSEX', '0.00001')], { assets: [
      ...account.assets!, asset('HYPERLIQUID', '1000', 'USDC'),
    ] })).toEqual({ status: 'unknown', reason: 'liabilities-unmodeled' });
  });

  it('needs no rate when there is no relevant debt', () => {
    expect(borrow(null, { assets: [asset('CROSSEX', '0')] }))
      .toMatchObject({ status: 'not-applicable' });
    expect(borrowEvidence(null, [], ['USDT'], 100)).toEqual({ status: 'unknown', reason: 'account-unread' });
  });
});
