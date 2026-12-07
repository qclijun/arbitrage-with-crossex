import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { baseHandlers, makeDealView, previewFor } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import type { ActionInput } from '../api/types';
import { RunModal } from './RunPanel';
import { TradeFlowProvider } from './TradeFlow';

beforeEach(() => server.use(
  http.get('/api/books/:symbol', ({ params }) => HttpResponse.json(env({ symbol: String(params.symbol), bestBid: 2499, bestAsk: 2501, mid: 2500 }))),
  http.post('/api/preview', async ({ request }) => {
    const { actions } = await request.json() as { actions: ActionInput[] };
    return HttpResponse.json(env({ previews: actions.map((action, index) => previewFor(action, { index })) }));
  }),
));

it.each([['-5', '-5'], ['+1', '1'], ['.5', '0.5'], ['1.', '1']])('shows spread evidence and submits canonical floor edit %s', async (input, expected) => {
  const view = makeDealView();
  Object.assign(view.pair, { entryFloorBp: '0', reportJson: JSON.stringify({ aFilled: '1', bFilled: '1', unhedged: '0', reason: 'target reached', actualEntrySpreadBp: '12.5' }) });
  Object.assign(view, { entrySpread: { observedAt: 1, quantity: '1', spreadBp: '-5', pauseReason: '入场价差超出下限，暂停挂单', quoteFailure: null, floor: '0', mode: 'OPENING' } });
  let sent: unknown;
  server.use(
    http.get('/api/deals/:id', () => HttpResponse.json(env(view))),
    http.post('/api/deals/:id/entry-floor', async ({ request }) => { sent = await request.json(); return HttpResponse.json(env({ id: view.pair.id })); }),
    http.get('/api/deals', () => HttpResponse.json(env([view]))),
    ...baseHandlers(),
  );
  renderWithClient(<TradeFlowProvider><RunModal run={{ kind: 'deal', ids: [view.pair.id] }} onClose={() => {}} /></TradeFlowProvider>);
  const floor = await screen.findByRole('textbox', { name: 'Entry spread floor (bp)' });
  expect(floor).toHaveValue('0');
  expect(screen.getByText('-5 bp')).toBeInTheDocument();
  expect(screen.getByText('12.5 bp')).toBeInTheDocument();
  expect(screen.getByText('Entry spread below floor; quoting paused')).toBeInTheDocument();
  fireEvent.change(floor, { target: { value: 'NaN' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save floor' }));
  expect(await screen.findByText('Enter a decimal floor in bp')).toBeInTheDocument();
  expect(sent).toBeUndefined();
  fireEvent.change(floor, { target: { value: input } });
  fireEvent.click(screen.getByRole('button', { name: 'Save floor' }));
  await waitFor(() => expect(sent).toEqual({ entryFloorBp: expected }));
});

it('hides the whole entry spread section for a legacy null floor', async () => {
  const view = makeDealView();
  Object.assign(view.pair, { entryFloorBp: null });
  server.use(http.get('/api/deals/:id', () => HttpResponse.json(env(view))), ...baseHandlers());
  renderWithClient(<TradeFlowProvider><RunModal run={{ kind: 'deal', ids: [view.pair.id] }} onClose={() => {}} /></TradeFlowProvider>);
  await screen.findByRole('button', { name: 'Market order now' });
  expect(screen.queryByRole('textbox', { name: 'Entry spread floor (bp)' })).not.toBeInTheDocument();
});

it('shows the converting pause rather than claiming a maker is quoting', async () => {
  const view = makeDealView();
  Object.assign(view.pair, { mode: 'CONVERTING', entryFloorBp: '-5' });
  Object.assign(view, { entrySpread: { observedAt: 1, quantity: '0.1', spreadBp: '-6', pauseReason: '入场价差超出下限，暂停转 taker', quoteFailure: null, floor: '-5', mode: 'CONVERTING' } });
  server.use(http.get('/api/deals/:id', () => HttpResponse.json(env(view))), ...baseHandlers());
  renderWithClient(<TradeFlowProvider><RunModal run={{ kind: 'deal', ids: [view.pair.id] }} onClose={() => {}} /></TradeFlowProvider>);
  expect(await screen.findByText('Entry spread below floor; taker conversion paused')).toBeInTheDocument();
  expect(screen.getByText('-6 bp')).toBeInTheDocument();
});
