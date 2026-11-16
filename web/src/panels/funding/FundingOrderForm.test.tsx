import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { boardRow, legDiagnostics } from '../../test/fundingBoard';
import { fill, renderForm, ROW, seedSubmission, serveDefaults, servePreviews, type } from '../../test/fundingOrderForm';
import { fundingPreview, fundingReceipt } from '../../test/fundingPreview';
import { env, server } from '../../test/server';
import { FundingOrderForm } from './FundingOrderForm';
import { FundingSubmissionsProvider } from './FundingSubmissions';


describe('FundingOrderForm', () => {
  it('starts previewable with the Opportunities defaults, without a hint line', async () => {
    const bodies = servePreviews(fundingPreview());
    renderForm({}, { mid: 64_000, leverageMax: { BINANCE_FUTURE_BTC_USDT: 75, BYBIT_FUTURE_BTC_USDT: 50.5 } });
    expect(screen.getByLabelText('Capital (USDT)')).toHaveValue('10000');
    // $10,000 at a 64,000 mid, floored to four significant figures.
    expect(await screen.findByText('≈ 0.1562 BTC at short mid $64,000.00')).toBeInTheDocument();
    expect(screen.queryByLabelText('Short leverage')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Long leverage')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Hold days')).toHaveValue('30');
    expect(screen.getByLabelText('Maker: short BINANCE')).toBeChecked();
    expect(screen.getByLabelText('Maker timeout (s)')).toHaveValue('1800');
    expect(screen.queryByText(/Preview needs/)).not.toBeInTheDocument();
    const preview = screen.getByRole('button', { name: 'Preview' });
    await waitFor(() => expect(preview).not.toHaveAttribute('aria-disabled'));
    expect(preview).toBeEnabled();
    fireEvent.click(preview);
    await waitFor(() => expect(bodies).toHaveLength(1));
    // Each leg at its max leverage, as a whole number.
    expect(bodies[0]).toMatchObject({ quantity: '0.1562', makerLeg: 'short', leverage: { short: '75', long: '50' }, holdDays: '30' });
  });

  it('waits for the short price without calling it missing', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    renderForm({}, { hold });
    const capital = screen.getByLabelText('Capital (USDT)');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('title', expect.stringContaining('no short-leg price read')));
    expect(capital).not.toHaveAccessibleDescription();
    release();
    expect(await screen.findByText('≈ 0.2 BTC at short mid $50,000.00')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview' })).not.toHaveAttribute('aria-disabled'));
  });

  it('explains an incomplete draft only in the Preview tip, keeping the button focusable', async () => {
    const bodies = servePreviews(fundingPreview());
    renderForm();
    await screen.findByText(/at short mid/);
    type('Capital (USDT)', '');
    const preview = screen.getByRole('button', { name: 'Preview' });
    expect(preview).toHaveAttribute('aria-disabled', 'true');
    expect(preview).toBeEnabled();
    expect(preview).toHaveAttribute('title', 'Preview needs\nCapital (USDT) — a positive decimal, at most 12 decimals');
    expect(preview).toHaveAccessibleDescription(/Preview needs/);
    expect(screen.queryByText(/Preview needs/)).not.toBeInTheDocument();
    fireEvent.click(preview);
    type('Capital (USDT)', '5000');
    await waitFor(() => expect(preview).not.toHaveAttribute('aria-disabled'));
    expect(preview).not.toHaveAttribute('title');
    // The hint under the field is announced with it.
    expect(screen.getByLabelText('Capital (USDT)')).toHaveAccessibleDescription('≈ 0.1 BTC at short mid $50,000.00');
    expect(bodies).toHaveLength(0);
  });

  it('previews the capital sized at the short mid, each leg at its max leverage', async () => {
    const bodies = servePreviews(fundingPreview());
    renderForm();
    const preview = screen.getByRole('button', { name: 'Preview' });
    await fill();
    fireEvent.click(preview);
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({
      underlying: 'BTC', snapshotId: 'snap-1', windowDays: 30,
      short: { venue: 'BINANCE', contractId: 'BTCUSDT', symbol: 'BINANCE_FUTURE_BTC_USDT' },
      long: { venue: 'BYBIT', contractId: 'BTCUSDT', symbol: 'BYBIT_FUTURE_BTC_USDT' },
      quantity: '0.0105', makerLeg: 'long', leverage: { short: '20', long: '20' }, makerPrice: null, timeoutSec: 1800, holdDays: '14',
    });
    const summary = await screen.findByRole('region', { name: 'Preview' });
    expect(summary).toHaveTextContent('Quantity 0.01 BTC');
    expect(summary).not.toHaveTextContent('you typed');
    const legs = within(summary).getByRole('table', { name: 'Legs' });
    // Symbol and side are in the title and the leg name; each leg shows its margin at its leverage.
    expect(legs).toHaveTextContent('shorthedge3x166.67 USDT');
    expect(legs).toHaveTextContent('longmaker5x100 USDT');
  });

  it('keeps a same-venue sibling contract exactly, and refuses a capital it cannot size', async () => {
    const bodies = servePreviews(fundingPreview());
    const usdc = boardRow('BTC', 'BINANCE BTCUSDC', 'BYBIT BTCUSDT', 2, '0.2', {
      short: { venue: 'BINANCE', contractId: 'BTCUSDC', symbol: 'BINANCE_FUTURE_BTC_USDC', diagnostics: legDiagnostics() } });
    renderForm({ row: usdc });
    await fill();
    for (const bad of ['0', '0.0000000000001', '1e-3', '-1', '1,5', '0.00000001']) {
      type('Capital (USDT)', bad);
      expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-disabled', 'true');
    }
    expect(screen.getByLabelText('Capital (USDT)')).toHaveAccessibleDescription('too small to size at the short mid');
    type('Capital (USDT)', '0.0005');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ quantity: '0.00000001',
      short: { venue: 'BINANCE', contractId: 'BTCUSDC', symbol: 'BINANCE_FUTURE_BTC_USDC' } });
  });

  it('refuses an out-of-range or fractional timeout rather than clamping it, and sends nothing', async () => {
    const bodies = servePreviews(fundingPreview());
    renderForm();
    await fill();
    for (const bad of ['20', '3601', '45.5', '']) {
      type('Maker timeout (s)', bad);
      expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-disabled', 'true');
    }
    type('Maker timeout (s)', '3600');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].timeoutSec).toBe(3600);
  });

  it('shows both cost scenarios and confirms conversion and risks with the hold alone', async () => {
    servePreviews(fundingPreview());
    const accepted: any[] = [];
    server.use(
      http.post('/api/funding/intents', async ({ request }) => {
        const body = (await request.json()) as any;
        accepted.push(body);
        return HttpResponse.json(env(fundingReceipt(body.intentId)), { status: 202 });
      }),
      http.get('/api/funding/intents/:id', ({ params }) => HttpResponse.json(env(fundingReceipt(String(params.id),
        { mode: 'DONE', aFilled: '0.008', bFilled: '0.008', unhedged: '0', report: { reason: 'maker timeout; remainder converted' } })))),
    );
    renderForm();
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    const scenarios = await screen.findByRole('table', { name: 'Cost scenarios' });
    expect(scenarios).toHaveTextContent('Maker fills, hedge taker-0.42 USDT0.56 USDT6.0 d');
    expect(scenarios).toHaveTextContent('Maker remainder converts to taker-0.63 USDT0.35 USDT9.0 d');
    const risks = screen.getByText('Execution risks');
    expect(risks).toHaveAttribute('title', expect.stringMatching(/no price or total-cost cap/));
    const hold = screen.getByRole('button', { name: 'Hold to open' });
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(risks).toHaveAttribute('title', expect.stringMatching(/At the maker deadline, or after 20 consecutive post-only rejects while quoting at the best, the unfilled maker remainder converts to taker/));
    expect(hold).toBeEnabled();
    fireEvent.pointerDown(hold);
    await screen.findByRole('status');
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toEqual({ intentId: expect.stringMatching(/^[0-9a-f-]{36}$/), previewId: 'p-1', contentHash: 'h'.repeat(64),
      authorizeConversion: true, acknowledgeRisks: true });
    expect(screen.getByRole('status')).toHaveTextContent(`Accepted as intent ${accepted[0].intentId}`);
    // The receipt is the deal's real state: actual fills per leg, not the target.
    const receipt = await screen.findByRole('table', { name: 'Deal' });
    await waitFor(() => expect(receipt).toHaveTextContent('DONE'));
    expect(receipt).toHaveTextContent('Target0.01');
    expect(receipt).toHaveTextContent('Maker leg filled0.008');
    expect(receipt).toHaveTextContent('Hedge leg filled0.008');
    expect(receipt).toHaveTextContent('maker timeout; remainder converted');
    expect(screen.getByText(/DONE is not proof of a full fill/)).toBeInTheDocument();
  });

  it('any edit marks the preview stale, aborts a hold in progress, and re-previews once typing pauses', async () => {
    const bodies = servePreviews(fundingPreview());
    let accepted = 0;
    server.use(http.post('/api/funding/intents', () => {
      accepted += 1;
      return HttpResponse.json(env(fundingReceipt('x')), { status: 202 });
    }));
    renderForm({ holdMs: 400 });
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByRole('region', { name: 'Preview' });
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Hold to open' }));
    type('Capital (USDT)', '600');
    // The old numbers stay on screen, but cannot be held.
    expect(screen.getByRole('region', { name: 'Preview' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold to open' })).toBeDisabled();
    expect(screen.getByText(/recalculating/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 600));
    expect(accepted).toBe(0);
    await waitFor(() => expect(bodies.at(-1).quantity).toBe('0.012'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hold to open' })).toBeEnabled());
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('starts with 60 s after a slow preview read, even before the countdown ticks', async () => {
    let clock = 5_000_000;
    server.use(http.post('/api/funding/preview', () => {
      clock += 6_000;
      return HttpResponse.json(env(fundingPreview({ readAt: 100_000, expiresAt: 166_000 }), { ts: 106_000 }));
    }));
    renderForm({ now: () => clock });
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByText(/Valid for 60 s/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold to open' })).toBeEnabled();
  });

  it('expires on the server\'s clock and cannot be held after', async () => {
    let clock = 5_000_000;
    // The server says 2 s have already passed since the read: 58 s remain.
    servePreviews(fundingPreview({ readAt: 100_000, expiresAt: 160_000 }));
    server.use(http.post('/api/funding/preview', () => HttpResponse.json(env(fundingPreview({ readAt: 100_000, expiresAt: 160_000 }), { ts: 102_000 }))));
    renderForm({ now: () => clock });
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByRole('region', { name: 'Preview' });
    expect(await screen.findByText(/Valid for 58 s/)).toBeInTheDocument();
    clock += 58_000;
    expect(await screen.findByText(/Preview expired/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold to open' })).toBeDisabled();
  });

  it('a hold that completes after the deadline sends nothing, even before the countdown catches up', async () => {
    let clock = 5_000_000;
    servePreviews(fundingPreview());
    let posts = 0;
    server.use(http.post('/api/funding/intents', () => {
      posts += 1;
      return HttpResponse.json(env(fundingReceipt('x')), { status: 202 });
    }));
    renderForm({ now: () => clock });
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByRole('region', { name: 'Preview' });
    clock += 60_000;
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Hold to open' }));
    expect(await screen.findByText(/Preview expired/)).toBeInTheDocument();
    expect(posts).toBe(0);
  });

  it('a refusal displays the new preview and requires another hold', async () => {
    servePreviews(fundingPreview());
    const next = fundingPreview({ previewId: 'p-2', contentHash: 'n'.repeat(64) }, { makerPrice: '60001.5' });
    server.use(http.post('/api/funding/intents', () => HttpResponse.json({ ok: false, error: { category: 'validation', label: 'preview-changed',
      message: 'what you confirmed has changed; confirm the new preview', retryable: true }, preview: next }, { status: 409 })));
    renderForm();
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByRole('region', { name: 'Preview' });
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Hold to open' }));
    expect(await screen.findByText('what you confirmed has changed; confirm the new preview')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Preview' })).toHaveTextContent('Maker price 60001.5');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold to open' })).toBeEnabled();
  });

  it('blockers and a closed admission prevent holding to open', async () => {
    servePreviews(fundingPreview({ previewId: null, blockers: [{ code: 'fees-unknown', message: 'BYBIT_FUTURE_BTC_USDT account fee rate is unknown' }] }));
    renderForm({ admissionOpen: false });
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByText('BYBIT_FUTURE_BTC_USDT account fee rate is unknown')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold to open' })).toBeDisabled();
    expect(screen.getByText(/Manual opening is not enabled/)).toBeInTheDocument();
  });

  it('with admission closed even an acceptable-looking preview cannot be held', async () => {
    servePreviews(fundingPreview());
    renderForm({ admissionOpen: false });
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByRole('region', { name: 'Preview' });
    expect(screen.getByRole('button', { name: 'Hold to open' })).toBeDisabled();
  });

  it('a zero or negative history or scenario is highlighted but may still be confirmed', async () => {
    servePreviews(fundingPreview({}, { warnings: ['scenario-not-positive', 'leverage-change:BYBIT_FUTURE_BTC_USDT:10->5'] }));
    renderForm({ row: boardRow('BTC', 'BINANCE BTCUSDT', 'BYBIT BTCUSDT', 9, '-0.1') });
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByText(/The 30d historical spread is zero or negative/)).toBeInTheDocument();
    expect(screen.getByText(/This scenario is not positive/)).toBeInTheDocument();
    expect(screen.getByText('Leverage on BYBIT_FUTURE_BTC_USDT changes from 10x to 5x before any order.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold to open' })).toBeEnabled();
  });

  it('a lost acceptance has no known result: nothing is retried, it is looked up by its id instead', async () => {
    servePreviews(fundingPreview());
    let posts = 0;
    const lookups: string[] = [];
    server.use(http.post('/api/funding/intents', () => {
      posts += 1;
      return HttpResponse.error();
    }), http.get('/api/funding/intents/:id', ({ params }) => {
      lookups.push(String(params.id));
      return HttpResponse.json({ ok: false, error: { category: 'validation', label: 'intent-unknown', message: 'no intent', retryable: false },
        lateAcceptance: { possible: true, until: fundingPreview().expiresAt } }, { status: 404 });
    }));
    renderForm();
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByRole('region', { name: 'Preview' });
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Hold to open' }));
    expect(await screen.findByText(/no known result yet/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 300));
    expect(posts).toBe(1);
    expect(lookups[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('another pair\'s intent with no known result blocks a new open here too', async () => {
    seedSubmission('intent-elsewhere', 'other-pair');
    server.use(http.get('/api/funding/intents/:id', () => HttpResponse.json({ ok: false,
      error: { category: 'validation', label: 'intent-unknown', message: 'no intent', retryable: false } }, { status: 404 })));
    renderForm();
    expect(await screen.findByText(/Intent intent-elsewhere has no known result yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview' })).toBeDisabled();
  });

  it('a new history snapshot re-previews against it and keeps what was typed', async () => {
    const bodies = servePreviews(fundingPreview());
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
    rerender(ui('snap-2'));
    expect(screen.getByRole('button', { name: 'Hold to open' })).toBeDisabled();
    expect(screen.getByLabelText('Capital (USDT)')).toHaveValue('525');
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1].snapshotId).toBe('snap-2');
  });

  it('a leg without a proven CrossEx symbol offers no form at all', () => {
    renderForm({ row: boardRow('BTC', 'BINANCE BTCUSDC', 'BYBIT BTCUSDT', 2, '0.2', {
      short: { venue: 'BINANCE', contractId: 'BTCUSDC', symbol: null, diagnostics: legDiagnostics() } }) });
    expect(screen.queryByRole('button', { name: 'Preview' })).not.toBeInTheDocument();
    expect(screen.getByText(/no proven CrossEx symbol/)).toBeInTheDocument();
  });
});
