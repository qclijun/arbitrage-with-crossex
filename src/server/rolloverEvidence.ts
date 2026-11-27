import type { FastifyInstance } from 'fastify';
import type { AppDeps } from './app';
import { contracts, materialBorosLeg, MIN_ORDER_VALUE_USD, scopeKey, type MetricEvidence, type RiskScope } from '../core/risk';
import type { SharedAssetSnapshot } from './riskAssetSnapshot';
import type { AssetViewResponse } from '../../web/src/api/types';
import { ROLL_POLICY, rollGroups, watchPreview, watchRequest, nextWatchProbe, watchFinite as finite,
  type RollGroup, type RollMarket, type WatchSimulation } from '../core/rolloverWatch';

const ids = ['rollover.next_net_apr', 'rollover.depth_coverage_ratio', 'rollover.atomic_batch_ready',
  'rollover.atomic_margin_need_usd', 'rollover.atomic_available_after_usd', 'rollover.atomic_margin_shortfall_usd',
  'rollover.execution_admission', 'rollover.full_batch_ready', 'rollover.batch_size_usd', 'rollover.remaining_usd', 'rollover.rolled_usd', 'rollover.roll_path'];
const progressIds = ['rollover.roll_path', 'rollover.remaining_usd', 'rollover.rolled_usd'];
type Detail = NonNullable<MetricEvidence['details']>[number];
type Path = 'FULL_PREVIEW' | 'A_PRIME' | 'UNKNOWN';
/** One batch's verdict; null = unverified. Every scalar below is the worst batch. */
interface GroupResult {
  fullReady: boolean | null; ready: boolean | null; path: Path; batchUsd: number | null; coverage: number | null;
  netApr: number | null; feesUnknown: boolean; needUsd: number | null; afterUsd: number | null; shortfallUsd: number | null;
  observedAt: number | null; details: Detail[];
}
const allOf = (v: Array<boolean | null>) => v.includes(false) ? false : v.includes(null) ? null : true;
const minOf = (v: Array<number | null>) => v.every(finite) ? Math.min(...(v as number[])) : null;
const sumOf = (v: Array<number | null>) => v.every(finite) ? (v as number[]).reduce((a, b) => a + b, 0) : null;

/** One batch: full remaining preview, then bounded A′ probes. Throws only on a
 * failed or unscoped read; the caller turns that into an unverified batch. */
