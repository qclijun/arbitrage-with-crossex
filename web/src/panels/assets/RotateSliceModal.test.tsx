import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RotateRecommendationsResponse } from '../../api/fundingRotate';
import { renderForm } from '../../test/fundingOrderForm';
import { fundingPreview } from '../../test/fundingPreview';
import { baseHandlers, ETH_GATE, symbolHandlers } from '../../test/fixtures';
import { env, server } from '../../test/server';
import { FundingSubmissionsProvider } from '../funding/FundingSubmissions';
import { loadSubmissions } from '../funding/submissions';
import { RotateSliceModal } from './RotateSliceModal';
import {
  AT,
  SAMPLE_PAIR,
  mkRecommendations,
  mkRotatePreview,
  mkRotateReceipt,
  previewEnv,
} from './RotateSliceModal.fixtures';

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

function setupModal(opts: {
  recs?: RotateRecommendationsResponse | (() => RotateRecommendationsResponse);
  onClose?: () => void;
  acceptTimeoutMs?: number;
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
  server.use(
    ...baseHandlers(),
    ...symbolHandlers([
      ETH_GATE,
      { ...ETH_GATE, symbol: 'HYPERLIQUID_FUTURE_ETH_USDT', exchange: 'HYPERLIQUID' },
      { ...ETH_GATE, symbol: 'BYBIT_FUTURE_ETH_USDT', exchange: 'BYBIT' },
    ]),
    http.get('/api/funding/rotate/recommendations', () => {
      const payload = typeof opts.recs === 'function' ? opts.recs() : (opts.recs ?? mkRecommendations());
      return HttpResponse.json(env(payload));
    }),
    http.get('/api/funding/rotate/intents', () => HttpResponse.json(env([]))),
  );
  const res = render(
    <QueryClientProvider client={client}>
      <FundingSubmissionsProvider>
        <RotateSliceModal
          pair={SAMPLE_PAIR}
          base="ETH"
          holdMs={20}
          now={() => AT}
          acceptTimeoutMs={opts.acceptTimeoutMs}
          onClose={opts.onClose ?? (() => {})}
        />
      </FundingSubmissionsProvider>
    </QueryClientProvider>,
  );
  return { client, invalidateSpy, ...res };
}

describe('RotateSliceModal (Tickets 01, 02, 03)', () => {
  it('renders cached recommendations with retained badges, tags, UNKNOWN sorting, and full-rotate hint, then fills & previews', async () => {
    const previewBodies: Array<Record<string, unknown>> = [];
    server.use(
      http.post('/api/funding/rotate/preview', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        previewBodies.push(body);
        return HttpResponse.json(previewEnv(mkRotatePreview()), { headers: { 'x-test': '1' } });
      }),
    );

    const user = userEvent.setup();
    setupModal();

    const recRegion = await screen.findByRole('region', { name: /Recommended single-leg replacements/ });
    const fillButtons = await within(recRegion).findAllByRole('button', { name: 'Fill' });
    expect(within(recRegion).getByText(/Keep long: Gate/)).toBeInTheDocument();
    expect(within(recRegion).getByText(/Keep short: Hyperliquid/)).toBeInTheDocument();
    expect(within(recRegion).getByText('High-borrow thin bucket')).toBeInTheDocument();
    expect(within(recRegion).getByText('Expands USDT debt')).toBeInTheDocument();
    expect(within(recRegion).getByText('IM warning zone')).toBeInTheDocument();
    expect(within(recRegion).getByText(/To replace both legs, close this position first and open a new pair from the Funding page/)).toBeInTheDocument();

    await user.click(fillButtons[0]!);

    const previewRegion = await screen.findByRole('region', { name: 'Rotation preview' });
    expect(previewBodies).toHaveLength(1);
    expect(previewBodies[0]).toMatchObject({
      fromSliceId: 'slice-src',
      retainedSide: 'long',
      newLeg: { symbol: 'BYBIT_FUTURE_ETH_USDT' },
      quantity: '0.8',
    });

    expect(within(previewRegion).getByText(/Estimated from live taker book/)).toBeInTheDocument();
    expect(within(previewRegion).getByText(/Non-blocking slice remnant warning/)).toBeInTheDocument();
    expect(within(previewRegion).getByText(/Peak IM \(new leg Maker\): beforeIm \+ newLegIm/)).toBeInTheDocument();
    expect(within(previewRegion).getByText(/High-borrow thin buckets: BYBIT USDT/)).toBeInTheDocument();
    expect(within(previewRegion).getByText(/Expands USDT debt \(flat/)).toBeInTheDocument();
    expect(within(previewRegion).getByText(/Leverage on BYBIT_FUTURE_ETH_USDT will change from 10x to 5x/)).toBeInTheDocument();
    // Single eligible slice defaults to add and allows toggling to new
    expect(within(previewRegion).getByText(/Merge into existing slice \(slice-existing\)/)).toBeInTheDocument();

    await user.click(within(previewRegion).getByRole('button', { name: 'Switch to new slice' }));
    await waitFor(() => expect(previewBodies).toHaveLength(2));
    expect(previewBodies[1]).toMatchObject({ targetMode: 'new', targetSliceId: null });
  });

  it('handles multiple + ineligible target slices and hard blockers', async () => {
    const previewBodies: Array<Record<string, unknown>> = [];
    server.use(
      http.post('/api/funding/rotate/preview', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        previewBodies.push(body);
        const multi = mkRotatePreview(
          {
            previewId: null,
            blockers: [{ code: 'im-floor-breach', message: 'IM below 1.05 floor' }],
          },
          {
            targetMode: body.targetMode === 'add' ? 'add' : 'new',
            targetSliceId: body.targetMode === 'add' ? String(body.targetSliceId ?? null) : null,
            defaultTargetMode: 'new',
            defaultTargetSliceId: null,
            targetSliceOptions: [
              {
                sliceId: 'slice-a',
                shortContract: 'BYBIT_FUTURE_ETH_USDT',
                longContract: 'GATE_FUTURE_ETH_USDT',
                shortQty: '0.5',
                longQty: '0.5',
                eligible: true,
                disabledReason: null,
              },
              {
                sliceId: 'slice-busy',
                shortContract: 'BYBIT_FUTURE_ETH_USDT',
                longContract: 'GATE_FUTURE_ETH_USDT',
                shortQty: '0.3',
                longQty: '0.3',
                eligible: false,
                disabledReason: 'active-deal-in-flight',
              },
            ],
          },
        );
        return HttpResponse.json(previewEnv(multi));
      }),
    );

    const user = userEvent.setup();
    setupModal();
    const recRegion = await screen.findByRole('region', { name: /Recommended single-leg replacements/ });
    const fillButtons = await within(recRegion).findAllByRole('button', { name: 'Fill' });
    await user.click(fillButtons[0]!);

    const previewRegion = await screen.findByRole('region', { name: 'Rotation preview' });
    expect(within(previewRegion).getByText(/im-floor-breach: IM below 1.05 floor/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold to rotate' })).toBeDisabled();

    const select = within(previewRegion).getByLabelText('Select target slice...');
    expect(select).toHaveValue('');
    const busyOpt = within(select).getByRole('option', { name: /Disabled slice-busy \(active-deal-in-flight\)/ });
    expect(busyOpt).toBeDisabled();

    await user.selectOptions(select, 'slice-a');
    await waitFor(() => expect(previewBodies).toHaveLength(2));
    expect(previewBodies[1]).toMatchObject({ targetMode: 'add', targetSliceId: 'slice-a' });
  });

  it('writes localStorage before sending POST /intents, keeps showing live receipt even after 100% rotation drops maxRotatable to 0, and refreshes Position caches on DONE/close', async () => {
    const storedBox: { value: ReturnType<typeof loadSubmissions> | null } = { value: null };
    const closeSpy = vi.fn();
    let recReads = 0;
    server.use(
      http.post('/api/funding/rotate/preview', () => HttpResponse.json(previewEnv(mkRotatePreview()))),
      http.post('/api/funding/rotate/intents', async ({ request }) => {
        const body = (await request.json()) as { intentId: string };
        storedBox.value = loadSubmissions();
        return HttpResponse.json(env(mkRotateReceipt(body.intentId)), { status: 202 });
      }),
      http.get('/api/funding/rotate/intents/:id', ({ params }) =>
        HttpResponse.json(env(mkRotateReceipt(String(params.id), { mode: 'DONE', oldFilled: '0.8', newFilled: '0.8', migratedQty: '0.8', aFilled: '0.8', bFilled: '0.8', aUnfilled: '0', aReserved: '0' })))),
    );

    const user = userEvent.setup();
    const { invalidateSpy } = setupModal({
      onClose: closeSpy,
      recs: () => {
        recReads += 1;
        return mkRecommendations(recReads > 1 ? { maxRotatableQty: '0' } : {});
      },
    });
    const recRegion = await screen.findByRole('region', { name: /Recommended single-leg replacements/ });
    const fillButtons = await within(recRegion).findAllByRole('button', { name: 'Fill' });
    await user.click(fillButtons[0]!);

    const holdBtn = await screen.findByRole('button', { name: 'Hold to rotate' });
    await waitFor(() => expect(holdBtn).toBeEnabled());
    fireEvent.pointerDown(holdBtn);

    expect(await screen.findByText(/Accepted rotation intent/)).toBeInTheDocument();
    const snap = storedBox.value;
    expect(snap && snap.ok && Object.values(snap.records)[0]?.kind).toBe('rotate');
    expect(await screen.findByText('DONE')).toBeInTheDocument();
    expect(screen.getByText(/0.8 \(avg 2500.2\)/)).toBeInTheDocument();
    expect(screen.getByText(/0.8 \(avg 2501.5\)/)).toBeInTheDocument();
    expect(screen.getByText(/Maker paused below entry spread floor/)).toBeInTheDocument();

    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey?: unknown }).queryKey));
      expect(keys).toContain('["slices"]');
      expect(keys).toContain('["positions"]');
      expect(keys).toContain('["assetView"]');
      expect(keys).toContain('["account"]');
    });

    await user.click(screen.getByRole('button', { name: /^close$/i }));
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('never resends POST /intents after network failure, polls lookup by ID, and blocks FundingOrderForm across pages', async () => {
    const posts: string[] = [];
    let reads = 0;
    let releaseLookup: () => void = () => {};
    const holdLookup = new Promise<void>((r) => { releaseLookup = r; });

    server.use(
      http.post('/api/funding/rotate/preview', () => HttpResponse.json(previewEnv(mkRotatePreview()))),
      http.post('/api/funding/rotate/intents', async ({ request }) => {
        const body = (await request.json()) as { intentId: string };
        posts.push(body.intentId);
        return HttpResponse.error();
      }),
      http.get('/api/funding/rotate/intents/:id', async ({ params }) => {
        reads += 1;
        if (reads === 1) {
          return HttpResponse.json({
            ok: false,
            error: { category: 'validation', label: 'intent-unknown', message: 'not landed yet', retryable: false },
            lateAcceptance: { possible: true, until: AT + 60_000 },
          }, { status: 404 });
        }
        await holdLookup;
        return HttpResponse.json(env(mkRotateReceipt(String(params.id), { mode: 'DONE', oldFilled: '0.8', newFilled: '0.8', migratedQty: '0.8' })));
      }),
    );

    const user = userEvent.setup();
    setupModal();
    const recRegion = await screen.findByRole('region', { name: /Recommended single-leg replacements/ });
    const fillButtons = await within(recRegion).findAllByRole('button', { name: 'Fill' });
    await user.click(fillButtons[0]!);
    const holdBtn = await screen.findByRole('button', { name: 'Hold to rotate' });
    await waitFor(() => expect(holdBtn).toBeEnabled());
    fireEvent.pointerDown(holdBtn);

    expect(await screen.findByText(/Polling by ID without resending/)).toBeInTheDocument();
    expect(posts).toHaveLength(1);

    // Unresolved rotate submission in shared storage blocks FundingOrderForm from another page
    renderForm();
    server.use(http.post('/api/funding/preview', () => HttpResponse.json(env(fundingPreview()))));
    const openForm = await screen.findByRole('group', { name: 'Open this pair' });
    expect(await within(openForm).findByText(/no known result yet: no new open from this page/i)).toBeInTheDocument();

    releaseLookup();
    expect(await screen.findByText(/Accepted rotation intent/, undefined, { timeout: 4000 })).toBeInTheDocument();
    expect(posts).toHaveLength(1);
  });
});
