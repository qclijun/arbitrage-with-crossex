/**
 * The venue cards on the Risk page: each venue's balance, then IM used and
 * MM used for every account in it — the same figures, from the same view, as
 * the Accounts card.
 */
import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import type { AssetBorosMargin } from '../../api/types';
import { accountBodies, baseHandlers } from '../../test/fixtures';
import { env, server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { STRATEGY_STORAGE_KEY } from '../HomeControls';
import { VenueRiskCards } from './VenueRiskCards';

const ROOT = '0x1111111111111111111111111111111111111111';

const eth: AssetBorosMargin = {
  tokenId: 2,
  collateral: 'ETH',
  isCross: true,
  healthFactor: 2,
  availableToken: 4.81,
  equityToken: 12.58,
  availableUsd: 13_081.6,
  equityUsd: 34_239.01,
  maintMarginUsd: 14_601.18,
};

const btc: AssetBorosMargin = {
  tokenId: 1,
  collateral: 'BTC',
  isCross: true,
  healthFactor: 1.2,
  availableToken: 0.00141,
  equityToken: 0.00233,
  availableUsd: 91.48,
  equityUsd: 150.85,
  maintMarginUsd: 40.73,
};

function serve(borosMargin: AssetBorosMargin[] | null) {
  localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ROOT, walletUpgraded: true }));
  server.use(
    ...baseHandlers(),
    http.get('/api/account', () => HttpResponse.json(env(accountBodies.accountA))),
    http.get('/api/boros/margin/:address', () =>
      borosMargin === null ? new Promise(() => {}) : HttpResponse.json(env({ borosMargin })),
    ),
  );
}

afterEach(() => localStorage.clear());

describe('VenueRiskCards', () => {
  it('reads each venue balance and its IM / MM used from the Accounts view', async () => {
    serve([eth]);
    renderWithClient(<VenueRiskCards />);
    // Gate: free 5,000 − 800; 800 / 5,000 = 16% initial, 80 / 5,000 = 2% maintenance.
    const gate = await screen.findByRole('region', { name: 'Gate CrossEx' });
    expect(within(gate).getByText('Available / Balance')).toBeInTheDocument();
    expect(gate).toHaveTextContent('$4,200.00 / $5,000.00');
    expect(gate).toHaveTextContent('IM used16%');
    expect(gate).toHaveTextContent('MM used2%');

    // Boros reads in its own coin first, dollars under it.
    // (34,239.01 − 13,081.60) / 34,239.01 = 62% held; 14,601.18 / 34,239.01 = 43%.
    const boros = await screen.findByRole('region', { name: 'Boros' });
    expect(boros).toHaveTextContent('4.81 ETH / 12.58 ETH');
    expect(boros).toHaveTextContent('$13,081.60 / $34,239.01');
    expect(boros).toHaveTextContent('IM used62%');
    expect(boros).toHaveTextContent('MM used43%');
    // The only Boros account needs no name of its own.
    expect(boros).not.toHaveTextContent('ETH cross');
  });

  it('names every account once a venue holds more than one', async () => {
    serve([eth, btc]);
    renderWithClient(<VenueRiskCards />);
    const boros = await screen.findByRole('region', { name: 'Boros' });
    expect(await within(boros).findByText('ETH cross')).toBeInTheDocument();
    expect(within(boros).getByText('BTC cross')).toBeInTheDocument();
    expect(within(boros).getByText('2 accounts')).toBeInTheDocument();
    // Each account keeps its own money: no venue total can hide one pool.
    expect(boros).toHaveTextContent('0.00141 BTC / 0.00233 BTC');
    expect(boros).toHaveTextContent('$91.48 / $150.85');
    expect(boros).toHaveTextContent('IM used62%');
    expect(boros).toHaveTextContent('IM used39%');
    expect(boros).toHaveTextContent('MM used27%');
  });

  it('says it is reading rather than inventing a zero before a venue has answered', async () => {
    serve(null);
    renderWithClient(<VenueRiskCards />);
    const gate = screen.getByRole('region', { name: 'Gate CrossEx' });
    const boros = screen.getByRole('region', { name: 'Boros' });
    // Gate answers on its own; the Boros read is still in flight.
    expect(await within(gate).findByText(/\$4,200\.00/)).toBeInTheDocument();
    expect(within(boros).getByText('Reading')).toBeInTheDocument();
    // No invented zero for a venue that has not answered.
    expect(boros).not.toHaveTextContent('$');
  });
});
