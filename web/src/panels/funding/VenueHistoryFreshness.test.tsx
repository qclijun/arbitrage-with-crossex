import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { expect, it } from 'vitest';
import type { SettlementBoard } from '../../api/fundingSettlements';
import { env, server } from '../../test/server';
import { VenueSettlementHistory } from './VenueSettlementHistory';

it.each([
  ['budget-exhausted', '预算耗尽'], ['timeout', '读取超时'], ['rate-limited', '交易所限流'],
])('shows %s for the affected window with original evidence times, then clears it after recovery', async (reason, label) => {
  const oldCutoff = Date.UTC(2026, 9, 1, 10);
  const cutoff = oldCutoff + 3_600_000;
  const data: SettlementBoard = { evaluatedAt: cutoff + 60_000, snapshotId: 'fixture', offset: 0, limit: 20, matched: 1,
    options: { underlyings: ['BTC'], venues: ['HYPERLIQUID'] }, rows: [{
      venue: 'HYPERLIQUID', contractId: 'BTC', symbol: 'HYPERLIQUID_FUTURE_BTC_USDC', assetCode: 'BTC',
      lastAttempt: { at: cutoff + 60_000, outcome: 'error', reason },
      diagnostics: { coveredThrough: cutoff - 3_600_000, gaps: 0, retriedGaps: 0, conflicts: 0, reviewedAt: cutoff },
      windows: [1, 7, 30, 90, 180, 365].map((days) => ({ days: days as 1 | 7 | 30 | 90 | 180 | 365,
        cutoff: days === 365 ? oldCutoff : cutoff, coverage: 'complete', fresh: days !== 365, restored: false,
        total: '0.01', annualized: '0.1', observed: null, verifiedAt: (days === 365 ? oldCutoff : cutoff) + 60_000,
        lastAttempt: { at: cutoff + 60_000, outcome: 'error', reason }, reasons: days === 365 ? [reason, 'history-cutoff-behind'] : [],
      })),
    }] };
  server.use(http.get('/api/funding/settlements', () => HttpResponse.json(env(data))));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><VenueSettlementHistory initialOpen /></QueryClientProvider>);
  const table = await screen.findByRole('table', { name: 'Venue historical settlements' });
  const cells = within(table).getAllByRole('row')[1]!.querySelectorAll('td');
  expect(cells[1]).toHaveTextContent('Fresh');
  expect(cells[6]).toHaveTextContent('Stale');
  for (const text of [label, 'Cutoff', 'Verified', 'Last try']) expect(cells[6]).toHaveAttribute('title', expect.stringContaining(text));
  const window = data.rows[0]!.windows[5]!;
  Object.assign(window, { cutoff, verifiedAt: cutoff + 120_000, fresh: true, reasons: [], lastAttempt: { at: cutoff + 120_000, outcome: 'success' } });
  data.rows[0]!.lastAttempt = window.lastAttempt!;
  await client.invalidateQueries({ queryKey: ['funding', 'settlements'] });
  await waitFor(() => expect(cells[6]).toHaveTextContent('Fresh'));
  expect(cells[6].getAttribute('title')).not.toContain(label);
  expect(cells[6]).not.toHaveTextContent('Stale');
});
