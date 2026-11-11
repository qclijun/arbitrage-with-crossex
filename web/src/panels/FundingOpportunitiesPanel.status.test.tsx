import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { fundingBoard } from '../test/fundingBoard';
import { serveDefaults } from '../test/fundingOrderForm';
import { env, server } from '../test/server';
import { FundingOpportunitiesPanel } from './FundingOpportunitiesPanel';

beforeEach(() => serveDefaults());

it('keeps opening state visible and folds secondary data notices', async () => {
  server.use(
    http.get('/api/funding/opportunities', () => HttpResponse.json(env(fundingBoard()))),
    http.get('/api/funding-spreads', () => HttpResponse.json(env({ rows: [], feeds: [], assumedFeeTier: null }))),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><FundingOpportunitiesPanel /></QueryClientProvider>);
  await screen.findByRole('table', { name: 'Directed funding pairs' });
  expect(screen.getByText('Opening off')).toBeVisible();
  const status = screen.getByText('Data status');
  const feedFailure = screen.getByText('OKX · Network');
  expect(status).toBeVisible();
  expect(feedFailure).not.toBeVisible();
  fireEvent.click(status);
  expect(feedFailure).toBeVisible();
});

it('names a failing venue read behind a window that cannot rank', async () => {
  const board = fundingBoard();
  for (const w of board.rows[2]!.windows) {
    w.legs!.short.lastAttempt = { at: 0, outcome: 'error', reason: 'source-error', detail: 'Error: invalid-history-time' };
  }
  server.use(
    http.get('/api/funding/opportunities', () => HttpResponse.json(env(board))),
    http.get('/api/funding-spreads', () => HttpResponse.json(env({ rows: [], feeds: [], assumedFeeTier: null }))),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><FundingOpportunitiesPanel /></QueryClientProvider>);
  const table = await screen.findByRole('table', { name: 'Directed funding pairs' });
  fireEvent.click(within(table).getByRole('button', { name: /ETHUSDT/ }));
  const detail = screen.getByRole('complementary', { name: 'Candidate detail' });
  expect(detail).toHaveTextContent('short: last history read failed (Error: invalid-history-time)');
  expect(detail).not.toHaveTextContent('long: last history read failed');
});

it("summarises unresolved conflicts and retried gaps with the server's own counts", async () => {
  const board = fundingBoard({ recordDiagnostics: { legs: 7, gaps: 3, retriedGaps: 2, conflictingSettlements: 1 } });
  server.use(
    http.get('/api/funding/opportunities', () => HttpResponse.json(env(board))),
    http.get('/api/funding-spreads', () => HttpResponse.json(env({ rows: [], feeds: [], assumedFeeTier: null }))),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><FundingOpportunitiesPanel /></QueryClientProvider>);
  await screen.findByRole('table', { name: 'Directed funding pairs' });
  fireEvent.click(screen.getByText('Data status'));
  const chip = screen.getByText(/History records/);
  expect(chip).toHaveTextContent('History records · 1 conflicting settlement · 2 gaps after a refill');
  expect(chip).toHaveAttribute('title', expect.stringContaining('Unresolved conflicts\t1'));
  expect(chip).toHaveAttribute('title', expect.stringContaining('Gaps still open after a refill\t2'));
});

it('names the settlement and the values a window has not resolved', async () => {
  const board = fundingBoard();
  const at = Date.UTC(2026, 9, 30, 8);
  for (const w of board.rows[2]!.windows) {
    w.reasons = ['short:settlement-conflict'];
    w.legs!.short.conflicts = [{ settledAt: at, kind: 'regular',
      values: [{ rate: '0.0001', intervalHours: 8 }, { rate: '0.0002', intervalHours: 8 }] }];
  }
  server.use(
    http.get('/api/funding/opportunities', () => HttpResponse.json(env(board))),
    http.get('/api/funding-spreads', () => HttpResponse.json(env({ rows: [], feeds: [], assumedFeeTier: null }))),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><FundingOpportunitiesPanel /></QueryClientProvider>);
  const table = await screen.findByRole('table', { name: 'Directed funding pairs' });
  fireEvent.click(within(table).getByRole('button', { name: /ETHUSDT/ }));
  const detail = screen.getByRole('complementary', { name: 'Candidate detail' });
  expect(detail).toHaveTextContent(/short: settlement .+ has conflicting values 0\.0001\/8h vs 0\.0002\/8h/);
  // Each window's leg cell carries the record diagnostics the server sent.
  expect(within(detail).getAllByTitle(/Records through/).length).toBeGreaterThan(0);
  expect(within(detail).getAllByTitle(/Last review/)[0]).toBeInTheDocument();
});
