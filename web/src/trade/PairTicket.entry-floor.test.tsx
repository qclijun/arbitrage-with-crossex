import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { expect, it } from 'vitest';
import type { ActionInput, DealRequest, FillEstimate, PreviewResult, SymbolRule } from '../api/types';
import { baseHandlers, ETH_GATE, previewFor, symbolHandlers, TWAP_OFF } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { PairTicket } from './PairTicket';
import { useTradeFlow } from './TradeFlow';

const OKX: SymbolRule = { ...ETH_GATE, symbol: 'OKX_FUTURE_ETH_USDT', exchange: 'OKX', contractSize: '0.1' };
const BOROS = { base: 'ETH', venues: ['GATE', 'OKX'] };
function Harness({ fourLeg = true }: { fourLeg?: boolean }) {
  const flow = useTradeFlow();
  return <><button onClick={() => flow.prefillPair({ base: 'ETH', longVenue: 'GATE', shortVenue: 'OKX', notionalUsd: 1000, mode: 'maker', ...(fourLeg ? { strategy: 'four-leg' as const } : {}), boros: BOROS })}>Arm four legs</button><PairTicket /></>;
}

function serve(options: { source?: FillEstimate['source']; partialDepth?: boolean; estimateQty?: string; sellMaker?: boolean; loseResponse?: boolean; missingMakerBook?: boolean; missingHedgeEstimate?: boolean; hedgeQuote?: string } = {}) {
  const state = { maker: 100, hedge: 125, requests: [] as DealRequest[] };
  const okx = options.hedgeQuote ? { ...OKX, symbol: `OKX_FUTURE_ETH_${options.hedgeQuote}`, quote: options.hedgeQuote } : OKX;
  server.use(...baseHandlers(), ...symbolHandlers([ETH_GATE, okx]),
    http.get('/api/books/:symbol', ({ params }) => HttpResponse.json(env({ symbol: params.symbol, bestBid: state.maker, bestAsk: state.maker + 1, mid: state.maker + 0.5 }))),
    http.post('/api/preview', async ({ request }) => {
      const { actions } = await request.json() as { actions: ActionInput[] };
      // 1.8.0 picks the maker leg on the server: Gate's dear maker fee puts it on OKX.
      return HttpResponse.json(env({ makerLeg: { auto: options.sellMaker ? 'b' : 'a', why: 'fees' }, twapDefault: TWAP_OFF, previews: actions.map((a, index): PreviewResult => {
        const venue = a.symbol.split('_')[0];
        const makerRate = options.sellMaker && venue === 'GATE' ? 0.002 : 0.0001;
        const fees = { makerRate, takerRate: 0.0005, specialOverride: false, quote: 'USDT', est: { maker: 0.1 } };
        return previewFor(a, {
          index, qty: '0.40', estNotional: 40, fees,
          ...(a.kind === 'open-limit'
            ? { price: a.price || String(state.maker), ...(options.missingMakerBook ? {} : { restEstimate: { bestBid: options.sellMaker ? state.maker - 1 : state.maker, bestAsk: options.sellMaker ? state.maker : state.maker + 1, mid: state.maker } }) }
            : options.missingHedgeEstimate ? {} : { fillEstimate: { qty: options.estimateQty ?? '0.4', avgPrice: state.hedge, worstPrice: state.hedge, midPrice: state.maker, slippagePct: 0, source: options.source ?? 'venue-orderbook', confidence: 'high', venue, partialDepth: options.partialDepth } }),
        });
      }) }));
    }),
    http.post('/api/deals', async ({ request }) => {
      state.requests.push(await request.json() as DealRequest);
      return options.loseResponse ? HttpResponse.json({ ok: false, error: { category: 'network', message: 'lost response', retryable: true } }, { status: 500 })
        : HttpResponse.json(env({ id: state.requests.at(-1)!.id }), { status: 202 });
    }),
  );
  return state;
}

/** 1.8.0 moved the maker price into the Order settings fold as "Limit price". */
function makerPrice(): HTMLInputElement {
  const fold = screen.getByRole('button', { name: /Order settings/ });
  if (fold.getAttribute('aria-expanded') !== 'true') fireEvent.click(fold);
  return screen.getByLabelText('Limit price') as HTMLInputElement;
}
const shownPrice = () => Number(makerPrice().value.replace(/,/g, ''));

async function arm(expected = '100') {
  await userEvent.click(screen.getByRole('button', { name: 'Arm four legs' }));
  await waitFor(() => expect(shownPrice()).toBe(Number(expected)), { timeout: 4000 });
  return await screen.findByLabelText('Entry spread floor (bp)');
}

