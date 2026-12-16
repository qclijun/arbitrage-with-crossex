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
      const days = daysBetween(from, to).map((d) => ({
        date: d.date,
        partial: false,
        funding: { usd: d.funding, byVenue: [] },
        boros: { usdAtTime: d.boros, pools: [] },
        tradingFee: { usd: d.fee, byVenue: [] },
        interest: { usd: d.interest, byVenue: [] },
        netUsd: d.funding + d.boros + d.fee + d.interest,
        economic: { tradeBasisUsd: 0, fxSpreadUsd: 0, internalBridgeFeesUsd: 0, netUsd: d.funding + d.boros + d.fee + d.interest },
      }));
      const sum = (f: (d: DayFixture) => number) => daysBetween(from, to).reduce((a, d) => a + f(d), 0);
      const coreNet = sum((d) => d.funding + d.boros + d.fee + d.interest);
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
            economic: { tradeBasisUsd: 0, fxSpreadUsd: 0, internalBridgeFeesUsd: 0, netUsd: coreNet - 3 },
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

  it('renders a genuinely quiet day as true zero when coverage is complete', async () => {
    window.history.replaceState(null, '', '/?from=2026-12-13&to=2026-12-15');
    renderWithClient(<PnlPanel />);
    await screen.findByText('2026-12-15');
    const quietRow = screen.getByText('2026-12-13').closest('tr');
    expect(quietRow?.textContent).toContain('0.00');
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
});
