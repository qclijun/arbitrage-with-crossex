import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PnlPanel } from './PnlPanel';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';

/** 2026-12-16 12:00 Taipei — so "yesterday" is 2026-12-15. */
const NOW = new Date('2026-12-16T12:00:00+08:00');

interface DayFixture {
  date: string;
  funding: number;
  boros: number;
  fee: number;
  interest: number;
}

const VALUES: Record<string, DayFixture> = {
  '2026-12-14': { date: '2026-12-14', funding: -10, boros: 5, fee: -4, interest: -1 },
  '2026-12-15': { date: '2026-12-15', funding: 30, boros: 20, fee: -6, interest: -2 },
  '2026-12-16': { date: '2026-12-16', funding: 7, boros: 1, fee: -2, interest: 0 },
};

const SPLITS: Record<string, {
  fundingByVenue: Array<{ venue: string; usd: number }>;
  feeByVenue: Array<{ venue: string; usd: number }>;
  pools: Array<{ pool: string; usdAtTime: number; unknownPrice: boolean; events: number }>;
  excludedTransfers: number;
  fixedNet: number;
  floatingNet: number;
  econAdj: number;
}> = {
  '2026-12-14': {
    fundingByVenue: [{ venue: 'Gate', usd: -12 }, { venue: 'Deribit', usd: 2 }],
    feeByVenue: [{ venue: 'Gate', usd: -4 }],
    pools: [{ pool: 'BTC cross', usdAtTime: 5, unknownPrice: false, events: 3 }],
    excludedTransfers: 1, fixedNet: -7, floatingNet: 3, econAdj: 0,
  },
  '2026-12-15': {
    fundingByVenue: [{ venue: 'Gate', usd: 30 }],
    feeByVenue: [{ venue: 'Gate', usd: -4 }, { venue: 'Deribit', usd: -2 }],
    pools: [{ pool: 'ETH cross', usdAtTime: 20, unknownPrice: false, events: 2 }],
    excludedTransfers: 2, fixedNet: 34, floatingNet: 10, econAdj: -3,
  },
  '2026-12-16': {
    fundingByVenue: [{ venue: 'Gate', usd: 7 }],
    feeByVenue: [{ venue: 'Gate', usd: -2 }],
    pools: [{ pool: 'ETH cross', usdAtTime: 1, unknownPrice: false, events: 1 }],
    excludedTransfers: 0, fixedNet: 5, floatingNet: 1, econAdj: 1,
  },
};

const ECON_ITEMS: Record<string, { tradeBasisUsd: number; fxSpreadUsd: number; internalBridgeFeesUsd: number }> = {
  '2026-12-15': { tradeBasisUsd: -2, fxSpreadUsd: 1, internalBridgeFeesUsd: -2 },
  '2026-12-16': { tradeBasisUsd: 1, fxSpreadUsd: 0, internalBridgeFeesUsd: 0 },
};

