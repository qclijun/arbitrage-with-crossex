import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { expect, it } from 'vitest';
import type { SettlementBoard } from '../../api/fundingSettlements';
import { env, server } from '../../test/server';
import { VenueSettlementHistory } from './VenueSettlementHistory';

const cutoff = Date.UTC(2026, 9, 31);
const board = (): SettlementBoard => ({ evaluatedAt: cutoff + 60_000, snapshotId: 'observed', offset: 0, limit: 20, matched: 3,
  options: { underlyings: ['BTC'], venues: ['ASTER', 'HYPERLIQUID', 'OKX'] },
  rows: ['ASTER', 'HYPERLIQUID', 'OKX'].map((venue) => ({ venue, contractId: venue === 'HYPERLIQUID' ? 'BTC' : venue === 'OKX' ? 'BTC-USDT-SWAP' : 'BTCUSDT',
    symbol: `${venue}_FUTURE_BTC_${venue === 'HYPERLIQUID' ? 'USDC' : 'USDT'}`, assetCode: 'BTC', lastAttempt: { at: cutoff + 60_000, outcome: 'success' },
    diagnostics: { coveredThrough: cutoff - 3_600_000, gaps: venue === 'ASTER' ? 2 : 0, retriedGaps: venue === 'ASTER' ? 1 : 0,
      conflicts: venue === 'OKX' ? 1 : 0, reviewedAt: venue === 'ASTER' ? null : cutoff + 30_000 },
    windows: [1, 7, 30, 90, 180, 365].map((days) => ({ days: days as 1 | 7 | 30 | 90 | 180 | 365, cutoff, coverage: 'unknown', fresh: true, restored: false,
      total: null, annualized: null, observed: { total: venue === 'HYPERLIQUID' ? '0' : '-0.01', annualized: venue === 'HYPERLIQUID' ? '0' : '-0.12',
        events: 21, firstAt: cutoff - 24 * 3_600_000, lastAt: cutoff }, reasons: ['schedule-unverified'], verifiedAt: cutoff + 60_000 })),
  })),
});
function show(data = board()) {
  server.use(http.get('/api/funding/settlements', () => HttpResponse.json(env(data))));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <VenueSettlementHistory initialOpen />
  </QueryClientProvider>);
}

it('shows unverified native history values, including zero/negative and OKX long windows, without an order action', async () => {
  show();
  const table = await screen.findByRole('table', { name: 'Venue historical settlements' });
  const rows = within(table).getAllByRole('row');
  expect(rows).toHaveLength(4);
  expect(rows[1]).toHaveTextContent('ASTER');
  expect(screen.getByRole('columnheader', { name: '24h observed APR' })).toBeInTheDocument();
  expect(within(rows[1]).getAllByText('-12.00%')).toHaveLength(6);
  expect(within(rows[2]).getAllByText('0.00%')).toHaveLength(6);
  expect(rows[3]).toHaveTextContent('BTC-USDT-SWAP');
  expect(within(rows[3]).getAllByText('-12.00%')).toHaveLength(6);
  expect(screen.getByTitle(/completeness is not proven/)).toBeInTheDocument();
  expect(rows[1]).toHaveTextContent('Fresh · Unverified');
  expect(rows[1].querySelectorAll('td')[1]).toHaveAttribute('title', expect.stringContaining('Settlements\t21'));
  // Record-level diagnostics are per leg, and the counts come from the payload.
  expect(rows[1]).toHaveTextContent(/Records through .* · 2 gaps \(1 after a refill\) · 0 conflicts · Reviewed not yet/);
  expect(rows[3]).toHaveTextContent(/Records through .* · 0 gaps · 1 conflict · Reviewed /);
  expect(rows[1].querySelectorAll('td')[0]).toHaveAttribute('title', expect.stringContaining('Gaps\t2 gaps (1 after a refill)'));
  expect(rows[3].querySelectorAll('td')[0]).toHaveAttribute('title', expect.stringContaining('Conflicts\t1 conflict'));
  expect(screen.queryByRole('button', { name: /open|preview/i })).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('Cumulative totals'));
  expect(within(rows[1]).getAllByText('-1.00%')).toHaveLength(6);
  expect(screen.getByRole('columnheader', { name: '24h total' })).toBeInTheDocument();
  expect(screen.getByRole('columnheader', { name: '365d total' })).toBeInTheDocument();
});

