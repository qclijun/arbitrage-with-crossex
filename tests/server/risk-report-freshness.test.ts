import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { HOST } from './helpers/gate-nock';
import { buildRiskReportApp } from './helpers/risk-report-fixture';

let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); });

async function fixture() {
  const f = await buildRiskReportApp();
  app = f.app;
  const s = f.snapshots;
  const symbols = ['HYPERLIQUID_FUTURE_ETH_USDC', 'BYBIT_FUTURE_ETH_USDT'];
  s.asset.risk.positions = [];
  s.positions.positions = symbols.map((symbol, i) => ({ symbol, positionQty: i ? '0.5' : '-0.5', markPrice: '3000', upnl: '0' }));
  s.positions.exposure = [{ base: 'ETH', legs: symbols.map((symbol, i) => ({ symbol, exchange: i ? 'BYBIT' : 'HYPERLIQUID', quote: i ? 'USDT' : 'USDC', side: i ? 'LONG' : 'SHORT', qty: .5, value: 1500 })) }];
  s.slices = { slices: [{ id: 'F', kind: 'funding-two-leg', source: {}, createdAt: 1, reducible: {}, legs: symbols.map((contract, i) => ({ leg: i ? 'long' : 'short', account: 'crossex', contract, side: i ? 'long' : 'short', unit: 'base', qty: '0.5' })) }],
    contracts: s.positions.positions.map((p: any) => ({ contract: p.symbol, status: 'reconciled', unknown: false, actual: p.positionQty })) };
  return f;
}
const check = (r: any, id: string) => r.checks.find((c: any) => c.id === id);

describe('final Risk evidence freshness', () => {
  it('keeps failed final verification UNKNOWN, retaining prior CRITICAL and independent margin danger', async () => {
    const f = await fixture(), start = Date.now();
    f.onRead.supplement = () => { vi.mocked(Date.now).mockReturnValue(start + 20000); f.failed.add('slices'); };
    f.snapshots.account.marginBalance = '20';
    const r = (await app!.inject({ url: f.url, headers: HOST })).json().data;
    expect(check(r, 'hedge.hl_size_gap_eth').status).toBe('UNKNOWN');
    expect(r.collection.fundingApplicability).toBeNull();
    expect(r.collection.fundingEvidence.reasons).toContain('slices: read failed');
    expect(r.diagnostics.sources.supplement[0].durationMs).toBe(20000);
    expect(r.diagnostics.sources.slices).toHaveLength(2);
    const previous = { scope: r.scope, state: { 'hedge.hl_size_gap_eth': { status: 'CRITICAL', criticalMetrics: ['hedge.funding_unmatched'] } } };
    const held = (await app!.inject({ url: f.url + '&previous=' + encodeURIComponent(JSON.stringify(previous)), headers: HOST })).json().data;
    expect(check(held, 'hedge.hl_size_gap_eth').status).toBe('CRITICAL');
    expect(r.checks.some((c: any) => c.status === 'CRITICAL' && c.id.startsWith('gate.'))).toBe(true);
  });
  it('ends the final refresh after ten seconds without treating a hung source as a gap', async () => {
    const f = await fixture(), start = Date.now();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    f.onRead.supplement = () => { vi.mocked(Date.now).mockReturnValue(start + 20000); };
    let reads = 0, release: (() => void) | undefined;
    const started = new Promise<void>(resolve => {
      f.onRead.slices = () => {
        if (++reads === 2) { resolve(); return new Promise<void>(done => { release = done; }); }
      };
    });
    const pending = app!.inject({ url: f.url, headers: HOST });
    await started;
    await vi.advanceTimersByTimeAsync(10001);
    const r = (await pending).json().data;
    release?.();
    expect(check(r, 'hedge.hl_size_gap_eth').status).toBe('UNKNOWN');
    expect(r.diagnostics.sources.slices[1].result).toBe('timeout');
    expect(reads).toBe(2);
  });
  it('preserves .5 floating beside shared legacy HL and Binance Boros coverage after a slow read', async () => {
    const f = await buildRiskReportApp(); app = f.app;
    const s = f.snapshots, start = Date.now(), hl = s.positions.positions[0].symbol;
    const bybit = 'BYBIT_FUTURE_ETH_USDT';
    s.positions.positions[0].positionQty = '-3.5';
    s.positions.exposure[0].legs[0].qty = 3.5;
    s.positions.exposure[0].legs[0].value = 10500;
    s.positions.positions.push({ symbol: bybit, positionQty: '0.5', markPrice: '3000', upnl: '0' });
    s.positions.exposure[0].legs.push({ symbol: bybit, exchange: 'BYBIT', quote: 'USDT', side: 'LONG', qty: .5, value: 1500 });
    s.slices = { slices: [{ id: 'F', kind: 'funding-two-leg', legs: [{ contract: hl, side: 'short', qty: '0.5' }, { contract: bybit, side: 'long', qty: '0.5' }] }], contracts: s.positions.positions.map((p: any) => ({ contract: p.symbol, actual: p.positionQty, status: 'reconciled', unknown: false })) };
    f.onRead.supplement = () => { vi.mocked(Date.now).mockReturnValue(start + 20000); };
    const r = (await app.inject({ url: f.url, headers: HOST })).json().data;
    expect(check(r, 'hedge.hl_size_gap_eth').status).toBe('OK');
    expect(r.collection.fundingApplicability.map((g: any) => g.qty)).toEqual(['0.5', '0.5']);
    expect(r.collection.fundingEvidence.slices.ageSeconds).toBe(0);
    expect(r.diagnostics.sources.supplement[0].durationMs).toBe(20000);
    expect(r.diagnostics.sources.slices[1].completedAt).toBe(r.observedAt);
  });
  it('stays UNKNOWN if a bounded final reread itself ages the matched pair past 12 seconds', async () => {
    const f = await fixture(), start = Date.now();
    f.onRead.supplement = () => { vi.mocked(Date.now).mockReturnValue(start + 20000); };
    let reads = 0;
    f.onRead.positions = async () => { if (reads++) { await Promise.resolve(); await Promise.resolve(); vi.mocked(Date.now).mockReturnValue(start + 33000); } };
    const r = (await app!.inject({ url: f.url, headers: HOST })).json().data;
    expect(check(r, 'hedge.hl_size_gap_eth').status).toBe('UNKNOWN');
    expect(r.collection.fundingApplicability).toBeNull();
    expect(r.collection.fundingEvidence.reasons).toContain('slices: older than 12 seconds');
    expect(f.reads.filter(x => x === 'slices')).toHaveLength(2);
  });
  it.each([0, 12000, 12001, 20000])('keeps proven .5 ETH floating after %i ms of other collection', async delay => {
    const f = await fixture(), start = Date.now();
    f.onRead.supplement = () => { vi.mocked(Date.now).mockReturnValue(start + delay); };
    const response = await app!.inject({ url: f.url, headers: HOST });
    const r = response.json().data;
    expect(response.statusCode).toBe(200);
    expect(check(r, 'hedge.hl_size_gap_eth').status).toBe('OK');
    expect(r.collection.fundingApplicability.map((g: any) => g.qty)).toEqual(['0.5', '0.5']);
    expect(f.reads.filter(x => x === 'slices')).toHaveLength(delay > 12000 ? 2 : 1);
    expect(check(r, 'hedge.perp_net_eth').metrics['hedge.perp_net_eth'].value).toBe(0);
  });
});