function daysBetween(from: string, to: string) {
  const out: DayFixture[] = [];
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cursor <= end) {
    const date = cursor.toISOString().slice(0, 10);
    out.push(VALUES[date] ?? { date, funding: 0, boros: 0, fee: 0, interest: 0 });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

let requests: URL[] = [];
let gaps: string[] = [];
let hang = false;

function mockAttribution() {
  requests = [];
  gaps = [];
  hang = false;
  server.use(
    http.get('/api/attribution/daily', async ({ request }) => {
      const url = new URL(request.url);
      requests.push(url);
      if (hang) return new Promise<never>(() => {});
      const from = url.searchParams.get('from') ?? '2026-12-14';
      const to = url.searchParams.get('to') ?? '2026-12-15';
      const days = daysBetween(from, to).map((d) => {
        const core = d.funding + d.boros + d.fee + d.interest;
        const s = SPLITS[d.date];
        const econ = ECON_ITEMS[d.date] ?? { tradeBasisUsd: 0, fxSpreadUsd: 0, internalBridgeFeesUsd: 0 };
        return {
          date: d.date,
          partial: d.date === '2026-12-16',
          funding: { usd: d.funding, byVenue: s?.fundingByVenue ?? [] },
          boros: { usdAtTime: d.boros, pools: s?.pools ?? [] },
          tradingFee: { usd: d.fee, byVenue: s?.feeByVenue ?? [] },
          interest: { usd: d.interest, byVenue: [] },
          netUsd: core,
          excludedTransfers: s?.excludedTransfers ?? 0,
          strategyUnplaced: null,
          strategyTotals: {
            fixed: { fundingUsd: 0, borosUsd: d.boros, feeUsd: 0, netUsd: s?.fixedNet ?? 0 },
            floating: { fundingUsd: 0, feeUsd: 0, netUsd: s?.floatingNet ?? 0 },
          },
          economic: { ...econ, netUsd: core + econ.tradeBasisUsd + econ.fxSpreadUsd + econ.internalBridgeFeesUsd },
        };
      });
      const sum = (f: (d: DayFixture) => number) => daysBetween(from, to).reduce((a, d) => a + f(d), 0);
      const coreNet = sum((d) => d.funding + d.boros + d.fee + d.interest);
      const econAdj = daysBetween(from, to).reduce((a, d) => a + (SPLITS[d.date]?.econAdj ?? 0), 0);
      return HttpResponse.json(
        env({
          timezone: 'Asia/Taipei',
          from,
          to,
          observedAt: NOW.getTime() / 1000,
          complete: gaps.length === 0,
          partial: gaps.length > 0,
          gaps,
          totals: {
            core: {
              fundingUsd: sum((d) => d.funding),
              borosUsd: sum((d) => d.boros),
              tradingFeeUsd: sum((d) => d.fee),
              interestUsd: sum((d) => d.interest),
              netUsd: coreNet,
            },
            economic: { tradeBasisUsd: 0, fxSpreadUsd: 0, internalBridgeFeesUsd: 0, netUsd: coreNet + econAdj },
          },
          days,
        }),
      );
    }),
  );
}

beforeEach(() => {
  vi.setSystemTime(NOW);
  mockAttribution();
});

afterEach(() => {
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

describe('PnL panel', () => {
  it('renders stacked segments, net markers, table values and totals from the URL range', async () => {
    window.history.replaceState(null, '', '/?from=2026-12-14&to=2026-12-15');
    renderWithClient(<PnlPanel />);

    expect(await screen.findByText('2026-12-15')).toBeInTheDocument();
    expect(requests[0].searchParams.get('from')).toBe('2026-12-14');
    expect(requests[0].searchParams.get('to')).toBe('2026-12-15');

    // Chart: positive components stack up, negatives down; one diamond per day.
    const segments = document.querySelectorAll('[data-testid="pnl-segment"]');
    expect(segments.length).toBeGreaterThan(0);
    expect(document.querySelectorAll('[data-testid="pnl-net-marker"]')).toHaveLength(2);
    expect(screen.getAllByText(/30\.00/).length).toBeGreaterThan(0);
    const fundingTitle = [...document.querySelectorAll('[data-component="funding"]')]
      .map((n) => n.querySelector('title')?.textContent)
      .find((s) => s?.includes('2026-12-15'));
    expect(fundingTitle).toContain('30.00');

    // Table twin + totals row (funding 20, boros 25, gross 45, fees -10, interest -3, net 32).
    const totals = screen.getByTestId('pnl-totals-row');
    expect(totals.textContent).toContain('20.00');
    expect(totals.textContent).toContain('25.00');
    expect(totals.textContent).toContain('45.00');
    expect(totals.textContent).toContain('-10.00');
    expect(totals.textContent).toContain('-3.00');
    expect(totals.textContent).toContain('32.00');

    // Two-layer header totals.
    expect(screen.getByTestId('pnl-core-total').textContent).toContain('32.00');
    expect(screen.getByTestId('pnl-economic-total').textContent).toContain('29.00');
  });

  it('preset switch rewrites the URL range and reloads ending yesterday (Taipei)', async () => {
    window.history.replaceState(null, '', '/?from=2026-12-14&to=2026-12-15');
    renderWithClient(<PnlPanel />);
    await screen.findByText('2026-12-15');

    fireEvent.click(screen.getByRole('button', { name: /Last 7 days/ }));
    await waitFor(() => expect(new URL(window.location.href).searchParams.get('from')).toBe('2026-12-09'));
    expect(new URL(window.location.href).searchParams.get('to')).toBe('2026-12-15');
    await waitFor(() => expect(requests.some((u) => u.searchParams.get('from') === '2026-12-09')).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: /Last 30 days/ }));
    await waitFor(() => expect(new URL(window.location.href).searchParams.get('from')).toBe('2026-11-16'));
    expect(new URL(window.location.href).searchParams.get('to')).toBe('2026-12-15');
  });

  it('rejects inverted and over-long custom ranges in place without loading', async () => {
    window.history.replaceState(null, '', '/?from=2026-12-14&to=2026-12-15');
    renderWithClient(<PnlPanel />);
    await screen.findByText('2026-12-15');
    const loaded = requests.length;

    const from = screen.getByLabelText(/Start date/);
    const to = screen.getByLabelText(/End date/);
    fireEvent.change(from, { target: { value: '2026-12-15' } });
    fireEvent.change(to, { target: { value: '2026-12-14' } });
    fireEvent.click(screen.getByRole('button', { name: /Apply/ }));
    expect(await screen.findByText(/on or before/)).toBeInTheDocument();
    expect(requests).toHaveLength(loaded);

    fireEvent.change(from, { target: { value: '2026-11-01' } });
    fireEvent.change(to, { target: { value: '2026-12-15' } });
    fireEvent.click(screen.getByRole('button', { name: /Apply/ }));
    expect(await screen.findByText(/31 days/)).toBeInTheDocument();
    expect(requests).toHaveLength(loaded);
  });

  it('falls back to the 7-day preset with a notice and URL rewrite on invalid URL params', async () => {
    window.history.replaceState(null, '', '/?from=garbage&to=2026-12-15');
    renderWithClient(<PnlPanel />);

    expect(await screen.findByText(/date range was invalid/)).toBeInTheDocument();
    await waitFor(() => expect(new URL(window.location.href).searchParams.get('from')).toBe('2026-12-09'));
    expect(new URL(window.location.href).searchParams.get('to')).toBe('2026-12-15');
    expect(await screen.findByText('2026-12-15')).toBeInTheDocument();
  });

  it('shows coverage gaps verbatim and never renders a quiet day under a gap as zero', async () => {
    gaps = ['CrossEx book fetch hit the page cap — totals may be incomplete'];
    window.history.replaceState(null, '', '/?from=2026-12-13&to=2026-12-15');
    renderWithClient(<PnlPanel />);

    expect(await screen.findByText('CrossEx book fetch hit the page cap — totals may be incomplete')).toBeInTheDocument();
    const quietRow = screen.getByText('2026-12-13').closest('tr');
    expect(quietRow?.textContent).not.toContain('0.00');
    expect(quietRow?.textContent).toContain('—');
  });

  it('drill-down on a gap-incomplete quiet day says missing data, not true-zero wording', async () => {
    gaps = ['CrossEx book fetch hit the page cap — totals may be incomplete'];
    window.history.replaceState(null, '', '/?from=2026-12-13&to=2026-12-15');
    renderWithClient(<PnlPanel />);
    await screen.findByText('CrossEx book fetch hit the page cap — totals may be incomplete');
    fireEvent.click(screen.getByText('2026-12-13').closest('tr')!);
    const drill = screen.getByTestId('pnl-drilldown');
    expect(drill.textContent).toMatch(/missing data/i);
    expect(drill.textContent).not.toContain('No venue funding or fees this day');
    expect(drill.textContent).not.toContain('No Boros settlement this day');
  });

  it('renders a genuinely quiet day as true zero when coverage is complete', async () => {
    window.history.replaceState(null, '', '/?from=2026-12-13&to=2026-12-15');
    renderWithClient(<PnlPanel />);
    await screen.findByText('2026-12-15');
    const quietRow = screen.getByText('2026-12-13').closest('tr');
    expect(quietRow?.textContent).toContain('0.00');
    // Complete-day drill-down keeps the true-zero wording (finding 3).
    fireEvent.click(quietRow!);
    expect(screen.getByTestId('pnl-drilldown').textContent).toContain('No venue funding or fees this day');
  });

  it('shows the cold-load elapsed copy and guards duplicate submits while loading', async () => {
    hang = true;
    window.history.replaceState(null, '', '/?from=2026-11-16&to=2026-12-15');
    renderWithClient(<PnlPanel />);

    expect(await screen.findByText(/about a minute/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Refresh/ })).toBeDisabled();
  });

  it('manual refresh forces a fresh collection (fresh=1)', async () => {
    window.history.replaceState(null, '', '/?from=2026-12-14&to=2026-12-15');
    renderWithClient(<PnlPanel />);
    await screen.findByText('2026-12-15');
    expect(requests[0].searchParams.get('fresh')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
    await waitFor(() => expect(requests.some((u) => u.searchParams.get('fresh') === '1')).toBe(true));
  });

  it('include-today toggle (default off) appends the partial day with its own subtotal and leaves preset totals unchanged', async () => {
    window.history.replaceState(null, '', '/?from=2026-12-14&to=2026-12-15');
    renderWithClient(<PnlPanel />);
    await screen.findByText('2026-12-15');
    const toggle = screen.getByLabelText(/Include today/);
    expect(toggle).not.toBeChecked();
    expect(document.querySelector('[data-testid="pnl-day"][data-date="2026-12-16"]')).toBeNull();
    expect(screen.getByTestId('pnl-core-total').textContent).toContain('32.00');

    fireEvent.click(toggle);
    // Fetch extends to Taipei today; the URL range still names the preset days.
    await waitFor(() => expect(requests.some((u) => u.searchParams.get('from') === '2026-12-14' && u.searchParams.get('to') === '2026-12-16')).toBe(true));
    const partialDay = await waitFor(() => {
      const g = document.querySelector('[data-testid="pnl-day"][data-date="2026-12-16"]');
      if (!g) throw new Error('partial bar not yet rendered');
      return g;
    });
    expect(partialDay.textContent).toMatch(/partial/);
    expect(partialDay.textContent).toMatch(/as of/i);
    expect(new URL(window.location.href).searchParams.get('to')).toBe('2026-12-15');

    // Partial day is far-right: it is the last day group in the chart.
    const dayGroups = [...document.querySelectorAll('[data-testid="pnl-day"]')];
    expect(dayGroups[dayGroups.length - 1].getAttribute('data-date')).toBe('2026-12-16');
    const segment = partialDay.querySelector('[data-component="funding"]');
    expect(segment?.getAttribute('opacity')).toBe('0.55');
    expect(segment?.getAttribute('stroke-dasharray')).toBeTruthy();

    // Its own subtotal, labelled partial and excluded from the preset totals:
    // server totals for the extended fetch would include today's 6.00, the
    // displayed core/economic totals and totals row must stay at 32 / 29.
    const subtotal = screen.getByTestId('pnl-partial-subtotal');
    expect(subtotal.textContent).toContain('6.00');
    expect(subtotal.textContent).toMatch(/partial/i);
    expect(screen.getByTestId('pnl-core-total').textContent).toContain('32.00');
    expect(screen.getByTestId('pnl-economic-total').textContent).toContain('29.00');
    expect(screen.getByTestId('pnl-totals-row').textContent).toContain('32.00');
    expect(screen.getByTestId('pnl-totals-row').textContent).not.toContain('38.00');
    const partialRow = [...document.querySelectorAll('tbody tr')].find((tr) => tr.textContent?.includes('2026-12-16'));
    expect(partialRow?.textContent).toMatch(/partial/);

    fireEvent.click(toggle);
    await waitFor(() => expect(requests.some((u) => u.searchParams.get('to') === '2026-12-15')).toBe(true));
    await waitFor(() => expect(document.querySelector('[data-testid="pnl-day"][data-date="2026-12-16"]')).toBeNull());
    expect(screen.queryByTestId('pnl-partial-subtotal')).toBeNull();
  });

  it('a custom range ending today auto-includes the partial day, labelled, with complete-day totals only', async () => {
    window.history.replaceState(null, '', '/?from=2026-12-14&to=2026-12-16');
    renderWithClient(<PnlPanel />);
    await waitFor(() => expect(document.querySelector('[data-testid="pnl-day"][data-date="2026-12-16"]')).not.toBeNull());
    expect(screen.getByLabelText(/Include today/)).toBeChecked();
    expect(screen.getByTestId('pnl-partial-subtotal').textContent).toContain('6.00');
    expect(screen.getByTestId('pnl-core-total').textContent).toContain('32.00');
    expect(screen.getByTestId('pnl-totals-row').textContent).not.toContain('38.00');
  });

  it('a 31-day custom range ending yesterday cannot extend to today (would exceed the 31-day fetch cap), so the toggle is disabled there', async () => {
    window.history.replaceState(null, '', '/?from=2026-11-15&to=2026-12-15');
    renderWithClient(<PnlPanel />);
    await waitFor(() => expect(document.querySelector('[data-testid="pnl-day"][data-date="2026-12-15"]')).not.toBeNull());
    expect(screen.getByLabelText(/Include today/)).toBeDisabled();
    expect(screen.getByLabelText(/Include today/)).not.toBeChecked();
    expect(document.querySelector('[data-testid="pnl-day"][data-date="2026-12-16"]')).toBeNull();
  });

  it('a custom range of only today shows the partial subtotal and no complete-day totals', async () => {
    window.history.replaceState(null, '', '/?from=2026-12-16&to=2026-12-16');
    renderWithClient(<PnlPanel />);
    await waitFor(() => expect(document.querySelector('[data-testid="pnl-day"][data-date="2026-12-16"]')).not.toBeNull());
    expect(screen.getByTestId('pnl-partial-subtotal').textContent).toContain('6.00');
    expect(screen.getByTestId('pnl-core-total').textContent).toContain('—');
    expect(screen.getByTestId('pnl-totals-row').textContent).toContain('—');
  });

  it('clicking a day in chart or table syncs selection across chart, table row and the inline drill-down below the chart', async () => {
    window.history.replaceState(null, '', '/?from=2026-12-14&to=2026-12-15');
    renderWithClient(<PnlPanel />);
    await screen.findByText('2026-12-15');
    expect(screen.queryByTestId('pnl-drilldown')).toBeNull();

    const chartDay = document.querySelector('[data-testid="pnl-day"][data-date="2026-12-15"]')!;
    fireEvent.click(chartDay);
    const drill = screen.getByTestId('pnl-drilldown');
    expect(chartDay.compareDocumentPosition(drill) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(chartDay.getAttribute('data-selected')).toBe('true');
    expect(drill.textContent).toContain('2026-12-15');
    // Per-venue funding + fees (Gate funding 30, Deribit fee -2).
    expect(drill.textContent).toContain('Gate');
    expect(drill.textContent).toContain('30.00');
    expect(drill.textContent).toContain('Deribit');
    expect(drill.textContent).toContain('-2.00');
    // Fixed / floating nets.
    expect(drill.textContent).toContain('34.00');
    expect(drill.textContent).toContain('10.00');
    // Boros by pool, excluded transfers (2), economic items + day economic net (39).
    expect(drill.textContent).toContain('ETH cross');
    expect(drill.textContent).toContain('20.00');
    expect(drill.textContent).toMatch(/Excluded transfers: 2/);
    expect(drill.textContent).toContain('-2.00');
    expect(drill.textContent).toContain('1.00');
    expect(drill.textContent).toContain('39.00');
    const row15 = screen.getByText('2026-12-15').closest('tr');
    expect(row15?.getAttribute('data-selected')).toBe('true');

    // Switch via the table row: chart highlight, row highlight and drill-down follow.
    fireEvent.click(screen.getByText('2026-12-14').closest('tr')!);
    const drill14 = screen.getByTestId('pnl-drilldown');
    expect(drill14.textContent).toContain('2026-12-14');
    expect(drill14.textContent).toContain('-7.00');
    expect(drill14.textContent).toContain('BTC cross');
    expect(document.querySelector('[data-testid="pnl-day"][data-date="2026-12-14"]')?.getAttribute('data-selected')).toBe('true');
    expect(document.querySelector('[data-testid="pnl-day"][data-date="2026-12-15"]')?.getAttribute('data-selected')).toBeNull();
    expect(screen.getByText('2026-12-14').closest('tr')?.getAttribute('data-selected')).toBe('true');
    expect(row15?.getAttribute('data-selected')).toBeNull();
  });
});
