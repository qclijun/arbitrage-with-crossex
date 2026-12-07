import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ActionInput, AssetGroup, DealRequest, PreviewResponse } from '../../api/types';
import type { SlicesResponse } from '../../lib/fundingApplicability';
import { ADDRESS, NOW, PX, cardsTitled, expand, groupOf, listMarkets, showPairs, textOf } from '../../test/assetCardBooks';
import { baseHandlers, ETH_GATE, previewFor, symbolHandlers, TWAP_OFF } from '../../test/fixtures';
import { env, server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { STRATEGY_STORAGE_KEY } from '../HomeControls';
import { AssetCard } from './AssetCard';
import { deriveAsset } from './assetModel';

const slice = (id: string, qty: string, reducible = qty): SlicesResponse['slices'][number] => ({
  id, kind: 'funding-two-leg', source: null, createdAt: 0,
  legs: [
    { leg: 'long', account: 'crossex', contract: 'GATE_FUTURE_ETH_USDT', side: 'long', unit: 'ETH', qty },
    { leg: 'short', account: 'crossex', contract: 'HYPERLIQUID_FUTURE_ETH_USDT', side: 'short', unit: 'ETH', qty },
  ],
  reducible: { long: { qty, reserved: '0', reducible }, short: { qty, reserved: '0', reducible } },
});

function renderCard(group: AssetGroup, slices: SlicesResponse['slices'] | null) {
  return renderWithClient(
    <AssetCard
      group={group}
      derived={deriveAsset(group, {}, 0, NOW, undefined, null, slices)}
      sinceSec={0}
      windowPending={false}
      storedSinceSec={undefined}
      defaultSinceSec={null}
      backfilling={false}
      supportedCoins={['ETH']}
      onChangeSince={() => {}}
      exclusions={{}}
      onExclude={() => {}}
    />,
  );
}

function spies() {
  const posted: DealRequest[] = [];
  const seen: ActionInput[][] = [];
  server.use(
    ...baseHandlers(),
    // The 1.8.0 close form waits for each leg's lot size.
    ...symbolHandlers([ETH_GATE, { ...ETH_GATE, symbol: 'HYPERLIQUID_FUTURE_ETH_USDT', exchange: 'HYPERLIQUID' }]),
    http.get('/api/positions', () => HttpResponse.json({ positions: [] })),
    http.post('/api/preview', async ({ request }) => {
      const { actions } = (await request.json()) as { actions: ActionInput[] };
      seen.push(actions);
      return HttpResponse.json(env<PreviewResponse>({
        previews: actions.map((a) => previewFor(a, { side: 'SELL', type: 'LIMIT', tif: 'IOC', reduceOnly: true, qty: '0.4', price: String(PX), estNotional: PX, closing: { positionQty: '1', upnl: '0', mark: PX } })),
        twapDefault: TWAP_OFF,
        makerLeg: { auto: 'a', why: 'fees' },
      }));
    }),
    http.post('/api/deals', async ({ request }) => {
      posted.push((await request.json()) as DealRequest);
      return HttpResponse.json(env({ id: 'd-slice' }), { status: 202 });
    }),
  );
  return { posted, seen };
}

beforeEach(() => {
  localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ADDRESS }));
  listMarkets([]);
});

const BOOK = ['G L 1', 'H S 1'];

describe('a slice-owned unit on the Positions card', () => {
  it('floats by design: no Boros-missing chip or open offer', async () => {
    spies();
    const user = userEvent.setup();
    renderCard(groupOf(BOOK), [slice('claim:a', '0.6'), slice('fs-b', '0.4')]);
    await showPairs(user);
    const [card] = await waitFor(() => { const c = cardsTitled(/Floating spread/); expect(c).toHaveLength(1); return c; });
    expect(textOf(card)).not.toMatch(/Boros positions? missing/);
    expect(within(card).queryByRole('button', { name: 'Open both Boros positions' })).toBeNull();
  });

  it('closes one chosen slice, reduce-only, capped at its reducible', async () => {
    const { posted, seen } = spies();
    const user = userEvent.setup();
    renderCard(groupOf(BOOK), [slice('claim:a', '0.6'), slice('fs-b', '0.6', '0.4')]);
    await showPairs(user);
    const [card] = await waitFor(() => { const c = cardsTitled(/Floating spread/); expect(c).toHaveLength(1); return c; });
    await expand(user, card);
    await user.click(within(card).getByRole('button', { name: 'Close perps' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('button', { name: /Close both/ })).toBeNull();
    await user.selectOptions(within(dialog).getByRole('combobox'), 'fs-b');
    await waitFor(() => expect(seen.length).toBeGreaterThan(0), { timeout: 4000 });
    expect(seen.at(-1)!.map((a) => (a.kind === 'close-position' ? a.qty : null))).toEqual(['0.4', '0.4']);
    const btn = within(dialog).getByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(posted).toHaveLength(1), { timeout: 4000 });
    expect(posted[0]).toMatchObject({ purpose: 'reduce', slice: { id: 'fs-b' } });
  });

  it('an unreadable ledger says ownership is unknown and withholds perp closes', async () => {
    spies();
    const user = userEvent.setup();
    renderCard(groupOf(BOOK), null);
    await showPairs(user);
    expect(await screen.findByText('Ownership unknown')).toBeInTheDocument();
    for (const b of screen.getAllByRole('button', { name: 'Close perps' })) expect(b).toBeDisabled();
  });
});
