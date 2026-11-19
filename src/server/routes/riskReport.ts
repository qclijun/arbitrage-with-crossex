import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app';
import { CoreError } from '../../core/errors';
import { credentialIdentity } from '../readScope';
import { deleteSharedAssetSnapshot, registerSharedAssetSnapshot } from '../riskAssetSnapshot';
import { sameRiskTerminal } from '../riskTerminal';
import { contracts, evaluateRisk, gateUserOf, rules, scopeKey, visibleRiskChecks, type RiskScope, type RiskState } from '../../core/risk';
import { riskMeasurements, type RiskInputs, type RiskRead } from '../../../web/src/lib/riskSources';
import type { ReadEvidence } from '../../../web/src/api/client';
import type { ProducerScope } from './riskEvidence';

interface PreviousReport { scope?: RiskScope; producerScope?: ProducerScope; state: RiskState }

function previousReport(raw?: string): PreviousReport | null {
  if (!raw) return null;
  if (raw.length > 32768) throw new CoreError('Risk state is too large', 'validation');
  try {
    const value = JSON.parse(raw) as PreviousReport;
    if (!value || !value.state || typeof value.state !== 'object' || Array.isArray(value.state)) throw new Error();
    for (const [id, entry] of Object.entries(value.state)) {
      const rule = rules.find(r => r.id === id);
      if (!rule || !entry || !['OK', 'UNKNOWN', 'WARNING', 'CRITICAL', 'PAUSED'].includes(entry.status)
        || !Array.isArray(entry.criticalMetrics) || !entry.criticalMetrics.every(m => Boolean(contracts[m]))) throw new Error();
    }
    return value;
  } catch { throw new CoreError('Invalid prior Risk state', 'validation'); }
}

const REPORT_SOFT_BUDGET_MS = 40_000;
const OPPORTUNITIES_TIMEOUT_MS = 15_000;

