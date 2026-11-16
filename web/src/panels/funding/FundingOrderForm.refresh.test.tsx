import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { expect, it, vi } from 'vitest';
import { fill, renderForm, ROW, seedSubmission, serveDefaults, servePreviews, type } from '../../test/fundingOrderForm';
import { fundingPreview } from '../../test/fundingPreview';
import { env, server } from '../../test/server';
import { FundingOrderForm } from './FundingOrderForm';
import { FundingSubmissionsProvider } from './FundingSubmissions';
import { REFRESH_MS } from './useFundingOrder';

it('re-previews in the background, keeping the summary on screen, but not while the user holds', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setInterval', 'clearInterval'] });
  try {
    const bodies = servePreviews(fundingPreview(), fundingPreview({}, { entrySpreadBp: '20' }));
    renderForm({ holdMs: 60_000 });
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    const summary = await screen.findByRole('region', { name: 'Preview' });
    expect(within(summary).getByText('12.5 bp')).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Hold to open' }));
    vi.advanceTimersByTime(REFRESH_MS);
    expect(bodies).toHaveLength(1);
    fireEvent.pointerUp(screen.getByRole('button', { name: 'Hold to open' }));
    vi.advanceTimersByTime(REFRESH_MS);
    expect(screen.getByRole('region', { name: 'Preview' })).toBeInTheDocument();
    expect(await within(screen.getByRole('region', { name: 'Preview' })).findByText('20 bp')).toBeInTheDocument();
    expect(bodies).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it('a stale preview with an invalid draft asks for fixes instead of claiming to recalculate', async () => {
  const bodies = servePreviews(fundingPreview());
  renderForm();
  await fill();
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await screen.findByRole('region', { name: 'Preview' });
  type('Capital (USDT)', '');
  expect(await screen.findByText('Fix the inputs to preview again.')).toBeInTheDocument();
  await new Promise((r) => setTimeout(r, 600));
  expect(bodies).toHaveLength(1);
  expect(screen.getByRole('button', { name: 'Hold to open' })).toBeDisabled();
});

it('retries a re-preview that failed after an edit, REFRESH_MS later', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    let calls = 0;
    server.use(http.post('/api/funding/preview', () => {
      calls += 1;
      const answer = fundingPreview();
      return calls === 2 ? HttpResponse.json({ error: 'boom' }, { status: 500 }) : HttpResponse.json(env(answer, { ts: answer.readAt }));
    }));
    renderForm();
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByRole('region', { name: 'Preview' });
    type('Capital (USDT)', '600');
    await waitFor(() => expect(calls).toBe(2));
    expect(await screen.findByText('Retrying shortly.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold to open' })).toBeDisabled();
    vi.advanceTimersByTime(REFRESH_MS);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hold to open' })).toBeEnabled());
    expect(calls).toBe(3);
  } finally {
    vi.useRealTimers();
  }
});

it('sends no background tick while the user is still typing', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setInterval', 'clearInterval'] });
  try {
    const bodies = servePreviews(fundingPreview());
    renderForm();
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByRole('region', { name: 'Preview' });
    type('Capital (USDT)', '600');
    vi.advanceTimersByTime(REFRESH_MS);
    await new Promise((r) => setTimeout(r, 200)); // under the 500 ms typing pause
    expect(bodies).toHaveLength(1);
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1].quantity).toBe('0.012');
  } finally {
    vi.useRealTimers();
  }
});

it('a preview made stale while the page is blocked says previews resume once unblocked', async () => {
  servePreviews(fundingPreview());
  server.use(http.get('/api/funding/intents/:id', () => HttpResponse.json({ ok: false,
    error: { category: 'validation', label: 'intent-unknown', message: 'no intent', retryable: false } }, { status: 404 })));
  const client = new QueryClient();
  const ui = (snapshotId: string) => (
    <QueryClientProvider client={client}>
      <FundingSubmissionsProvider><FundingOrderForm row={ROW} days={30} snapshotId={snapshotId} admissionOpen holdMs={20} /></FundingSubmissionsProvider>
    </QueryClientProvider>
  );
  serveDefaults();
  const { rerender } = render(ui('snap-1'));
  await fill();
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await screen.findByRole('region', { name: 'Preview' });
  seedSubmission('intent-other-tab', 'other-pair');
  act(() => { window.dispatchEvent(new StorageEvent('storage')); });
  expect(await screen.findByText(/Intent intent-other-tab has no known result yet/)).toBeInTheDocument();
  rerender(ui('snap-2'));
  expect(await screen.findByText('Previews resume once unblocked.')).toBeInTheDocument();
});