async function confirm() {
  const button = screen.getByRole('button', { name: 'Execute pair' });
  await waitFor(() => expect(button).toBeEnabled(), { timeout: 4000 });
  fireEvent.pointerDown(button);
}

it('shows a native-coin quantity VWAP spread and sends its minus-2 bp floor for the Boros maker', async () => {
  const state = serve();
  renderWithClient(<Harness />);
  const floor = await arm();
  await waitFor(() => expect(floor).toHaveValue('1998'));
  expect(await screen.findByText('2000 bp')).toBeInTheDocument();
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(1), { timeout: 2500 });
  expect(state.requests[0]).toMatchObject({ purpose: 'boros-strategy', execution: 'maker', entryFloorBp: '1998' });
});

it.each([null, '-.5'])('recovers a confirmed floor %s and ID after a lost response and remount', async (manualFloor) => {
  const state = serve({ loseResponse: true });
  const first = renderWithClient(<Harness />);
  const floor = await arm();
  if (manualFloor !== null) fireEvent.change(floor, { target: { value: manualFloor } });
  const confirmedFloor = manualFloor === null ? '1998' : '-0.5';
  await waitFor(() => expect(floor).toHaveValue(manualFloor ?? confirmedFloor));
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(1), { timeout: 2500 });
  await screen.findByText('lost response');
  first.unmount();
  first.queryClient.clear();
  state.maker = 101;
  state.hedge = 126;
  renderWithClient(<Harness />);
  await userEvent.click(screen.getByRole('button', { name: 'Arm four legs' }));
  const recovered = await screen.findByLabelText('Entry spread floor (bp)');
  await waitFor(() => expect(recovered).toHaveValue(confirmedFloor));
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(2), { timeout: 2500 });
  expect(state.requests[1]).toMatchObject({ id: state.requests[0].id, entryFloorBp: confirmedFloor });
});

// These three-confirm scenarios use real 800ms holds and preview debounces.
// Give the full-suite scheduler room without extending individual wait bounds.
it.each([false, true])('starts a fresh stage after a newer manual floor succeeds without reviving an older lost response (repeat old floor: %s)', async (repeatOldFloor) => {
  const options = { loseResponse: true };
  const state = serve(options);
  const first = renderWithClient(<Harness />);
  const floor = await arm();
  fireEvent.change(floor, { target: { value: '-.5' } });
  await confirm();
  await screen.findByText('lost response');
  fireEvent.change(floor, { target: { value: '5' } });
  options.loseResponse = false;
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(2), { timeout: 2500 });
  expect(state.requests[1]).toMatchObject({ entryFloorBp: '5' });
  expect(state.requests[1].id).not.toBe(state.requests[0].id);
  // 1.8.0 swaps the form for the run once sent; a fresh ticket starts a fresh stage.
  first.unmount();
  first.queryClient.clear();
  renderWithClient(<Harness />);
  const fresh = await arm();
  await waitFor(() => expect(fresh).toHaveValue('1998'));
  if (repeatOldFloor) fireEvent.change(fresh, { target: { value: '-.5' } });
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(3), { timeout: 2500 });
  expect(state.requests[2].entryFloorBp).toBe(repeatOldFloor ? '-0.5' : '1998');
  expect(state.requests[2].id).not.toBe(state.requests[0].id);
  expect(state.requests[2].id).not.toBe(state.requests[1].id);
}, 10_000);

it('uses a new ID after remount when an automatic floor lost its response before a manual floor succeeded', async () => {
  const options = { loseResponse: true };
  const state = serve(options);
  const first = renderWithClient(<Harness />);
  const floor = await arm();
  await waitFor(() => expect(floor).toHaveValue('1998'));
  await confirm();
  await screen.findByText('lost response');
  fireEvent.change(floor, { target: { value: '5' } });
  options.loseResponse = false;
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(2), { timeout: 2500 });
  first.unmount();
  first.queryClient.clear();
  renderWithClient(<Harness />);
  const freshFloor = await arm();
  await waitFor(() => expect(freshFloor).toHaveValue('1998'));
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(3), { timeout: 2500 });
  expect(state.requests[2].entryFloorBp).toBe('1998');
  expect(state.requests[2].id).not.toBe(state.requests[0].id);
  expect(state.requests[2].id).not.toBe(state.requests[1].id);
}, 10_000);