async function previewGroup(read: (url: string, payload?: unknown) => Promise<unknown>, address: string,
  group: RollGroup, assetObservedAt: number): Promise<GroupResult> {
  const full = await read('/boros/roll/simulate', watchRequest(address, group, group.size)) as WatchSimulation;
  const fullState = watchPreview(full, group, group.size, Date.now() / 1000);
  const fullDetails: Detail[] = [
    { label: 'Remaining old size', value: group.size, unit: `${group.collateral} per leg` },
    { label: 'Full remaining preview', value: fullState.ready === null ? 'UNKNOWN' : String(fullState.ready), unit: '' },
    { label: 'Full remaining depth', value: fullState.depth, unit: group.collateral },
    { label: 'Full remaining blockers', value: full.gate.blockers.map(b => `${b.code}: ${b.message}`).join('; ') || 'none', unit: '' },
  ];
  let sim: WatchSimulation | null = fullState.ready === true ? full : null;
  let size = group.size;
  const probes: Detail[] = [];
  if (!sim && fullState.ready === false && fullState.depth !== null
    && finite(full.gasBalanceUsd) && full.gasBalanceUsd >= ROLL_POLICY.gasMinimumUsd) {
    const upper = Math.min(group.size, fullState.depth);
    let previous: number | null = upper >= group.size - 1e-9 ? group.size : null;
    for (let attempt = 0; attempt < ROLL_POLICY.maxProbes; attempt++) {
      const candidate = nextWatchProbe(upper, previous, full.entry.simulation.collateralPriceUsd);
      if (candidate === null) break;
      try {
        const result = await read('/boros/roll/simulate', watchRequest(address, group, candidate)) as WatchSimulation;
        const state = watchPreview(result, group, candidate, Date.now() / 1000);
        probes.push({ label: `Probe ${candidate} ${group.collateral}`, value: state.ready === null ? 'UNKNOWN' : String(state.ready), unit: '' });
        if (state.ready === true) { sim = result; size = candidate; break; }
        if (state.ready === null) break;
      } catch {
        probes.push({ label: `Probe ${candidate} ${group.collateral}`, value: 'UNKNOWN — read/identity/size/time validation failed', unit: '' });
        break;
      }
      previous = candidate;
    }
  }
  const path: Path = sim ? fullState.ready === true ? 'FULL_PREVIEW' : 'A_PRIME' : 'UNKNOWN';
  const result: GroupResult = { fullReady: fullState.ready, ready: null, path, batchUsd: null, coverage: null, netApr: null,
    feesUnknown: false, needUsd: null, afterUsd: null, shortfallUsd: null,
    observedAt: Math.min(full.simulatedAtMs, assetObservedAt) / 1000,
    details: [...fullDetails, ...probes, { label: 'Interpretation', value: sim ? path === 'A_PRIME'
      ? 'A′ candidate: only this batch is previewable; full remaining size is blocked'
      : 'Full-size preview available; first real receipt trial remains required'
      : 'No verified batch this run; not proof that every size is impossible', unit: '' }] };
  if (!sim) return result;
  const selected = watchPreview(sim, group, size, Date.now() / 1000);
  const s = sim.entry.simulation, price = s.collateralPriceUsd, margin = sim.gate.margin;
  const usd = (v: unknown) => finite(price) && price > 0 && finite(v) ? v * price : null;
  result.observedAt = Math.min(sim.simulatedAtMs, assetObservedAt) / 1000;
  result.ready = selected.ready;
  result.coverage = selected.coverage;
  result.batchUsd = usd(size * group.legs.length);
  result.feesUnknown = [...s.reasons, ...sim.gate.warnings, ...sim.entry.gate.warnings].some(w => /fees? assume|fallback/i.test(w));
  result.netApr = !result.feesUnknown && finite(s.estSpreadApr) && finite(s.takerDragApr) ? s.estSpreadApr - s.takerDragApr : null;
  result.needUsd = usd(margin.need);
  result.afterUsd = usd(margin.availableAfter);
  result.shortfallUsd = usd(margin.shortfall);
  result.details.push(
    { label: 'Selected batch', value: size, unit: `${group.collateral} per leg` },
    { label: 'Blockers', value: sim.gate.blockers.map(b => `${b.code}: ${b.message}`).join('; ') || 'none', unit: '' },
    { label: 'Warnings', value: sim.gate.warnings.join('; ') || 'none', unit: '' },
    ...selected.legs.flatMap(l => [
      { label: `${l.marketId} exec`, value: l.execApr, unit: 'APR fraction' },
      { label: `${l.marketId} mid`, value: l.midApr ?? null, unit: 'APR fraction' },
      { label: `${l.marketId} |exec-mid|`, value: finite(l.execApr) && finite(l.midApr) ? Math.abs(l.execApr - l.midApr) : null, unit: 'APR fraction' },
      { label: `${l.marketId} tolerance`, value: l.slippageApr, unit: 'APR fraction' },
      { label: `${l.marketId} depth within tolerance`, value: l.sizeWithinTolerance ?? null, unit: group.collateral }]),
    ...(['need', 'availableBefore', 'availableAfterExit', 'availableAfter'] as const).map(k => ({ label: `Atomic ${k}`,
      value: finite(margin[k]) ? margin[k]! : null, unit: group.collateral })),
    { label: 'Gas balance (separate from cost)', value: sim.gasBalanceUsd, unit: 'USD' },
    { label: 'Venue preview', value: sim.venue?.status ?? 'UNKNOWN', unit: '' });
  return result;
}

/** Read-only composition: the only POST is the explicitly allowed batch preview.
 * No execute, signing, authorization, gas top-up or notification path is reachable.
 * The roll set is derived from live positions (core/rolloverWatch.rollGroups).
 */
