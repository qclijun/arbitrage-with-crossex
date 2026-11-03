/** Diagnostic only: no production edits, no real HTTP and no orders. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildRiskReportApp, now } from '../../../tests/server/helpers/risk-report-fixture';
import { HOST } from '../../../tests/server/helpers/gate-nock';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('same confirmed floating position under an unrelated slow Risk read', () => {
  for (const delayMs of [0, 12_000, 12_001, 20_000]) {
    it(`keeps the proven 0.5 ETH HL/Bybit pair classified as floating after ${delayMs} ms`, async () => {
      const f = await buildRiskReportApp();
      app = f.app;
      const s = f.snapshots;
      s.asset.risk.positions = [];
      const longSymbol = 'BYBIT_FUTURE_ETH_USDT';
      const shortSymbol = 'HYPERLIQUID_FUTURE_ETH_USDC';
      s.positions.positions = [
        { symbol: shortSymbol, positionQty: '-0.5', markPrice: '3000', upnl: '0', updateTime: String(now * 1000) },
        { symbol: longSymbol, positionQty: '0.5', markPrice: '3000', upnl: '0', updateTime: String(now * 1000) },
      ];
      s.positions.exposure[0].legs = [
        { exchange: 'HYPERLIQUID', symbol: shortSymbol, quote: 'USDC', side: 'SHORT', qty: 0.5, value: 1500 },
        { exchange: 'BYBIT', symbol: longSymbol, quote: 'USDT', side: 'LONG', qty: 0.5, value: 1500 },
      ];
      s.interest.buckets[0].venue = 'BYBIT';
      s.account.assets[0].exchangeType = 'BYBIT';
      s.slices = {
        slices: [{ id: 'F', kind: 'funding-two-leg', source: {}, createdAt: 1, reducible: {}, legs: [
          { leg: 'short', account: 'crossex', contract: shortSymbol, side: 'short', unit: 'base', qty: '0.5' },
          { leg: 'long', account: 'crossex', contract: longSymbol, side: 'long', unit: 'base', qty: '0.5' },
        ] }],
        contracts: s.positions.positions.map((p: any) => ({ contract: p.symbol, status: 'reconciled', unknown: false, actual: p.positionQty })),
      };
      const inputBefore = JSON.stringify({ positions: s.positions, slices: s.slices });
      const inject = app.inject.bind(app);
      const readTimes: Record<string, number> = {};
      // The real report awaits this later supplemental producer after its
      // parallel position/slice reads. Only elapsed time changes, not data.
      vi.spyOn(app, 'inject').mockImplementation((async (options: any) => {
        const response = await inject(options);
        if (options.url.startsWith('/api/risk/evidence')) {
          vi.mocked(Date.now).mockReturnValue(now * 1000 + delayMs);
        }
        if (options.url.startsWith('/api/slices') || options.url.startsWith('/api/positions')) {
          readTimes[options.url] = response.json().meta.observedAt;
        }
        return response;
      }) as any);
      const response = await app.inject({ url: f.url, headers: HOST });
      const report = response.json().data;
      const check = report.checks.find((c: any) => c.id === 'hedge.hl_size_gap_eth');
      const net = report.checks.find((c: any) => c.id === 'hedge.perp_net_eth').metrics['hedge.perp_net_eth'].value;
      const result = { delayMs, status: check.status, floating: report.collection.fundingApplicability,
        gap: check.metrics['hedge.hl_size_gap_eth'].value, ethNet: net,
        sliceAgeSeconds: report.observedAt - readTimes['/api/slices'] / 1000,
        inputsUnchanged: inputBefore === JSON.stringify({ positions: s.positions, slices: s.slices }),
        reportVersion: report.version };
      console.log(JSON.stringify(result));
      expect(response.statusCode).toBe(200);
      expect(net).toBe(0);
      expect(inputBefore).toBe(JSON.stringify({ positions: s.positions, slices: s.slices }));
      // Red-capable assertion: the actual user symptom, through app.inject.
      expect(check.status).toBe('OK');
      expect(report.collection.fundingApplicability).toHaveLength(2);
    });
  }
});
