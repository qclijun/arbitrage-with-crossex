import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import type { MarketFeedStatus } from '../../../../src/core/funding/market';
import { FundingFeedNotices } from './FundingFeedNotices';
import { TooltipLayer } from '../../components/TooltipLayer';

const failed: MarketFeedStatus = { venue: 'BINANCE', ok: false, at: 1_000_000, count: 2, error: 'rate-limited', lastFailure: {
  at: 1_060_000, category: 'rate-limited', reason: 'HTTP 429 (rate limited)',
  endpoint: 'https://fapi.binance.com/fapi/v1/fundingInfo', httpStatus: 429,
} };

it('shows only a keyword until hovering reveals the full failure details', () => {
  render(<><FundingFeedNotices feeds={[failed]} /><TooltipLayer /></>);
  const label = screen.getByText('BINANCE · Rate limit');
  expect(label).toBeVisible();
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  expect(document.body.textContent).not.toContain('HTTP 429');
  expect(document.body.textContent).not.toContain('fundingInfo');
  fireEvent.mouseOver(label);
  const tooltip = screen.getByRole('tooltip');
  expect(tooltip).toHaveTextContent('HTTP 429');
  expect(tooltip).toHaveTextContent('https://fapi.binance.com/fapi/v1/fundingInfo');
  expect(tooltip).toHaveTextContent(/Failed: .*Last successful read:/);
});

it('keeps recovered failures collapsed until asked for, then reveals details on keyboard focus', () => {
  render(<><FundingFeedNotices feeds={[{ ...failed, ok: true, error: null, at: 1_120_000 }]} /><TooltipLayer /></>);
  const summary = screen.getByText('Recovered feeds (1)');
  const label = screen.getByText('BINANCE · Rate limit (recovered)');
  expect(label).not.toBeVisible();
  fireEvent.click(summary);
  expect(label).toBeVisible();
  expect(document.body.textContent).not.toContain('HTTP 429');
  fireEvent.focus(label.parentElement!);
  expect(screen.getByRole('tooltip')).toHaveTextContent('HTTP 429');
});

it('uses a timeout keyword instead of a generic network failure', () => {
  render(<FundingFeedNotices feeds={[{ ...failed, error: 'network', lastFailure: {
    at: 1_060_000, category: 'network', reason: 'request timed out after 10000 ms', code: 'ECONNABORTED',
  } }]} />);
  expect(screen.getByText('BINANCE · Timeout')).toBeVisible();
  expect(document.body.textContent).not.toContain('10000');
});
