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
