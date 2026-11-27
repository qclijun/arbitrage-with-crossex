import { expect, it } from 'vitest';

export function expiredResidualTests(fixture: () => Promise<any>, readReport: (fixture: any, previous?: unknown) => Promise<any>,
  metric: (report: any, id: string) => any, now: number) {
  it.each([
    'covered-large', 'covered-spread', 'covered-unbalanced', 'covered-different-maturity', 'covered-different-base',
    'covered-missing-price', 'closed-perps', 'floating-slice', 'floating-spread',
    'uncovered-ordinary', 'uncovered-spread', 'uncovered-missing-price', 'partial-transition',
    'unverified-balanced', 'unverified-boundary', 'unverified-precision', 'unverified-large', 'unverified-spread',
    'unverified-unbalanced', 'unverified-missing-price', 'unverified-invalid-price', 'unverified-unbalanced-missing-price',
    'configured', 'recovery', 'recovery-unknown',
  ] as const)(
    'classifies expired residuals conservatively: %s', async kind => {
      const f = await fixture(), s = f.snapshots, positions = s.asset.risk.positions;
      const expired = positions.map((position: any, index: number) => ({ ...position, marketId: 196 + index,
        sizeBase: '0.0008313', sizeToken: 0.0008313, maturity: now - 1, notionalUsd: 1.85, notionalUsdExact: '1.85' }));
      if (kind.endsWith('-large')) expired[0].notionalUsdExact = '9000';
      if (kind.endsWith('-spread')) expired[0].spreadVenues = ['HYPERLIQUID', 'GATE'];
      if (kind.includes('unbalanced')) expired[0].sizeBase = '0.0008314';
      if (kind === 'covered-different-maturity') expired[0].maturity -= 1;
      if (kind === 'covered-different-base') {
        expired[0].base = 'BTC'; expired[0].tokenId = 1;
        expired[0].marketAcc = expired[0].marketAcc.replace('0002ffffff', '0001ffffff');
      }
      if (kind.endsWith('missing-price') || kind === 'recovery-unknown') {
        expired[0].notionalUsd = null; expired[0].notionalUsdExact = null;
      }
      if (kind === 'unverified-invalid-price') expired[0].notionalUsdExact = '-1';
      if (kind === 'unverified-boundary') { expired[0].notionalUsdExact = '5'; expired[1].notionalUsdExact = '5'; }
      if (kind === 'unverified-precision') { expired[0].notionalUsdExact = '5.000000000000000001'; expired[1].notionalUsdExact = '5'; }
      if (kind === 'closed-perps') {
        s.positions.positions = []; s.positions.exposure = []; positions.length = 0;
      } else if (kind === 'floating-slice') {
        positions.length = 0;
        s.slices = {
          slices: [{ id: 'F', kind: 'funding-two-leg', legs: s.positions.exposure[0].legs.map((l: any) => ({ contract: l.symbol, side: l.side.toLowerCase(), qty: '3' })) }],
          contracts: s.positions.positions.map((p: any) => ({ contract: p.symbol, actual: p.positionQty, status: 'reconciled', unknown: false })),
        };
      } else if (kind === 'floating-spread' || kind === 'uncovered-spread') {
        expired.splice(1);
        expired[0].spreadVenues = ['HYPERLIQUID', 'GATE']; expired[0].sizeBase = '3'; expired[0].notionalUsdExact = '9000';
        positions.length = 0;
        s.positions.positions[1].symbol = 'GATE_FUTURE_ETH_USDT';
        s.positions.exposure[0].legs[1].symbol = 'GATE_FUTURE_ETH_USDT'; s.positions.exposure[0].legs[1].exchange = 'GATE';
        if (kind === 'floating-spread') {
          s.slices = {
            slices: [{ id: 'FS', kind: 'funding-two-leg', legs: s.positions.exposure[0].legs.map((l: any) => ({ contract: l.symbol, side: l.side.toLowerCase(), qty: '3' })) }],
            contracts: s.positions.positions.map((p: any) => ({ contract: p.symbol, actual: p.positionQty, status: 'reconciled', unknown: false })),
          };
        }
      } else if (kind === 'uncovered-ordinary' || kind === 'uncovered-missing-price') {
        positions.length = 0;
      } else if (kind === 'partial-transition') {
        const extra = [{ exchange: 'OKX', symbol: 'OKX_FUTURE_ETH_USDT', quote: 'USDT', side: 'LONG', qty: 1, value: 3000 },
          { exchange: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', quote: 'USDT', side: 'SHORT', qty: 1, value: 3000 }];
        s.positions.positions.push(
          { symbol: extra[0].symbol, positionQty: '1', markPrice: '3000', upnl: '0', updateTime: String(now * 1000) },
          { symbol: extra[1].symbol, positionQty: '-1', markPrice: '3000', upnl: '0', updateTime: String(now * 1000) },
        );
        s.positions.exposure[0].legs.push(...extra);
        expired.push({ ...expired[0], marketId: 213, venue: 'OKX', side: 'LONG', sizeBase: '1', notionalUsdExact: '3000' });
        s.slices = {
          slices: [{ id: 'F', kind: 'funding-two-leg', legs: [
            { contract: 'HYPERLIQUID_FUTURE_ETH_USDC', side: 'short', qty: '3' }, { contract: 'BINANCE_FUTURE_ETH_USDT', side: 'long', qty: '3' },
          ] }],
          contracts: s.positions.positions.slice(0, 2).map((p: any) => ({ contract: p.symbol, actual: p.positionQty, status: 'reconciled', unknown: false })),
        };
        positions.length = 0;
      }
      if (kind.startsWith('unverified-') || kind === 'recovery-unknown') f.failed.add('positions');
      if (kind === 'configured') s.supplement.settings = {
        thresholds: { 'hedge.maturity_match': [['hedge.maturity_match', 'eq', false, 'CRITICAL']] }, recoveryMarginFraction: .03 };
      positions.push(...expired);
      const previous = kind.startsWith('recovery') ? { scope: f.scope, state: {
        'hedge.maturity_match': { status: 'CRITICAL', criticalMetrics: ['hedge.maturity_match'] } } } : undefined;
      const report = await readReport(f, previous), check = report.checks.find((item: any) => item.id === 'hedge.maturity_match');
      const expected = kind.startsWith('covered-') || ['closed-perps', 'floating-slice', 'floating-spread', 'unverified-balanced', 'unverified-boundary', 'configured', 'recovery'].includes(kind) ? 'OK'
        : ['uncovered-ordinary', 'uncovered-spread', 'uncovered-missing-price', 'partial-transition', 'recovery-unknown'].includes(kind) ? 'CRITICAL'
          : 'UNKNOWN';
      expect(check.status).toBe(expected);
      expect(metric(report, 'hedge.maturity_match').value).toBe(kind === 'recovery-unknown' ? null
        : expected === 'OK' ? true : expected === 'UNKNOWN' ? null : false);
      expect(metric(report, 'hedge.maturity_match').details).toHaveLength(kind === 'floating-spread' || kind === 'uncovered-spread' ? 1 : kind === 'partial-transition' ? 3 : 2);
    });
  it('excludes matured Boros legs from the rollover clock without hiding funding gaps', async () => {
    const f = await fixture(), s = f.snapshots;
    s.asset.risk.positions.push({ ...s.asset.risk.positions[0], marketId: 213, venue: 'OKX', side: 'LONG',
      sizeToken: 4, sizeBase: '4', maturity: now - 1, notionalUsd: 9000, notionalUsdExact: '9000' });
    s.positions.positions.push({ symbol: 'OKX_FUTURE_ETH_USDT', positionQty: '4', markPrice: '3000', upnl: '0', updateTime: String(now * 1000) });
    s.positions.exposure[0].legs.push({ exchange: 'OKX', symbol: 'OKX_FUTURE_ETH_USDT', quote: 'USDT', side: 'LONG', qty: 4, value: 12000 });
    let r = await readReport(f);
    expect(metric(r, 'rollover.days_to_maturity').value).toBeCloseTo(80, 6);
    expect(r.checks.find((c: any) => c.id === 'rollover.days_to_maturity').status).toBe('OK');
    expect(r.checks.find((c: any) => c.id === 'rollover.next_net_apr').status).toBe('PAUSED');
    expect(r.checks.find((c: any) => c.id === 'hedge.hl_size_gap_eth').status).toBe('CRITICAL');
    expect(r.checks.find((c: any) => c.id === 'hedge.maturity_match').status).toBe('CRITICAL');
    expect(r.checks.find((c: any) => c.id === 'rollover.uncovered_funding_seconds').status).toBe('WARNING');
    s.positions.positions.pop(); s.positions.exposure[0].legs.pop(); s.asset.risk.positions.splice(0, 2);
    s.positions.positions.forEach((p: any) => { p.positionQty = String(Number(p.positionQty) / 3); });
    s.positions.positions[1].symbol = 'GATE_FUTURE_ETH_USDT';
    s.positions.exposure[0].legs[1] = { exchange: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', quote: 'USDT', side: 'LONG', qty: 1, value: 3000 };
    s.positions.exposure[0].legs[0].qty = 1;
    s.asset.risk.positions[0] = { ...s.asset.risk.positions[0], marketId: 232, venue: 'HL-GATE', spreadVenues: ['HYPERLIQUID', 'GATE'], side: 'SHORT', sizeBase: '1', sizeToken: 1 };
    s.slices = {
      slices: [{ id: 'F', kind: 'funding-two-leg', legs: s.positions.exposure[0].legs.map((l: any) => ({ contract: l.symbol, side: l.side.toLowerCase(), qty: '1' })) }],
      contracts: s.positions.positions.map((p: any) => ({ contract: p.symbol, actual: p.positionQty, status: 'reconciled', unknown: false })),
    };
    r = await readReport(f);
    expect(metric(r, 'rollover.days_to_maturity')).toMatchObject({ value: null, applicability: 'NA', complete: true });
    expect(metric(r, 'rollover.days_to_maturity').reason).toContain('already matured');
    for (const id of ['rollover.days_to_maturity', 'hedge.maturity_match', 'hedge.hl_size_gap_eth']) {
      expect(r.checks.find((c: any) => c.id === id).status).toBe('OK');
    }
  });
}
