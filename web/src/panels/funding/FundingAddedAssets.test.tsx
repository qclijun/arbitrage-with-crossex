import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { expect, it } from 'vitest';
import { boardRow, boardWindow, fundingBoard } from '../../test/fundingBoard';
import { serveDefaults } from '../../test/fundingOrderForm';
import { env, server } from '../../test/server';
import { FundingOpportunitiesPanel } from '../FundingOpportunitiesPanel';

it.each(['SOL', 'XRP', 'DOGE', 'HYPE'])('lets users inspect %s windows and current rates while explaining the opening restriction', async (asset) => {
  serveDefaults();
  const requests: URL[] = [];
  const rows = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'HYPE'].map((coin, i) => boardRow(
    coin, `BINANCE ${coin}USDT`, `BYBIT ${coin}USDT`, i + 1, '0.04', {
      executionBlockers: ['coin-unsupported'],
      current: { short: { rate: '0.0001', intervalHours: 8, at: 0 },
        long: { rate: '0.00001', intervalHours: 1, at: 0 }, netAnnualized: '0.0219', reversed: false },
    },
  ));
  server.use(http.get('/api/funding/intents', () => HttpResponse.json(env([]))));
  server.use(http.get('/api/funding/opportunities', ({ request }) => {
    const url = new URL(request.url);
    requests.push(url);
    const filtered = rows.filter((row) => !url.searchParams.get('underlying') || row.underlying === url.searchParams.get('underlying'));
    return HttpResponse.json(env(fundingBoard({ rows: filtered, matched: filtered.length,
      options: { underlyings: ['BTC', 'DOGE', 'ETH', 'HYPE', 'SOL', 'XRP'], venues: ['BINANCE', 'BYBIT'] } })));
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><FundingOpportunitiesPanel /></QueryClientProvider>);
  const coin = await screen.findByLabelText('Coin');
  await screen.findByRole('option', { name: asset });
  fireEvent.change(coin, { target: { value: asset } });
  await waitFor(() => expect(requests.at(-1)?.searchParams.get('underlying')).toBe(asset));
  const table = screen.getByRole('table', { name: 'Directed funding pairs' });
  await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(2));
  fireEvent.click(within(table).getByRole('button', { name: new RegExp(`${asset}USDT`) }));
  const detail = screen.getByRole('complementary', { name: 'Candidate detail' });
  expect(detail).toHaveTextContent(`${asset} is not a supported coin`);
  expect(detail).toHaveTextContent('Short 0.01% / 8h');
  expect(detail).toHaveTextContent('Long 0.001% / 1h');
  for (const days of [7, 30, 90, 180, 365]) {
    fireEvent.click(screen.getByRole('radio', { name: `${days}d` }));
    await waitFor(() => expect(requests.at(-1)?.searchParams.get('days')).toBe(String(days)));
  }
  // A later read with no historical coverage must not keep displaying the known APR.
  const row = rows.find((r) => r.underlying === asset)!;
  row.windows = row.windows.map((w) => boardWindow(w.days, null, { reasons: ['history-leg-missing'] }));
  row.rank = null;
  await client.invalidateQueries({ queryKey: ['funding', 'opportunities'] });
  await waitFor(() => expect(detail).toHaveTextContent('UNKNOWN'));
  expect(detail).toHaveTextContent('no history for this leg');
  client.clear();
});
