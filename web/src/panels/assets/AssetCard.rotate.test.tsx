import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetGroup } from '../../api/types';
import type { SlicesResponse } from '../../lib/fundingApplicability';
import { ADDRESS, NOW, cardsTitled, expand, groupOf, hedgedCards, listMarkets, showPairs } from '../../test/assetCardBooks';
import { baseHandlers, ETH_GATE, symbolHandlers } from '../../test/fixtures';
import { env, server } from '../../test/server';
import { STRATEGY_STORAGE_KEY } from '../HomeControls';
import { AssetCard } from './AssetCard';
import { deriveAsset } from './assetModel';

const slice = (id: string, qty: string, reducible = qty): SlicesResponse['slices'][number] => ({
  id,
  kind: 'funding-two-leg',
  source: null,
  createdAt: 0,
  legs: [
    { leg: 'long', account: 'crossex', contract: 'GATE_FUTURE_ETH_USDT', side: 'long', unit: 'ETH', qty },
    { leg: 'short', account: 'crossex', contract: 'HYPERLIQUID_FUTURE_ETH_USDT', side: 'short', unit: 'ETH', qty },
  ],
  reducible: { long: { qty, reserved: '0', reducible }, short: { qty, reserved: '0', reducible } },
});

function renderCard(group: AssetGroup, slices: SlicesResponse['slices'] | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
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
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ADDRESS }));
  listMarkets([]);
  server.use(
    ...baseHandlers(),
    ...symbolHandlers([ETH_GATE, { ...ETH_GATE, symbol: 'HYPERLIQUID_FUTURE_ETH_USDT', exchange: 'HYPERLIQUID' }]),
    http.get('/api/positions', () => HttpResponse.json({ positions: [] })),
    http.get('/api/funding/rotate/intents', () => HttpResponse.json(env([]))),
  );
});

describe('AssetCard single-leg rotate entry (Ticket 01)', () => {
  it('shows executable Rotate + Close perps on attributed floating cards without disturbing Boros Roll buttons', async () => {
    const user = userEvent.setup();
    const g = groupOf(['G L 1', 'H S 1', 'G LONG 0.5 O', 'H SHORT 0.5 O']);
    const future = Math.floor(Date.now() / 1000) + 10 * 86_400;
    g.borosOpen = g.borosOpen.map((b) => ({ ...b, maturity: future }));
    renderCard(g, [slice('fs-float', '0.5')]);
    await showPairs(user);

    // Floating perp-only unit (0.5 ETH attributed)
    const [floatCard] = await waitFor(() => {
      const c = cardsTitled(/Floating spread/);
      expect(c).toHaveLength(1);
      return c;
    });
    await expand(user, floatCard);
    expect(within(floatCard).getByRole('button', { name: 'Rotate' })).toBeEnabled();
    expect(within(floatCard).getByRole('button', { name: 'Close perps' })).toBeEnabled();

    // Hedged Boros card keeps its Roll over button untouched and has no Rotate button
    const [hedgedCard] = hedgedCards();
    await expand(user, hedgedCard);
    expect(within(hedgedCard).getByRole('button', { name: /^Roll over/ })).toBeInTheDocument();
    expect(within(hedgedCard).queryByRole('button', { name: 'Rotate' })).toBeNull();
  });

  it('shows non-executable guidance on unattributed economic pair cards (no Rotate button)', async () => {
    const user = userEvent.setup();
    // Same economic book (G L 1 + H S 1) with zero slice ownership
    renderCard(groupOf(['G L 1', 'H S 1']), []);
    await showPairs(user);

    const [unattributedCard] = await waitFor(() => {
      const c = cardsTitled(/Gate/);
      expect(c.length).toBeGreaterThanOrEqual(1);
      return c;
    });
    await expand(user, unattributedCard);
    expect(within(unattributedCard).queryByRole('button', { name: 'Rotate' })).toBeNull();
    expect(within(unattributedCard).getByText(/Unattributed economic pairs cannot be rotated directly/)).toBeInTheDocument();
    expect(within(unattributedCard).getByRole('button', { name: 'Close perps' })).toBeEnabled();
  });

  it('shows Ownership unknown and withholds Rotate & Close perps when slice ledger is unreadable', async () => {
    const user = userEvent.setup();
    renderCard(groupOf(['G L 1', 'H S 1']), null);
    await showPairs(user);
    expect(await screen.findByText('Ownership unknown')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rotate' })).toBeNull();
    for (const btn of screen.getAllByRole('button', { name: 'Close perps' })) expect(btn).toBeDisabled();
  });

  it('requires selecting one slice on multi-slice floating cards before loading recommendations', async () => {
    const recCalls: string[] = [];
    server.use(
      http.get('/api/funding/rotate/recommendations', ({ request }) => {
        const sliceId = new URL(request.url).searchParams.get('sliceId') ?? '';
        recCalls.push(sliceId);
        return HttpResponse.json(env({
          fromSliceId: sliceId,
          underlying: 'ETH',
          maxRotatableQty: '0.35',
          sourceSlice: {
            shortContract: 'HYPERLIQUID_FUTURE_ETH_USDT',
            longContract: 'GATE_FUTURE_ETH_USDT',
            shortQty: '0.4',
            longQty: '0.4',
            shortReducible: '0.35',
            longReducible: '0.4',
          },
          fullRotateNoticeKey: 'rotate.fullRotateHint',
          rows: [],
          stale: false,
        }));
      }),
    );

    const user = userEvent.setup();
    renderCard(groupOf(['G L 1', 'H S 1']), [
      slice('fs-a', '0.6', '0.6'),
      slice('fs-b', '0.4', '0.35'),
    ]);
    await showPairs(user);

    const [floatCard] = await waitFor(() => {
      const c = cardsTitled(/Floating spread/);
      expect(c).toHaveLength(1);
      return c;
    });
    await expand(user, floatCard);
    await user.click(within(floatCard).getByRole('button', { name: 'Rotate' }));

    const dialog = await screen.findByRole('dialog');
    expect(recCalls).toEqual([]);
    const picker = within(dialog).getByLabelText('Choose slice');
    await user.selectOptions(picker, 'fs-b');

    await waitFor(() => expect(recCalls).toEqual(['fs-b']));
    expect(await within(dialog).findByText(/Max rotatable 0.35 ETH \(short reducible 0.35, long reducible 0.4\)/)).toBeInTheDocument();
  });
});
