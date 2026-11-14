import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { expect, it, vi } from 'vitest';
import { fill, renderForm, servePreviews, type } from '../../test/fundingOrderForm';
import { fundingPreview } from '../../test/fundingPreview';
import { env, server } from '../../test/server';
import { REFRESH_MS } from './useFundingOrder';

it('re-previews in the background, keeping the summary on screen, but not while the user holds', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setInterval', 'clearInterval'] });
  try {
    const bodies = servePreviews(fundingPreview(), fundingPreview({}, { entrySpreadBp: '20' }));
    renderForm({ holdMs: 60_000 });
    fill();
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
  fill();
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await screen.findByRole('region', { name: 'Preview' });
  type('Quantity (BTC)', '');
  expect(await screen.findByText('Fix the inputs to preview again.')).toBeInTheDocument();
  await new Promise((r) => setTimeout(r, 600));
  expect(bodies).toHaveLength(1);
  expect(screen.getByRole('button', { name: 'Hold to open' })).toBeDisabled();
});

it('retries a re-preview that failed after an edit on the next background tick', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setInterval', 'clearInterval'] });
  try {
    let calls = 0;
    server.use(http.post('/api/funding/preview', () => {
      calls += 1;
      const answer = fundingPreview();
      return calls === 2 ? HttpResponse.json({ error: 'boom' }, { status: 500 }) : HttpResponse.json(env(answer, { ts: answer.readAt }));
    }));
    renderForm();
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByRole('region', { name: 'Preview' });
    type('Long leverage', '6');
    await waitFor(() => expect(calls).toBe(2));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold to open' })).toBeDisabled();
    vi.advanceTimersByTime(REFRESH_MS);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hold to open' })).toBeEnabled());
    expect(calls).toBe(3);
  } finally {
    vi.useRealTimers();
  }
});
