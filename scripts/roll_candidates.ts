/**
 * Read-only: for every Boros batch at the nearest maturity, what locking the
 * next maturity pays versus letting the hedge perps float.
 *
 *   yarn -s roll:candidates [--json]
 *
 * Batches come from the same rollGroups the risk report uses. The lock is an
 * OPEN-only quote at the held size (POST /api/boros/pair/simulate, pricing only,
 * no order): the path after old legs settle, so no exit crossing is included.
 * Floating is Boros's current floatingApr snapshot, not a forecast.
 */
import { readFileSync } from 'node:fs';
import { fetchBorosMarketsByIds } from '../src/core/boros/client';
import { floatingCarryApr, rollGroups, ROLL_POLICY, type RollGroup, type RollMarket } from '../src/core/rolloverWatch';
import type { RiskBorosPosition } from '../src/core/risk';

const base = `http://127.0.0.1:${process.env.PORT ?? '6688'}/api`;
const headers = { 'x-arb-token': readFileSync('api-token', 'utf8').trim(), 'content-type': 'application/json' };
const root = String(JSON.parse(readFileSync('data/risk-monitor/config.json', 'utf8')).root ?? '').toLowerCase();

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(base + path, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
  const json = await res.json() as { ok?: boolean; data?: T };
  if (!res.ok || json.ok !== true || json.data === undefined) throw new Error(`${body ? 'POST' : 'GET'} ${path.split('?')[0]} → ${res.status}`);
  return json.data;
}

interface SimLeg { marketId: number; execApr: number | null; midApr: number | null; sizeWithinTolerance: number | null; bookStatus: string }
interface Sim { legs: SimLeg[]; estSpreadApr: number | null; takerDragApr: number; secondsToMaturity: number }

async function main() {
  if (!/^0x[0-9a-f]{40}$/.test(root)) throw new Error('data/risk-monitor/config.json has no Boros root');
  const [asset, context] = await Promise.all([
    api<{ risk?: { positions: RiskBorosPosition[]; positionsComplete: boolean } }>(`/asset-view/${root}`),
    api<{ markets: RollMarket[]; spreadMarkets: RollMarket[] }>(`/boros/pair/context?address=${root}`),
  ]);
  if (!asset.risk?.positionsComplete) throw new Error('Boros positions incomplete — no candidates');
  const set = rollGroups(asset.risk.positions, [...context.markets, ...context.spreadMarkets], Date.now() / 1000);
  const valid = set.groups.filter((g): g is RollGroup => !('error' in g));
  const ids = valid.flatMap(g => g.legs.flatMap(l => [l.marketId, l.targetId]));
  const markets = ids.length ? await fetchBorosMarketsByIds(globalThis.fetch as never, ids) : new Map();
  const rows = await Promise.all(set.groups.map(async g => {
    if ('error' in g) return { batch: g.label, error: g.error };
    const sim = (await api<{ simulation: Sim }>('/boros/pair/simulate', { address: root, intent: 'open',
      legs: g.legs.map(l => ({ marketId: l.targetId, direction: l.side.toLowerCase(), size: g.size, slippageApr: ROLL_POLICY.entryTolerance })) })).simulation;
    const lock = sim.estSpreadApr === null ? null : sim.estSpreadApr - sim.takerDragApr;
    const float = floatingCarryApr(g, id => markets.get(id)?.floatingApr);
    return { batch: g.label, target: new Date(g.newMaturity * 1000).toISOString().slice(0, 10), size: g.size, collateral: g.collateral,
      lockNetApr: lock, lockGrossApr: sim.estSpreadApr, takerDragApr: sim.takerDragApr, floatingNowApr: float,
      lockMinusFloat: lock !== null && float !== null ? lock - float : null,
      legs: sim.legs.map(l => ({ marketId: l.marketId, execApr: l.execApr, midApr: l.midApr, depthWithinTolerance: l.sizeWithinTolerance,
        book: l.bookStatus, takerFeeRate: markets.get(l.marketId)?.takerFeeRate ?? null })) };
  }));
  if (process.argv.includes('--json')) { console.log(JSON.stringify({ maturity: set.maturity, entryTolerance: ROLL_POLICY.entryTolerance, rows }, null, 2)); return; }
  const pct = (v: number | null | undefined) => typeof v === 'number' && Number.isFinite(v) ? `${(v * 100).toFixed(2)}%` : 'UNKNOWN';
  console.log(set.maturity ? `最近到期 ${new Date(set.maturity * 1000).toISOString()} · 开仓容忍 ${pct(ROLL_POLICY.entryTolerance)} · 只读报价` : '没有待展期的实质腿');
  for (const r of rows) {
    if ('error' in r) { console.log(`\n${r.batch}\n  UNKNOWN — ${r.error}`); continue; }
    console.log(`\n${r.batch} @ ${r.target}  ${r.size} ${r.collateral}/腿`);
    console.log(`  锁定净 ${pct(r.lockNetApr)}（毛 ${pct(r.lockGrossApr)} − 吃单 ${pct(r.takerDragApr)}） vs 当前浮动 ${pct(r.floatingNowApr)} → 差 ${pct(r.lockMinusFloat)}`);
    for (const l of r.legs) {
      const short = typeof l.depthWithinTolerance === 'number' && l.depthWithinTolerance < r.size ? ' ⚠ 容忍内深度不足' : '';
      console.log(`  #${l.marketId} 成交 ${pct(l.execApr)} / mid ${pct(l.midApr)} · 容忍内深度 ${l.depthWithinTolerance ?? 'UNKNOWN'}${short} · ${l.book}`);
    }
  }
}

main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
