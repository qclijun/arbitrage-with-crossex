import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RiskPanel } from './RiskPanel';
import { TrackedAddressProvider } from './trackedAddress';
import { STRATEGY_STORAGE_KEY } from './HomeControls';
import { env, server } from '../test/server';

const address = '0x' + '1'.repeat(40);
const scope = { address, credentialId: 'funding-fixture', accountId: 0, pool: 'account' };
const response = (data: unknown) => HttpResponse.json(env(data, { observedAt: Date.now(), credentialId: scope.credentialId, coverageComplete: true }));
let client: QueryClient;
function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  render(<QueryClientProvider client={client}><TrackedAddressProvider><RiskPanel /></TrackedAddressProvider></QueryClientProvider>);
}
const check = (id: string) => Array.from(document.querySelectorAll('details')).find(d => d.querySelector('summary')?.textContent?.includes(id))!;
afterEach(() => client?.clear());
beforeEach(() => {
  localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address, walletUpgraded: true }));
  server.use(
    http.get('/api/credentials', () => response({ configured: true, identity: scope.credentialId })),
    http.get('/api/account', () => response({ marginBalance: '200', initialMargin: '100', maintenanceMargin: '60', assets: [] })),
    http.get('/api/account/interest', () => response({ buckets: [] })),
    http.get('/api/boros/collateral', () => response({ address, accountId: 0, observedAt: Date.now(), stale: false, tokens: [] })),
    http.get('/api/boros/margin/:address', () => response({ borosMargin: [] })),
    http.get('/api/risk/evidence', () => response({ scope, metrics: {}, baseline: null })),
    http.get('/api/orders/open', () => response([])), http.get('/api/deals', () => response([])), http.get('/api/alerts', () => response([])),
    http.get('/api/health', () => response({ status: 'ok' })),
  );
});
describe('Risk floating evidence explanation', () => {
  it('refreshes aged floating evidence and renders the same verified .5 ETH exemption as the report', async () => {
    const symbols = ['HYPERLIQUID_FUTURE_ETH_USDC', 'BYBIT_FUTURE_ETH_USDT'];
    let reads = 0;
    server.use(
      http.get('/api/positions', () => response({ positions: symbols.map((symbol, i) => ({ symbol, positionQty: i ? '0.5' : '-0.5', markPrice: '3000', upnl: '0' })), exposure: [{ base: 'ETH', legs: symbols.map((symbol, i) => ({ symbol, exchange: i ? 'BYBIT' : 'HYPERLIQUID', quote: i ? 'USDT' : 'USDC', side: i ? 'LONG' : 'SHORT', qty: .5, value: 1500 })) }] })),
      http.get('/api/asset-view/:address', () => response({ assets: [], warnings: [], coverage: { borosPositionsComplete: true, borosTxnsComplete: true, backfilling: false }, risk: { version: 2, address, accountId: 0, observedAt: Date.now(), stale: false, positionsComplete: true, positions: [], settlements: { pools: [], complete: true, fromSec: Date.now() / 1000 - 86400, throughSec: Date.now() / 1000, reason: 'complete ledger' } } })),
      http.get('/api/slices', () => HttpResponse.json(env({ slices: [{ id: 'F', kind: 'funding-two-leg', legs: symbols.map((contract, i) => ({ contract, side: i ? 'long' : 'short', qty: '0.5' })) }], contracts: symbols.map((contract, i) => ({ contract, actual: i ? '0.5' : '-0.5', status: 'reconciled', unknown: false })) }, { observedAt: Date.now() - (reads++ ? 0 : 20000), credentialId: scope.credentialId, coverageComplete: true }))),
    );
    mount();
    await waitFor(() => expect(screen.getByLabelText('Funding applicability evidence')).toHaveTextContent('Verified floating quantity'));
    expect(screen.getByLabelText('Funding applicability evidence')).toHaveTextContent('0.5');
    expect(check('hedge.hl_size_gap_eth').querySelector('summary')).toHaveTextContent('OK');
    expect(reads).toBe(2);
  });
});
