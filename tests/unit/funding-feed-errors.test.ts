import { expect, it } from 'vitest';
import { classifyGateError } from '../../src/core/errors';
import { FundingFeedError, fundingFeedFailure } from '../../src/core/funding/feed-errors';

it('reports timeouts without exposing credentials, arbitrary query fields or upstream messages', () => {
  const error = new FundingFeedError('https://user:SECRET@fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT&apiKey=SECRET#SECRET',
    { code: 'ECONNABORTED', message: 'password SECRET', config: { headers: { Authorization: 'SECRET' } } }, 10_000);
  const failure = fundingFeedFailure(error, 123);
  expect(failure).toEqual({ at: 123, category: 'network', code: 'ECONNABORTED',
    endpoint: 'https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT', reason: 'request timed out after 10000 ms' });
  expect(JSON.stringify(error)).not.toContain('SECRET');
  expect(JSON.stringify(failure)).not.toContain('SECRET');
});

it('preserves the safe HTTP status for legacy rate-limit classifiers', () => {
  const error = new FundingFeedError('https://fapi.binance.com/fapi/v1/fundingInfo', { response: { status: 429 } });
  expect(classifyGateError(error)).toMatchObject({ category: 'rate-limited', httpStatus: 429 });
});

it('keeps only controlled error codes and explains DNS failures', () => {
  expect(fundingFeedFailure({ code: 'ENOTFOUND', message: 'SECRET' }, 123)).toMatchObject({ reason: 'DNS lookup failed', code: 'ENOTFOUND' });
  expect(fundingFeedFailure({ code: 'SECRET', message: 'SECRET' }, 123)).toEqual({ at: 123, category: 'network', reason: 'funding request failed' });
});
