/** Real shared-report envelopes pass unchanged into Python monitor/readonly consumers. */
import { spawnSync } from 'node:child_process';
import type { FastifyInstance } from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { fundingGapFingerprint } from '../../src/core/risk';
import { HOST } from './helpers/gate-nock';
import { address, now, buildRiskReportApp } from './helpers/risk-report-fixture';
let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
it.each([
  ['BINANCE', 'floating'], ['BINANCE', 'gap'],
  ['BYBIT', 'floating'], ['BYBIT', 'partial'], ['BYBIT', 'gap'],
] as const)('shares the actual %s %s → UNKNOWN → valid report sequence with Python consumers', async (venue, mode) => {
  const f = await buildRiskReportApp(); app = f.app;
  const s = f.snapshots, legs = s.positions.exposure[0].legs;
  const quantity = venue === 'BYBIT' ? .5 : 3;
  legs[1].exchange = venue;
  legs[1].symbol = `${venue}_FUTURE_ETH_USDT`;
  for (const [i, leg] of legs.entries()) {
    leg.qty = mode === 'partial' && i === 0 ? .6 : quantity;
    s.positions.positions[i].symbol = leg.symbol;
    s.positions.positions[i].positionQty = String(i ? leg.qty : -leg.qty);
  }
  s.asset.risk.positions = [];
  const floating = { slices: [{ id: 'F', kind: 'funding-two-leg', source: {}, createdAt: 1, reducible: {}, legs: [
    { leg: 'long', account: 'crossex', contract: legs[1].symbol, side: 'long', unit: 'base', qty: String(quantity) },
    { leg: 'short', account: 'crossex', contract: legs[0].symbol, side: 'short', unit: 'base', qty: String(quantity) },
  ] }], contracts: s.positions.positions.map((p: any) => ({ contract: p.symbol, status: 'reconciled', unknown: false, actual: p.positionQty })) };
  if (mode !== 'gap') s.slices = floating;
  const reports: any[] = [];
  for (const elapsed of [0, 60, 300, 600, 660]) {
    vi.spyOn(Date, 'now').mockReturnValue((now + elapsed) * 1000);
    s.asset.risk.observedAt = (now + elapsed) * 1000;
    if (elapsed === 300) f.failed.add('slices'); else f.failed.delete('slices');
    const previous = reports.length ? '&previous=' + encodeURIComponent(JSON.stringify({ scope: f.scope, state: reports.at(-1).state })) : '';
    const r = (await app.inject({ url: f.url + previous, headers: HOST })).json().data;
    reports.push(r);
  }
  expect(reports[2].collection.fundingApplicability).toBeNull();
  expect(reports[2].collection.fundingEvidence.known).toBe(false);
  if (mode !== 'floating') expect(reports[2].checks.find((c: any) => c.id === 'hedge.hl_size_gap_eth').status).toBe('CRITICAL');
  const result = spawnSync('python3', ['-c', `import copy,json,sys
sys.path.insert(0,'scripts')
from risk_monitor import record_funding_gap, notify_report
from risk_report import sanitize
payload=json.load(sys.stdin); state={}; statuses=[]; histories=[]; sent=[]
for report in payload['reports']:
    visible=sanitize(report)
    statuses.append([c['status'] for c in visible['checks']])
    record_funding_gap(report['collection'], {'root':payload['root'],'account_id':0}, state,report['observedAt'])
    histories.append(copy.deepcopy(state.get('funding_gap')))
    notify_report(report,state,{}, {},report['observedAt'],sent.append)
print(json.dumps({'statuses':statuses,'histories':histories}))`],
  { input: JSON.stringify({ root: address, reports }), encoding: 'utf8', timeout: 10000 });
  expect(result.status, result.stderr).toBe(0);
  const consumed = JSON.parse(result.stdout);
  expect(consumed.statuses).toEqual(reports.map(r => r.checks.map((c: any) => c.status)));
  expect(consumed.histories[2]).toEqual(consumed.histories[1]);
  expect(consumed.histories[3]?.uncovered_eth).toBe(mode === 'gap' ? 2 * quantity : mode === 'partial' ? .1 : 0);
  const fingerprint = fundingGapFingerprint(legs, [], f.scope, reports[0].collection.fundingApplicability);
  expect(consumed.histories[0].fingerprint).toBe(fingerprint);
  expect(consumed.histories[3].fingerprint).toBe(fingerprint);
  if (mode !== 'floating') {
    expect(consumed.histories[1]).toMatchObject({ started_at: now, observed_at: now + 60, confirmed_seconds: 60 });
    expect(consumed.histories[3]).toMatchObject({ started_at: now, observed_at: now + 600,
      confirmed_seconds: 60, interruption_excluded: true });
    expect(consumed.histories[4]).toMatchObject({ started_at: now, observed_at: now + 660, confirmed_seconds: 120 });
  }
});
it('shares a mixed ETH/BTC ledger with spread markets with the Python history producer', async () => {
  const f = await buildRiskReportApp(); app = f.app;
  const s = f.snapshots, eth = s.positions.exposure[0].legs, boros = s.asset.risk.positions;
  eth[0].qty = 4;
  boros[0].sizeBase = '3.000130000000000047'; // exact base differs from the float sizeToken
  const leg = (exchange: string, base: string, quote: string, side: string, qty: number) => ({ exchange,
    symbol: `${exchange}_FUTURE_${base}_${quote}`, quote, side, qty, value: qty * 3000 });
  eth.push(leg('GATE', 'ETH', 'USDT', 'LONG', 1));
  const btc = [leg('HYPERLIQUID', 'BTC', 'USDC', 'SHORT', .2), leg('GATE', 'BTC', 'USDT', 'LONG', .2)];
  s.positions.exposure.push({ base: 'BTC', legs: btc });
  s.positions.positions = [...eth, ...btc].map(p => ({ symbol: p.symbol, positionQty: String(p.side === 'SHORT' ? -p.qty : p.qty),
    markPrice: '3000', upnl: '0', updateTime: String(now * 1000) }));
  const spread = (marketId: number, base: string, tokenId: number, size: string) => ({ ...boros[0], marketId, base, tokenId,
    marketAcc: address + '00' + tokenId.toString(16).padStart(4, '0') + 'ffffff', venue: 'HL-GATE', spreadVenues: ['HYPERLIQUID', 'GATE'],
    side: 'SHORT', sizeBase: size, sizeToken: Number(size) });
  const ethSpread = spread(232, 'ETH', 2, '0.4');
  boros.push(ethSpread, spread(233, 'BTC', 1, '0.2'));
  const report = (await app.inject({ url: f.url, headers: HOST })).json().data;
  const uncovered = report.checks.flatMap((c: any) => Object.entries(c.metrics))
    .find(([id]: any) => id === 'rollover.uncovered_funding_eth')?.[1] as any;
  expect(uncovered.value).toBe(1.199869999999999953);
  const result = spawnSync('python3', ['-c', `import json,sys
sys.path.insert(0,'scripts')
from risk_monitor import record_funding_gap
payload=json.load(sys.stdin); state={}
record_funding_gap(payload['report']['collection'], {'root':payload['root'],'account_id':0}, state, payload['report']['observedAt'])
print(json.dumps(state.get('funding_gap')))`], { input: JSON.stringify({ root: address, report }), encoding: 'utf8', timeout: 10000 });
  expect(result.status, result.stderr).toBe(0);
  const history = JSON.parse(result.stdout);
  expect(history?.uncovered_eth).toBe(uncovered.value);
  expect(history.fingerprint).toBe(fundingGapFingerprint(eth, [boros[0], boros[1], { ...ethSpread, venue: 'HYPERLIQUID' },
    { ...ethSpread, venue: 'GATE', side: 'LONG' }], f.scope));
});