export async function rolloverEvidence(app: FastifyInstance, _deps: AppDeps, scope: RiskScope,
  headers: Record<string, string>, sharedAsset?: SharedAssetSnapshot): Promise<Record<string, MetricEvidence>> {
  const root = process.env.BOROS_ROOT_ADDRESS?.toLowerCase();
  if (!root || scope.address !== root || scope.accountId !== 0) return {};
  const source = 'Live Boros positions → nearest-maturity roll batches · GET /api/boros/pair/context · POST /api/boros/roll/simulate (read-only)';
  const metrics: Record<string, MetricEvidence> = {};
  const put = (id: string, value: unknown, observedAt: number | null, details?: Detail[], reason?: string) => {
    metrics[id] = { value, observedAt, details, source, evidence: source, scope, complete: value !== null,
      unit: contracts[id].unit, ttlSeconds: 120, reason: value === null ? reason ?? 'Missing verified batch evidence' : undefined };
  };
  const notApplicable = (observedAt: number, evidence: string, reason: string) => {
    for (const id of ids.filter(id => !progressIds.includes(id))) {
      metrics[id] = { ...metrics[id], value: null, applicability: 'NA', complete: true, observedAt, evidence, reason };
    }
  };
  for (const id of ids) put(id, null, null);
  try {
    const read = async (url: string, payload?: unknown) => {
      const response = await app.inject({ method: payload ? 'POST' : 'GET', url: '/api' + url, headers,
        ...(payload ? { payload } : {}) });
      const body = response.json();
      // These routes timestamp their upstream snapshots in the payload,
      // rather than in reader metadata. Never use response meta.ts. The market
      // list carries no snapshot time; every preview re-checks identity and maturity.
      const time = payload ? body.data?.simulatedAtMs : url.startsWith('/boros/pair/context') ? Date.now() : body.data?.risk?.observedAt;
      if (response.statusCode !== 200 || body.ok !== true || body.meta?.stale || body.data?.stale
        || body.meta?.credentialId !== scope.credentialId || !finite(time)
        || time > Date.now() || Date.now() - time > 120000) throw new Error('Read failed, stale or unscoped source');
      return body.data;
    };
    let asset: AssetViewResponse;
    if (sharedAsset) {
      if (!sharedAsset.ok || !sharedAsset.data || sharedAsset.meta?.stale || (sharedAsset.data as { stale?: unknown }).stale
        || sharedAsset.meta?.credentialId !== scope.credentialId
        || scopeKey(sharedAsset.scope) !== scopeKey(scope)) {
        throw new Error('Read failed, stale or unscoped source');
      }
      asset = sharedAsset.data;
    } else {
      asset = await read(`/asset-view/${scope.address}`) as AssetViewResponse;
    }
    const risk = asset.risk;
    if (!risk || risk.address.toLowerCase() !== scope.address || risk.accountId !== scope.accountId
      || risk.version !== 2 || !risk.positionsComplete || risk.stale || !finite(risk.observedAt)
      || risk.observedAt > Date.now() || Date.now() - risk.observedAt > 120000) throw new Error('Incomplete current positions');
    const seen = risk.observedAt / 1000, now = Date.now() / 1000;
    put('rollover.execution_admission', 'UNKNOWN', seen, [{ label: 'Missing admission evidence', value: 'Per-batch cost, cumulative budget, income review, approved deadline, operator attendance and prior receipt must be verified independently; this monitor never authorizes execution.', unit: '' }]);
    // Dust (at or below the minimum order value) only settles; rollGroups skips it too.
    if (!risk.positions.some(p => materialBorosLeg(p) && finite(p.maturity) && p.maturity > now)) {
      const hasLive = risk.positions.some(p => finite(p.maturity) && p.maturity > now);
      put('rollover.roll_path', 'DONE', seen, [{ label: 'Progress', value: !risk.positions.length ? 'No live Boros legs'
        : hasLive ? `Only sub-minimum legs remain (each at or below $${MIN_ORDER_VALUE_USD}); they settle at maturity`
          : 'Only matured Boros legs remain; no live legs to roll', unit: '' }]);
      put('rollover.remaining_usd', 0, seen);
      put('rollover.rolled_usd', 0, seen);
      notApplicable(seen, 'Complete positions prove no material legs to roll; no preview is required', 'No material legs to roll');
      return metrics;
    }
    const context = await read(`/boros/pair/context?address=${scope.address}`) as { markets: RollMarket[]; spreadMarkets: RollMarket[] };
    const set = rollGroups(risk.positions, [...context.markets, ...context.spreadMarkets], now);
    const valid = set.groups.filter((g): g is RollGroup => !('error' in g));
    const plan: Detail[] = [
      { label: 'Nearest maturity', value: new Date(set.maturity! * 1000).toISOString(), unit: '' },
      ...set.groups.map(g => ({ label: 'Batch', value: 'error' in g ? `${g.label}: UNKNOWN — ${g.error}`
        : `${g.label} @ ${new Date(g.newMaturity * 1000).toISOString().slice(0, 10)}`, unit: '' })),
    ];
    const complete = valid.length === set.groups.length;
    put('rollover.remaining_usd', complete ? sumOf(valid.map(g => g.remainingUsd)) : null, seen, plan, 'A due leg has no verified roll batch');
    put('rollover.rolled_usd', complete ? sumOf(valid.map(g => g.targetHeldUsd)) : null, seen,
      [...plan, { label: 'Meaning', value: 'Same-side notional already held in the target markets; may include positions opened independently of this roll', unit: '' }],
      'A due leg has no verified roll batch');
    if (set.maturity! - now >= ROLL_POLICY.windowDays * 86400) {
      put('rollover.roll_path', 'UNKNOWN', seen, [...plan, { label: 'Window', value: `Nearest maturity is ${ROLL_POLICY.windowDays}+ days away; previews start inside the window`, unit: '' }]);
      notApplicable(seen, 'Complete positions prove the nearest maturity is outside the preview window', `Nearest maturity is ${ROLL_POLICY.windowDays}+ days away`);
      return metrics;
    }
    const failed = (reason: string): GroupResult => ({ fullReady: null, ready: null, path: 'UNKNOWN', batchUsd: null, coverage: null,
      netApr: null, feesUnknown: false, needUsd: null, afterUsd: null, shortfallUsd: null, observedAt: null,
      details: [{ label: 'Preview', value: `UNKNOWN — ${reason}`, unit: '' }] });
    const results = await Promise.all(set.groups.map(g => 'error' in g ? failed(g.error)
      : previewGroup(read, scope.address!, g, seen * 1000).catch(err => failed(err instanceof Error ? err.message : 'Rollover read failed'))));
    const details: Detail[] = [...plan,
      { label: 'Aggregation', value: 'Each batch is previewed alone; every figure is the worst batch (sums for size and margin). Batches sharing a pool are not jointly margin-verified.', unit: '' },
      { label: 'Batch sequence', value: 'Each batch requires a new quote and preview after receipt/events reconciliation; unknown/pending execution forbids resubmission. These probes do not consume depth or prove later batches.', unit: '' },
      { label: 'G', value: 'VERIFIED 2026-10-17 — each batch is all-leg FOK; docs/rollover_watch.md', unit: '' },
      { label: 'Execution receipt', value: 'UNKNOWN — position conservation and previews do not prove a real receipt; verify receipt/events before the next batch', unit: '' },
      { label: 'Execution admission', value: 'UNKNOWN — per-batch gas/relayer cost, cumulative budget, income review, deadline and operator attendance require approval. A/A′ are preview candidates, not execution authorization.', unit: '' },
      { label: 'Daily watch', value: 'UNKNOWN — scripts/rollover_watch.py covers only the 2026-10-30 plan', unit: '' },
      ...results.flatMap((r, i) => r.details.map(d => ({ ...d, label: `${set.groups[i].label} · ${d.label}` })))];
    const at = minOf(results.map(r => r.observedAt));
    const path: Path = results.some(r => r.path === 'UNKNOWN') ? 'UNKNOWN' : results.some(r => r.path === 'A_PRIME') ? 'A_PRIME' : 'FULL_PREVIEW';
    put('rollover.roll_path', path, at ?? seen, details);
    put('rollover.full_batch_ready', allOf(results.map(r => r.fullReady)), at, details);
    put('rollover.batch_size_usd', sumOf(results.map(r => r.batchUsd)), at, details);
    put('rollover.atomic_batch_ready', allOf(results.map(r => r.ready)), at, details,
      'No verified candidate for every batch; full-size failure alone does not prove A′ impossible');
    put('rollover.depth_coverage_ratio', minOf(results.map(r => r.coverage)), at, details);
    put('rollover.next_net_apr', minOf(results.map(r => r.netApr)), at, [{ label: 'Net APR', value: 'Worst batch: live selected-batch estSpreadApr − takerDragApr; settlement fees already included. Excludes extra per-batch gas/relayer costs.', unit: '' }, ...details],
      results.some(r => r.feesUnknown) ? 'Fee fallback is not verified executable net APR' : undefined);
    put('rollover.atomic_margin_need_usd', sumOf(results.map(r => r.needUsd)), at, details);
    put('rollover.atomic_available_after_usd', minOf(results.map(r => r.afterUsd)), at, details);
    put('rollover.atomic_margin_shortfall_usd', sumOf(results.map(r => r.shortfallUsd)), at, details);
  } catch (err) {
    for (const id of ids) put(id, null, null, undefined, err instanceof Error ? err.message : 'Rollover read failed');
  }
  return metrics;
}
