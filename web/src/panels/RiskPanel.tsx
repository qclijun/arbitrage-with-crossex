import { useEffect, useRef } from 'react';
import { ChevronRight } from 'lucide-react';
import { useAccount, useAccountInterest, useActiveDeals, useAlerts, useAssetView, useBorosCollateral, useCredentials, useOpenOrders, useOpportunities, usePositions, useRiskEvidence, useTerminalHealth } from '../api/queries';
import { readEvidence } from '../api/client';
import { useTabActive } from '../components/TabBar';
import { contracts, evaluateRisk, formatRiskTime, formatRiskValue, gateUserOf, scopeKey, validateEvidence, visibleRiskChecks, type MetricEvidence, type RiskScope, type RiskState, type RiskStatus } from '../lib/risk';
import { riskMeasurements } from '../lib/riskSources';
import { VenueRiskCards } from './accounts/VenueRiskCards';
import { useTrackedAddress } from './trackedAddress';
import { useStrategySlices } from '../api/sliceQueries';

export const IDENTITY_REREAD_MS = 30_000;
const tones: Record<RiskStatus, string> = { CRITICAL: 'text-guava', WARNING: 'text-warning', UNKNOWN: 'text-ink-400', OK: 'text-grass', PAUSED: 'text-ink-500' };
const featured = ['gate.equity_usd', 'gate.upnl_usd', 'gate.loss_equity_ratio', 'boros.equity_usd', 'boros.rate_mtm_usd',
  'boros.mtm_loss_equity_ratio', 'hedge.perp_net_eth', 'hedge.perp_net_btc', 'hedge.residual_equity_ratio',
  'hedge.funding_gap_ratio', 'hedge.funding_gap_usd', 'boros.settlement_net_24h_usd', 'boros.buffer_runway_days', 'rollover.days_to_maturity',
  'rollover.next_net_apr', 'rollover.depth_coverage_ratio', 'rollover.full_batch_ready', 'rollover.atomic_batch_ready',
  'rollover.roll_path', 'rollover.execution_admission', 'rollover.batch_size_eth', 'rollover.remaining_eth', 'rollover.rolled_eth', 'rollover.atomic_available_after_usd'];
const dots: Record<RiskStatus, string> = { CRITICAL: 'bg-guava', WARNING: 'bg-warning', UNKNOWN: 'bg-ink-400', OK: 'bg-grass', PAUSED: 'bg-ink-600' };
const ops: Record<string, string> = { lt: '<', gt: '>', eq: '=', ne: '≠' };
const keyFigures: [string, string][] = [['gate.upnl_usd', 'Gate unrealised PnL'], ['hedge.residual_equity_ratio', 'Hedge residual / equity']];
// Equity is the headline figure of each venue card, with its IM / MM used.
const venueFigures = ['gate.equity_usd', 'boros.equity_usd'];
const elsewhere = [...keyFigures.map(([id]) => id), ...venueFigures];
const tableColumns = [[['Gate', 'gate.'], ['Boros', 'boros.'], ['Hedge', 'hedge.']], [['Rollover', 'rollover.']]]
  .map(col => col.map(([title, prefix]) => ({ title, ids: featured.filter(id => id.startsWith(prefix) && !elsewhere.includes(id)) })));

