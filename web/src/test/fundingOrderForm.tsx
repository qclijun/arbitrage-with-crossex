/** Shared harness for the opportunity order form tests (ticket 13): render, served previews, and filling the draft. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect } from 'vitest';
import { http, HttpResponse } from 'msw';
import type { ComponentProps } from 'react';
import type { FundingPreview } from '../api/fundingIntents';
import { FundingOrderForm } from '../panels/funding/FundingOrderForm';
import { FundingSubmissionsProvider } from '../panels/funding/FundingSubmissions';
import { loadSubmissions, saveSubmission } from '../panels/funding/submissions';
import { boardRow } from './fundingBoard';
import { env, server } from './server';

export const ROW = boardRow('BTC', 'BINANCE BTCUSDT', 'BYBIT BTCUSDT', 1, '0.438');

/**
 * The live reads the draft's defaults come from: a $50,000 mid and these leverage caps.
 * `hold` keeps the book's answer back until it settles, so a test can type first.
 */
export function serveDefaults(opts: { mid?: number; leverageMax?: Record<string, number>; hold?: Promise<unknown> } = {}) {
  const mid = opts.mid ?? 50_000;
  server.use(
    http.get('/api/books/:symbol', async ({ params }) => {
      await opts.hold;
      return HttpResponse.json(env({ symbol: String(params.symbol), bestBid: mid - 1, bestAsk: mid + 1, mid }));
    }),
    http.get('/api/symbols/:symbol', ({ params }) =>
      HttpResponse.json(env({ symbol: String(params.symbol), leverageMax: opts.leverageMax?.[String(params.symbol)] ?? 20 }))),
  );
}

export function renderForm(props: Partial<ComponentProps<typeof FundingOrderForm>> = {}, defaults?: Parameters<typeof serveDefaults>[0]) {
  serveDefaults(defaults);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <FundingSubmissionsProvider>
        <FundingOrderForm row={ROW} days={30} snapshotId="snap-1" admissionOpen holdMs={20} {...props} />
      </FundingSubmissionsProvider>
    </QueryClientProvider>,
  );
}

/** Answers previews in order (the last one repeats), stamped at their read time, and records every request body. */
export function servePreviews(...answers: FundingPreview[]) {
  const bodies: any[] = [];
  server.use(http.post('/api/funding/preview', async ({ request }) => {
    bodies.push(await request.json());
    const answer = answers[Math.min(bodies.length - 1, answers.length - 1)];
    return HttpResponse.json(env(answer, { ts: answer.readAt }));
  }));
  return bodies;
}

export const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

/** A full draft: $525 (0.0105 BTC at the $50,000 mid), long as maker, 14 hold days; resolves once it can be previewed. */
export async function fill() {
  type('Capital (USDT)', '525');
  fireEvent.click(screen.getByLabelText('Maker: long BYBIT'));
  type('Hold days', '14');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Preview' })).not.toHaveAttribute('aria-disabled'));
}

/** Preview and start the hold. */
export async function previewAndHold() {
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await screen.findByRole('region', { name: 'Preview' });
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Hold to open' }));
}

/** A sent intent as this browser recorded it before a reload. */
export function seedSubmission(intentId: string, candidateId: string, savedAt = Date.now()) {
  const body = { intentId, previewId: `p-${intentId}`, contentHash: 'h'.repeat(64), authorizeConversion: true, acknowledgeRisks: true };
  if (!saveSubmission({ candidateId, body, savedAt })) throw new Error('seed failed');
}

/** The recorded intents by id, or the store's error. */
export function storedSubmissions() {
  const loaded = loadSubmissions();
  return loaded.ok ? loaded.records : loaded.error;
}