it('keeps missing data empty and marks old observations stale', async () => {
  const data = board();
  data.rows[0].windows[0].observed = null;
  data.rows[0].windows[1].fresh = false;
  show(data);
  const table = await screen.findByRole('table', { name: 'Venue historical settlements' });
  const row = within(table).getAllByRole('row')[1];
  expect(row).toHaveTextContent('Not collected');
  expect(row).toHaveTextContent('Stale · Unverified');
  expect(within(row).getAllByText('-12.00%')).toHaveLength(5);
});

it('removes the completeness marker only from verified windows', async () => {
  const data = board();
  for (const window of data.rows[1].windows) {
    window.coverage = 'complete'; window.total = '0'; window.annualized = '0'; window.reasons = [];
  }
  show(data);
  const table = await screen.findByRole('table', { name: 'Venue historical settlements' });
  const rows = within(table).getAllByRole('row');
  expect(rows[1]).toHaveTextContent('Unverified');
  expect(rows[2]).not.toHaveTextContent('Unverified');
  expect(within(rows[2]).getAllByText('0.00%')).toHaveLength(6);
  expect(rows[3]).toHaveTextContent('Unverified');
  expect(screen.queryByRole('button', { name: /open|preview/i })).not.toBeInTheDocument();
});

it('shows the last failed read with its detail beside the record coverage', async () => {
  const data = board();
  data.rows[0]!.lastAttempt = { at: cutoff + 60_000, outcome: 'error', reason: 'source-error', detail: 'Error: invalid-history-time' };
  data.rows[0]!.diagnostics.reviewedAt = null;
  show(data);
  const table = await screen.findByRole('table', { name: 'Venue historical settlements' });
  const row = within(table).getAllByRole('row')[1];
  expect(row).toHaveTextContent('The history source could not be read · Error: invalid-history-time');
  expect(row).toHaveTextContent('Reviewed not yet');
  expect(row.querySelectorAll('td')[0]).toHaveAttribute('title',
    expect.stringContaining('Read failed\tThe history source could not be read (Error: invalid-history-time)'));
});

it('filters and pages native history independently of the directed-pair ranking', async () => {
  const data = board();
  data.matched = 45;
  const urls: URL[] = [];
  server.use(http.get('/api/funding/settlements', ({ request }) => {
    const url = new URL(request.url); urls.push(url);
    return HttpResponse.json(env({ ...data, offset: Number(url.searchParams.get('offset')) }));
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><VenueSettlementHistory initialOpen /></QueryClientProvider>);
  await screen.findByRole('table', { name: 'Venue historical settlements' });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Next history page' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Next history page' }));
  await waitFor(() => expect(urls.at(-1)?.searchParams.get('offset')).toBe('20'));
  fireEvent.change(screen.getByLabelText('History venue'), { target: { value: 'HYPERLIQUID' } });
  await waitFor(() => expect(urls.at(-1)?.searchParams.get('venue')).toBe('HYPERLIQUID'));
  expect(urls.at(-1)?.searchParams.get('offset')).toBe('0');
  fireEvent.change(screen.getByLabelText('Native asset code'), { target: { value: 'BTC' } });
  await waitFor(() => expect(urls.at(-1)?.searchParams.get('underlying')).toBe('BTC'));
});

it('stays folded until asked, reads nothing while folded, and remembers the choice', async () => {
  localStorage.removeItem('funding.venueHistoryOpen');
  let reads = 0;
  server.use(http.get('/api/funding/settlements', () => { reads += 1; return HttpResponse.json(env(board())); }));
  const { unmount } = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <VenueSettlementHistory />
  </QueryClientProvider>);
  const toggle = screen.getByRole('button', { name: 'Venue settlement history' });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('table', { name: 'Venue historical settlements' })).not.toBeInTheDocument();
  expect(reads).toBe(0);
  fireEvent.click(toggle);
  await screen.findByRole('table', { name: 'Venue historical settlements' });
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  unmount();
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <VenueSettlementHistory />
  </QueryClientProvider>);
  expect(screen.getByRole('button', { name: 'Venue settlement history' })).toHaveAttribute('aria-expanded', 'true');
  localStorage.removeItem('funding.venueHistoryOpen');
});
