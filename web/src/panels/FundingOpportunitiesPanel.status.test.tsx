import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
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