/** Read-only composition of existing GET routes, using the exact Risk page model. */
export function riskReportRoutes(deps: AppDeps) {
  return async function plugin(app: FastifyInstance) {
    app.get('/risk/report', async (req, reply) => {
      const startedAtMs = Date.now();
      const query = req.query as { address?: string; fresh?: string; previous?: string };
      const address = (query.address ?? process.env.BOROS_ROOT_ADDRESS)?.toLowerCase() ?? null;
      if (address !== null && !/^0x[0-9a-f]{40}$/.test(address)) throw new CoreError('Invalid Risk address', 'validation');
      const accountId = Number(process.env.BOROS_ACCOUNT_ID ?? 0);
      if (!Number.isInteger(accountId) || accountId < 0 || accountId > 255) throw new CoreError('Invalid Risk subaccount', 'validation');
      const previous = previousReport(query.previous);
      const scope: RiskScope = { credentialId: credentialIdentity(deps), address, accountId, pool: 'account' };
      const metadata = new WeakMap<object, ReadEvidence>();
      const errors: Record<string, string> = {};
      const sources: Record<string, Array<{ startedAt: number; completedAt?: number; durationMs?: number; observedAt?: number; result?: string; stages?: Record<string, number> }>> = {};
      const headers = { host: req.headers.host ?? 'localhost:6688', 'x-arb-token': req.headers['x-arb-token'] as string };
      const fresh = query.fresh === '1' ? 'fresh=1' : '';
      const read = async <T,>(name: string, url: string, timeoutMs?: number, extraHeaders?: Record<string, string>): Promise<RiskRead<T>> => {
        const timing: (typeof sources)[string][number] = { startedAt: Date.now() / 1000 };
        (sources[name] ??= []).push(timing);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const controller = timeoutMs === undefined ? undefined : new AbortController();
          const pending = app.inject({
            method: 'GET',
            url: `/api${url}`,
            headers: extraHeaders ? { ...headers, ...extraHeaders } : headers,
            ...(controller ? { signal: controller.signal } : {}),
          });
          pending.catch(() => undefined);
          const response = timeoutMs === undefined ? await pending : await Promise.race([pending,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                controller?.abort();
                reject(new Error('Read timed out'));
              }, timeoutMs);
            }),
          ]);
          const envelope = response.json();
          if (response.statusCode !== 200 || envelope.ok !== true) throw new Error('Read failed');
          if (envelope.data !== null && typeof envelope.data === 'object') metadata.set(envelope.data, envelope.meta);
          const stages = response.headers['server-timing'];
          if (typeof stages === 'string' && stages) timing.stages = Object.fromEntries(stages.split(', ')
            .map((m) => m.split(';dur=')).map(([k, ms]) => [k, Number(ms)]));
          timing.observedAt = envelope.meta?.observedAt === undefined ? undefined : envelope.meta.observedAt / 1000;
          timing.result = envelope.meta?.stale || envelope.data?.stale ? 'stale' : 'ok';
          delete errors[name];
          if (envelope.meta?.stale || envelope.data?.stale) errors[name] = 'Stale source';
          return { data: envelope.data };
        } catch (error) {
          const timeout = error instanceof Error && error.message === 'Read timed out';
          const reason = timeout ? 'Read timed out' : 'Read failed';
          errors[name] = reason;
          timing.result = timeout ? 'timeout' : 'failed'; return { isError: true, reason };
        } finally {
          if (timer) clearTimeout(timer);
          timing.completedAt = Date.now() / 1000;
          timing.durationMs = Math.round((timing.completedAt - timing.startedAt) * 1000);
        }
      };
      // /risk/evidence verifies its producer against the account cache populated here.
      const account = await read<RiskInputs['account']['data']>('account', `/account?${fresh}`);
      const [positions, interest, collateral, asset, deals, orders, alerts, health, slices] = await Promise.all([
        read('positions', `/positions?${fresh}`), read('interest', `/account/interest?${fresh}`),
        address ? read('collateral', `/boros/collateral?address=${address}&${fresh}`) : Promise.resolve({ isError: true }),
        address ? read<RiskInputs['asset']['data']>('asset', `/asset-view/${address}?rebates=0&${fresh}`) : Promise.resolve({ isError: true } as RiskInputs['asset']),
        read('deals', '/deals?active=1'), read('orders', `/orders/open?${fresh}`),
        read('alerts', '/alerts?unacked=1'), read('health', '/health'),
        // Strategy slices prove intentional floating quantity (ticket 16).
        // Optional: without them no exemption applies, which the report states
        // as an UNKNOWN exemption rather than an incomplete report.
        read('slices', '/slices').then((r) => { delete errors.slices; return r; }),
      ]);
      const snapshotToken = address
        ? registerSharedAssetSnapshot(deps, {
            scope,
            data: asset.data,
            meta: asset.data ? metadata.get(asset.data) : undefined,
            ok: !asset.isError && Boolean(asset.data),
          })
        : undefined;
      let supplement: RiskInputs['supplement'];
      try {
        supplement = await read('supplement', `/risk/evidence${address ? `?address=${address}` : ''}`,
          undefined, snapshotToken ? { 'x-risk-asset-snapshot': snapshotToken } : undefined);
      } finally {
        if (snapshotToken) deleteSharedAssetSnapshot(deps, snapshotToken);
      }
      const inputs = { account, positions, interest, collateral, asset, supplement, deals, orders, alerts, health, slices } as RiskInputs;
      const evidenceFor = (data: unknown) => data !== null && typeof data === 'object' ? metadata.get(data) : undefined;
      const preliminary = riskMeasurements(scope, inputs, Date.now() / 1000, false, evidenceFor);
      const token = inputs.collateral.data?.tokens.find(t => t.tokenId === 2);
      const actualSize = preliminary.boros.length === 2 && preliminary.boros[0].sizeToken === preliminary.boros[1].sizeToken && token?.priceUsd
        ? preliminary.boros[0].sizeToken * token.priceUsd : 0;
      if (preliminary.days !== null && preliminary.days < 14 && actualSize > 0 && inputs.supplement.data?.baseline
        && scopeKey(inputs.supplement.data.scope) === scopeKey(scope)) {
        const remainingBudgetMs = REPORT_SOFT_BUDGET_MS - (Date.now() - startedAtMs);
        const oppTimeoutMs = Math.min(OPPORTUNITIES_TIMEOUT_MS, remainingBudgetMs);
        if (oppTimeoutMs > 0) {
          inputs.opportunities = await read<NonNullable<NonNullable<RiskInputs['opportunities']>['data']>>(
            'opportunities',
            `/opportunities?notionalUsd=${actualSize}&borosEntry=market&entryMode=both-market&exitMode=roll`,
            oppTimeoutMs,
          );
        } else {
          const t = Date.now() / 1000;
          (sources.opportunities ??= []).push({ startedAt: t, completedAt: t, durationMs: 0, result: 'timeout' });
          inputs.opportunities = { isError: true, reason: 'Report budget exhausted before opportunities read' };
        }
        delete errors.opportunities;
      }
      // Refresh once after all other reads; never relabel old observations.
      const finalTime = Date.now() / 1000;
      const needsRefresh = riskMeasurements(scope, inputs, finalTime, false, evidenceFor).fundingEvidence?.known === false;
      if (needsRefresh) {
        [inputs.positions, inputs.slices] = await Promise.all([
          read('positions', '/positions?fresh=1', 10_000), read('slices', '/slices?fresh=1', 10_000),
        ]) as [RiskInputs['positions'], NonNullable<RiskInputs['slices']>];
        delete errors.slices;
      }
      const now = Date.now() / 1000;
      const adapted = riskMeasurements(scope, inputs, now, false, evidenceFor);
      const settings = inputs.supplement.data && scopeKey(inputs.supplement.data.scope) === scopeKey(scope) ? inputs.supplement.data.settings : undefined;
      const legacy = previous?.producerScope;
      const verifiedUser = gateUserOf(inputs.account.data);
      const sameLegacy = legacy && legacy.root === address && legacy.account_id === accountId && legacy.base === 'ETH'
        && legacy.collateral_token_id === 2 && typeof legacy.gate_user_id === 'string' && legacy.gate_user_id.trim()
        && (verifiedUser === null || legacy.gate_user_id === verifiedUser)
        && sameRiskTerminal(legacy.terminal_url, `http://${headers.host}`);
      // Credential IDs rotate on a terminal restart. A verified stable Gate
      // user + wallet/subaccount identity preserves recovery state across it.
      const sameSubject = !previous?.scope || previous.scope.address === address
        && previous.scope.accountId === accountId && ['ETH-cross', 'account'].includes(previous.scope.pool);
      const sameCredential = previous?.scope && previous.scope.credentialId === scope.credentialId && sameSubject;
      const prior = previous && (sameCredential || previous.scope && scopeKey(previous.scope) === scopeKey(scope)
        || sameSubject && sameLegacy) ? previous.state : {};
      const report = evaluateRisk(scope, adapted.metrics, now, prior, adapted.pauseRollover, settings);
      const checks = visibleRiskChecks(report.checks);
      const complete = adapted.metrics['data.coverage_complete']?.value === true && Object.keys(errors).length === 0;
      // Version 2 carries the floating exemption the funding checks applied —
      // null when it is UNKNOWN — so the monitor's continuous-gap history uses
      // the same quantities and never restarts on an unknown.
      return reply.ok({ version: 2, scope, observedAt: now, checks, state: report.state, errors, complete,
        configuration: inputs.supplement.data?.configuration,
        diagnostics: { completedAt: now, sources: Object.fromEntries(Object.entries(sources).map(([name, attempts]) =>
          [name, attempts.map(a => ({ ...a, ageSeconds: a.observedAt === undefined ? null : now - a.observedAt }))])) },
        counts: Object.fromEntries(['CRITICAL', 'WARNING', 'UNKNOWN', 'OK', 'PAUSED'].map(s => [s, checks.filter(c => c.status === s).length])),
        collection: { account: inputs.account.data, agent: { root: address }, farm: inputs.asset.data, positions: inputs.positions.data,
          fundingApplicability: adapted.fundingApplicability, fundingEvidence: adapted.fundingEvidence },
        note: 'Same Risk page model and visible checks. UNKNOWN is not safe.' }, { observedAt: now * 1000, coverageComplete: complete });
    });
  };
}