export function RiskPanel() {
  const { address } = useTrackedAddress();
  const credentials = useCredentials();
  const account = useAccount();
  const positions = usePositions();
  const interest = useAccountInterest();
  const collateral = useBorosCollateral(address);
  // Risk uses complete history, independent of the Positions display window.
  const asset = useAssetView(address);
  const scope: RiskScope = { credentialId: credentials.data?.identity ?? '', address: address?.toLowerCase() ?? null,
    accountId: collateral.data && collateral.data.address.toLowerCase() === address?.toLowerCase() ? collateral.data.accountId : 0,
    pool: 'account' };
  const supplement = useRiskEvidence(scope);
  // The server mints a new identity per process, so after a restart every read carries
  // an id the once-fetched credentials do not: re-read it, retrying a failed re-read at most every 30 s.
  // A failed first read never mounts this panel (App shows setup), so it needs no retry here.
  const servedId = [account, positions].map(q => readEvidence(q.data)?.credentialId).find(id => id && id !== scope.credentialId);
  const lastReread = useRef(-Infinity);
  useEffect(() => {
    if (!servedId || !credentials.data || credentials.isFetching || Date.now() - lastReread.current < IDENTITY_REREAD_MS) return;
    lastReread.current = Date.now();
    void credentials.refetch();
  });
  // The Gate user is the account that survives a restart; only read under the current identity counts.
  const currentAccount = Boolean(scope.credentialId) && readEvidence(account.data)?.credentialId === scope.credentialId;
  const gateUser = currentAccount ? gateUserOf(account.data) : null;
  const deals = useActiveDeals();
  const orders = useOpenOrders();
  const alerts = useAlerts();
  const health = useTerminalHealth();
  const slices = useStrategySlices();
  const shown = useTabActive();
  const now = Date.now() / 1000;
  const inputs = { account, positions, interest, collateral, asset, supplement, deals, orders, alerts, health, slices };
  const preliminary = riskMeasurements(scope, inputs, now);
  const lastFundingRefresh = useRef({ scope: '', at: -Infinity });
  const fundingScope = scopeKey(scope);
  useEffect(() => {
    if (!shown || !scope.credentialId || positions.isPending || slices.isPending || positions.isFetching || slices.isFetching
      || preliminary.fundingEvidence?.known !== false) return;
    if (lastFundingRefresh.current.scope === fundingScope && now - lastFundingRefresh.current.at < 12) return;
    lastFundingRefresh.current = { scope: fundingScope, at: now };
    // One pair per 12 seconds at most; pending or refused evidence stays UNKNOWN.
    void Promise.all([positions.refetch(), slices.refetch()]);
  }, [shown, fundingScope, now, positions, slices, preliminary.fundingEvidence?.known]);
  const token = collateral.data?.tokens.find(t => t.tokenId === 2);
  const actualSize = preliminary.boros.length === 2 && preliminary.boros[0].sizeToken === preliminary.boros[1].sizeToken && token?.priceUsd
    ? preliminary.boros[0].sizeToken * token.priceUsd : 0;
  const opportunities = useOpportunities({ sizeBy: 'notional', sizeUsd: actualSize, borosEntry: 'market', entryMode: 'both-market', exitMode: 'roll' },
    shown && preliminary.days !== null && preliminary.days < 14 && actualSize > 0 && Boolean(supplement.data?.baseline && scopeKey(supplement.data.scope) === scopeKey(scope)));
  const adapted = riskMeasurements(scope, { ...inputs, opportunities }, now);
  const local = useRef<{ key: string; subject: string; user: string | null; state: RiskState; history: Record<string, MetricEvidence> }>(
    { key: '', subject: '', user: null, state: {}, history: {} });
  const key = scopeKey(scope);
  const subject = scopeKey({ ...scope, credentialId: '' });
  // A new identity on the same wallet keeps known severity until a different Gate user is proven;
  // values read under the old identity are always dropped.
  if (local.current.key !== key) {
    const sameSubject = local.current.subject === subject;
    local.current = { key, subject, user: sameSubject ? local.current.user : null, state: sameSubject ? local.current.state : {}, history: {} };
  }
  if (gateUser) {
    if (local.current.user && local.current.user !== gateUser) local.current.state = {};
    local.current.user = gateUser;
  }
  for (const [id, metric] of Object.entries(adapted.metrics)) {
    if (!validateEvidence(id, metric, scope, now)) local.current.history[id] = metric;
    else if (local.current.history[id]) adapted.metrics[id] = { ...metric, historicalValue: local.current.history[id].value };
  }
  const settings = !supplement.isError && supplement.data && scopeKey(supplement.data.scope) === key ? supplement.data.settings : undefined;
  const report = evaluateRisk(scope, adapted.metrics, now, local.current.state, adapted.pauseRollover, settings);
  local.current.state = report.state;
  // Category 8 is temporarily omitted from the Risk page; its contracts remain documented.
  // Historical identity and quantity-change checks are temporarily hidden, including summary counts.
  // Keep their calculations and rules for later restoration; do not auto-accept a baseline.
  const checks = visibleRiskChecks(report.checks);
  const counts = (['CRITICAL', 'WARNING', 'UNKNOWN', 'OK', 'PAUSED'] as const).map(status => ({ status,
    count: checks.filter(c => c.status === status).length }));
  const failed = Object.values(inputs).some(q => q.isError);
  const loading = account.isPending || (Boolean(address) && collateral.isPending);
  const metricOf = (id: string) => checks.flatMap(c => Object.entries(c.metrics)).find(([k]) => k === id)?.[1];
  const value = (id: string, size: string) => {
    const metric = metricOf(id);
    const unit = contracts[id].unit;
    if (metric?.applicability === 'NA') return <span className="text-ink-400">NA</span>;
    if (metric?.value === null || metric?.value === undefined) return <span className="text-ink-500">unknown</span>;
    if (id === 'hedge.funding_gap_ratio' && typeof metric.value === 'number') return `${(metric.value * 100).toFixed(4)}%`;
    const text = typeof metric.value === 'number' && unit.startsWith('USD')
      ? metric.value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : formatRiskValue(metric.value, unit);
    return <>{text} <span className={`${size} text-ink-500`}>{unit}</span></>;
  };
  return <section aria-label="Risk inspection" className="space-y-4">
    <div className="rounded-xl border border-ink-700 bg-ink-900 p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-8 gap-y-2">
        <h2 className="text-lg font-medium text-ink-50">Risk</h2>
        <p role="status" className="text-xs text-ink-400">{loading ? 'Loading verified evidence — unavailable checks are UNKNOWN' : failed ? 'Read failed — last successful values are historical. Known CRITICAL remains until verified recovery' : 'Shared terminal refresh; source observation times and coverage appear in each check'}</p>
      </div>
      <p className="mt-2 text-sm text-ink-300">Gate CrossEx account · {credentials.data?.keyMasked ?? 'UNKNOWN'} · ETH / BTC</p>
      <p className="num mt-1 break-all text-xs text-ink-500">Boros wallet · {scope.address ?? 'UNKNOWN — select a wallet in Settings'} · Subaccount {scope.accountId ?? 'UNKNOWN'}</p>
      <div className="mt-6" aria-label="Risk severity counts">
        <div className="flex gap-1" aria-hidden>
          {checks.map(check => <div key={check.id} title={`${check.status} · ${check.label}`} className={`h-3 flex-1 rounded-sm ${dots[check.status]}`} />)}
        </div>
        <div className="mt-3 flex flex-wrap gap-x-8 gap-y-2">
          {counts.map(({ status, count }) => <div key={status} className="flex items-center gap-2">
            <span className={`h-2 w-2 rounded-full ${dots[status]}`} aria-hidden />
            <span className={`text-xs font-medium ${tones[status]}`}>{status}</span>
            <p className={`num text-sm ${count ? 'text-ink-50' : 'text-ink-500'}`}>{count}</p>
          </div>)}
        </div>
      </div>
      <div className="mt-6 space-y-1 border-t border-ink-800 pt-4 text-xs text-ink-500">
        <p>Management thresholds and conditional models. UNKNOWN is not safe. Terminal HTTP, independent collection and confirmed notification delivery are separate.</p>
        <div aria-label="Funding applicability evidence">
          <p className="break-words">{adapted.fundingEvidence?.known ? 'Verified floating quantity' : 'UNKNOWN floating applicability'} · {adapted.fundingApplicability?.map(g => `${g.symbol} ${g.side} ${g.qty}`).join('; ') || 'No proven floating exemption'}</p>
          <p className="num">Position evidence age: {adapted.fundingEvidence?.positions.ageSeconds?.toFixed(3) ?? 'UNKNOWN'}s · Slice evidence age: {adapted.fundingEvidence?.slices.ageSeconds?.toFixed(3) ?? 'UNKNOWN'}s · Maximum 12s</p>
          {adapted.fundingEvidence?.reasons.map(reason => <p key={reason}>{reason}</p>)}
        </div>
      </div>
    </div>
    <div className="space-y-4" aria-label="Key risk values">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <VenueRiskCards />
        {keyFigures.map(([id, label]) => <div key={id} className="rounded-xl border border-ink-700 bg-ink-900 p-5">
          <p className="text-sm text-ink-300">{label}</p>
          <p className="num mt-2 text-2xl text-ink-50">{value(id, 'text-sm')}</p>
          <p className="mt-1 text-xs text-ink-500">{id}</p>
        </div>)}
      </div>
      <div className="grid rounded-xl border border-ink-700 bg-ink-900 lg:grid-cols-2 lg:divide-x lg:divide-ink-800">
        {tableColumns.map((groups, i) => <div key={i} className="px-5 py-4">
          {groups.map(({ title, ids }) => <div key={title} className="mb-4 last:mb-0">
            <p className="mb-1 text-xs font-medium text-ink-300">{title}</p>
            {ids.map(id => <div key={id} className="flex min-h-8 items-center justify-between gap-4 border-b border-ink-800 text-xs last:border-0">
              <span className="text-ink-400">{id}</span>
              <span className="num text-right text-sm text-ink-100">{value(id, 'text-xs')}</span>
            </div>)}
          </div>)}
        </div>)}
      </div>
    </div>
    <div className="divide-y divide-ink-800 overflow-hidden rounded-xl border border-ink-700 bg-ink-900" aria-label="All enabled risk checks">
      {checks.map(check => <details key={check.id} className="group" open={check.status === 'CRITICAL' || check.id === 'rollover.next_net_apr' || check.id === 'rollover.incremental_margin_usd'}>
        <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2 text-sm text-ink-200 transition-colors hover:bg-wash/5 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-info [&::-webkit-details-marker]:hidden">
          <ChevronRight size={16} strokeWidth={1.5} className="shrink-0 text-ink-500 transition-transform group-open:rotate-90" aria-hidden />
          <span className={`h-2 w-2 shrink-0 rounded-full ${dots[check.status]}`} aria-hidden />
          <span className={`w-16 shrink-0 text-xs font-medium ${tones[check.status]}`}>{check.status}</span>
          <span>{check.label}</span>
          <span className="ml-auto text-xs text-ink-500">{check.id} · {check.coverageComplete ? 'Complete applicable evidence' : 'Incomplete / unknown evidence'}</span>
        </summary>
        <div className="space-y-4 pb-5 pl-[68px] pr-5">
          {Object.entries(check.metrics).map(([id, e]) => <div key={id} className="border-t border-ink-800 pt-3 text-xs text-ink-400 first:border-0 first:pt-0">
            <p className="break-words"><span className="text-ink-200">{id}</span> · <span className="num text-ink-50">{e.lowerBound && e.value !== null ? '≥ ' : e.upperBound && e.value !== null ? '≤ ' : ''}{e.applicability === 'NA' ? 'NA' : formatRiskValue(e.value, e.unit)} {e.unit}</span></p>
            {e.value === null && e.historicalValue !== null && e.historicalValue !== undefined && <p className="mt-1 text-warning">Historical last success: {formatRiskValue(e.historicalValue, e.unit)} {e.unit} — not current evidence</p>}
            <dl className="mt-2 grid grid-cols-[88px_1fr] gap-x-4 gap-y-1">
              {e.details?.map((d, i) => <div key={i} className="contents"><dt className="text-ink-500">{i === 0 ? 'Details' : ''}</dt><dd className="break-words">{d.label}: {typeof d.value === 'string' ? d.value : formatRiskValue(d.value, d.unit)} {d.unit}{d.reason ? ' · ' + d.reason : ''}</dd></div>)}
              <dt className="text-ink-500">Thresholds</dt><dd>{check.thresholds.filter(c => c[0] === id).map(([, op, threshold, status]) => `${status} ${ops[op] ?? op} ${threshold} ${e.unit}`).join('; ') || 'Required associated evidence'}</dd>
              <dt className="text-ink-500">Source</dt><dd className="break-words">{e.source}</dd>
              <dt className="text-ink-500">Evidence</dt><dd className="break-words">{e.evidence || 'UNKNOWN'}</dd>
              <dt className="text-ink-500">Observed</dt><dd className="num">{formatRiskTime(e.observedAt)} · Age {e.observedAt === null || !Number.isFinite(e.observedAt) ? 'UNKNOWN' : formatRiskValue(now - e.observedAt, 'seconds')} s · TTL {Number.isFinite(e.ttlSeconds) ? Math.min(e.ttlSeconds, contracts[id].max_age_seconds) : 'UNKNOWN'} s · {e.complete ? 'Complete' : 'Incomplete'}</dd>
              {e.reason && <><dt className="text-ink-500">Reason</dt><dd className="break-words">{e.reason}</dd></>}
            </dl>
          </div>)}
          <p className="break-words border-t border-ink-800 pt-3 text-xs text-ink-400">{check.reason || 'No configured condition triggered; valid evidence only.'}</p>
          <p className="text-sm text-ink-200">Suggested review: {check.recommendedAction}</p>
        </div>
      </details>)}
    </div>
  </section>;
}
