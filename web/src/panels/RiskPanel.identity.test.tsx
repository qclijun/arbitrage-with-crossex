import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDENTITY_REREAD_MS, RiskPanel } from './RiskPanel';
import { TrackedAddressProvider } from './trackedAddress';
import { STRATEGY_STORAGE_KEY } from './HomeControls';
import { env, server } from '../test/server';

const address = '0x' + '1'.repeat(40);
const scope = { address, credentialId: 'process-a', accountId: 0, pool: 'account' };
let accountFails = false, credentialsFail = false, margin = '100', im = '100', userId = 'gate-1';
const failure = () => HttpResponse.json({ ok: false, error: { category: 'network', message: 'offline' } }, { status: 502 });
const response = (data: unknown) => HttpResponse.json(env(data, { observedAt: Date.now(), credentialId: scope.credentialId, coverageComplete: true }));
let client: QueryClient;
const check = (id: string) => Array.from(document.querySelectorAll('details')).find(d => d.querySelector('summary')?.textContent?.includes(id))!;
afterEach(() => { vi.restoreAllMocks(); client?.clear(); });
beforeEach(() => {
  accountFails = false; credentialsFail = false; margin = '100'; im = '100'; userId = 'gate-1'; scope.credentialId = 'process-a';
  localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address, walletUpgraded: true }));
  server.use(
    http.get('/api/credentials', () => credentialsFail ? failure() : response({ configured: true, identity: scope.credentialId })),
    http.get('/api/account', () => accountFails ? failure() : response({ userId, marginBalance: margin, initialMargin: im, maintenanceMargin: '60', assets: [] })),
    http.get('/api/positions', () => response({ positions: [], exposure: [] })),
    http.get('/api/account/interest', () => response({ buckets: [] })),
    http.get('/api/boros/collateral', () => response({ address, accountId: 0, observedAt: Date.now(), stale: false, tokens: [] })),
    http.get('/api/boros/margin/:address', () => response({ borosMargin: [] })),
    http.get('/api/risk/evidence', () => response({ scope, metrics: {}, baseline: null })),
    http.get('/api/orders/open', () => response([])), http.get('/api/deals', () => response([])), http.get('/api/alerts', () => response([])),
    http.get('/api/health', () => response({ status: 'ok' })), http.get('/api/slices', () => response({ slices: [], contracts: [] })),
  );
});
function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  render(<QueryClientProvider client={client}><TrackedAddressProvider><RiskPanel /></TrackedAddressProvider></QueryClientProvider>);
}
describe('Risk identity across a server restart', () => {
  it('re-reads the new identity, retries a failed read and keeps CRITICAL until verified recovery', async () => {
    mount();
    await waitFor(() => expect(check('gate.im_coverage').querySelector('summary')).toHaveTextContent('CRITICAL'));
    // Restart: a new process identity, first seen on /positions while /account and /credentials fail.
    scope.credentialId = 'process-b'; accountFails = true; credentialsFail = true;
    await client.refetchQueries({ queryKey: ['positions'] });
    await waitFor(() => expect(client.getQueryState(['credentials'])?.error).toBeTruthy());
    credentialsFail = false;
    const real = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => real() + IDENTITY_REREAD_MS + 1_000);
    await client.refetchQueries({ queryKey: ['positions'] });
    await waitFor(() => expect(check('data.age_seconds')).not.toHaveTextContent('Account identity not verified'));
    expect(check('gate.im_coverage').querySelector('summary')).toHaveTextContent('CRITICAL');
    expect(check('gate.im_coverage')).toHaveTextContent('Previous CRITICAL cannot be verified');
    accountFails = false; margin = '200';
    await client.refetchQueries({ queryKey: ['account'], exact: true });
    await waitFor(() => expect(check('gate.im_coverage').querySelector('summary')).toHaveTextContent('OK'));
  });
  it('keeps CRITICAL when any refetch brings the new identity, and clears it once a different Gate user is proven', async () => {
    mount();
    await waitFor(() => expect(check('gate.im_coverage').querySelector('summary')).toHaveTextContent('CRITICAL'));
    // Header refresh after a restart: every query refetches at once, the panel never saw a mismatch.
    scope.credentialId = 'process-b'; accountFails = true;
    await client.invalidateQueries();
    await waitFor(() => expect(check('data.age_seconds')).not.toHaveTextContent('Account identity not verified'));
    expect(check('gate.im_coverage')).toHaveTextContent('Previous CRITICAL cannot be verified');
    // A different Gate account is proven while the ratio stays unverifiable: the old severity is not inherited.
    accountFails = false; userId = 'gate-2'; im = '0';
    await client.refetchQueries({ queryKey: ['account'], exact: true });
    await waitFor(() => expect(check('gate.im_coverage').querySelector('summary')).toHaveTextContent('UNKNOWN'));
    expect(check('gate.im_coverage')).not.toHaveTextContent('Previous CRITICAL cannot be verified');
  });
  it('keeps CRITICAL when the new identity reads the same Gate user and the metric stays unverifiable', async () => {
    mount();
    await waitFor(() => expect(check('gate.im_coverage').querySelector('summary')).toHaveTextContent('CRITICAL'));
    scope.credentialId = 'process-b'; im = '0';
    await client.invalidateQueries();
    // Wait for the process-b /account read itself, not only /positions.
    await waitFor(() => expect(check('gate.im_coverage')).toHaveTextContent('Verified zero margin'));
    expect(check('gate.im_coverage')).toHaveTextContent('Previous CRITICAL cannot be verified');
  });
});