it.each([
  { source: 'reference+spread' as const },
  { source: 'mark' as const },
  { partialDepth: true },
  { estimateQty: '0.5' },
  { missingHedgeEstimate: true },
  { hedgeQuote: 'BTC' },
])('shows UNKNOWN without inventing a default for an unreliable hedge %j, while allowing an explicit zero floor', async (options) => {
  const state = serve(options);
  renderWithClient(<Harness />);
  const floor = await arm();
  expect(floor).toHaveValue('');
  expect(screen.getByText('UNKNOWN')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Execute pair' })).toBeDisabled();
  fireEvent.change(floor, { target: { value: '0' } });
  expect(screen.getByText(/entry spread is UNKNOWN/)).toBeInTheDocument();
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(1), { timeout: 2500 });
  expect(state.requests[0].entryFloorBp).toBe('0');
});

it('uses the SELL maker sign and a pinned intent price, and accepts a negative edited floor', async () => {
  const state = serve({ sellMaker: true });
  renderWithClient(<Harness />);
  const floor = await arm();
  await waitFor(() => expect(floor).toHaveValue('-2002'));
  expect(screen.getByText('-2000 bp')).toBeInTheDocument();
  fireEvent.change(makerPrice(), { target: { value: '130' } });
  await waitFor(() => expect(floor).toHaveValue('398'), { timeout: 4000 });
  fireEvent.change(floor, { target: { value: '-.5' } });
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(1), { timeout: 2500 });
  expect(state.requests[0]).toMatchObject({ b: { side: 'SELL' }, price: '130', pricePolicy: 'fixed', entryFloorBp: '-0.5' });
});

it('freezes an automatic default across quote polling, lost-response retry, and remount', async () => {
  const state = serve({ loseResponse: true });
  const first = renderWithClient(<Harness />);
  const floor = await arm();
  await waitFor(() => expect(floor).toHaveValue('1998'));
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(1), { timeout: 2500 });
  await screen.findByText('lost response');
  state.maker = 100.01;
  state.hedge = 100;
  await first.queryClient.invalidateQueries({ queryKey: ['preview', 'ticket-pair'] });
  await waitFor(() => expect(shownPrice()).toBe(Number('100.01')));
  expect(floor).toHaveValue('1998');
  expect(await screen.findByText(/current entry spread is below the floor/)).toBeInTheDocument();
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(2), { timeout: 2500 });
  expect(state.requests[1]).toMatchObject({ id: state.requests[0].id, entryFloorBp: '1998' });
  await screen.findByText('lost response');
  first.unmount();
  first.queryClient.clear();
  renderWithClient(<Harness />);
  await userEvent.click(screen.getByRole('button', { name: 'Arm four legs' }));
  await waitFor(() => expect(screen.getByLabelText('Entry spread floor (bp)')).toHaveValue('1998'));
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(3), { timeout: 2500 });
  expect(state.requests[2]).toMatchObject({ id: state.requests[0].id, entryFloorBp: '1998' });
}, 10_000);

it('cancels a hold when the floor changes and gives an edited retry a fresh ID', async () => {
  const state = serve({ loseResponse: true });
  renderWithClient(<Harness />);
  const floor = await arm();
  await confirm();
  fireEvent.change(floor, { target: { value: '0' } });
  await new Promise((resolve) => setTimeout(resolve, 900));
  expect(state.requests).toHaveLength(0);
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(1), { timeout: 2500 });
  await screen.findByText('lost response');
  fireEvent.change(floor, { target: { value: '-1' } });
  await confirm();
  await waitFor(() => expect(state.requests).toHaveLength(2), { timeout: 2500 });
  expect(state.requests[1].id).not.toBe(state.requests[0].id);
  expect(state.requests[1].entryFloorBp).toBe('-1');
});

it('keeps automatic maker reference-price fallback UNKNOWN, but can price an explicit pinned intent', async () => {
  serve({ missingMakerBook: true });
  renderWithClient(<Harness />);
  const floor = await arm();
  expect(floor).toHaveValue('');
  expect(screen.getByText('UNKNOWN')).toBeInTheDocument();
  fireEvent.change(makerPrice(), { target: { value: '99' } });
  await waitFor(() => expect(floor).toHaveValue('2078'), { timeout: 4000 });
  expect(await screen.findByText('2080 bp')).toBeInTheDocument();
});

it('uses the agreed stablecoin parity for a USDT/USDC pair without treating contract size as a price multiplier', async () => {
  serve({ hedgeQuote: 'USDC' });
  renderWithClient(<Harness />);
  const floor = await arm();
  await waitFor(() => expect(floor).toHaveValue('1998'));
  expect(await screen.findByText('2000 bp')).toBeInTheDocument();
});

it('prices a non-four-leg Boros prefill at the best price, as the 1.8.0 re-peg default rests there', async () => {
  serve();
  renderWithClient(<Harness fourLeg={false} />);
  const floor = await arm('100');
  await waitFor(() => expect(floor).toHaveValue('1998'));
  expect(await screen.findByText('2000 bp')).toBeInTheDocument();
});
