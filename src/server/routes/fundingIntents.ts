/**
 * Funding-opportunity preview, acceptance and receipt (ticket 12).
 *
 *   POST /api/funding/preview      fresh read-only evidence → content to confirm
 *   POST /api/funding/intents      accept a confirmed, still-valid preview
 *   GET  /api/funding/intents/:id  the durable receipt, finished deals included;
 *                                  not found, whether a late request may still land
 *   GET  /api/funding/intents?candidateId=  that candidate's receipts (ticket 14)
 *
 * Nothing here touches a venue but to read. Acceptance re-reads every piece
 * of evidence, must preserve the order terms the user confirmed, and lands
 * before preview expiry and within 10 s of its own evidence round; otherwise
 * it answers with a new preview to confirm. It writes the intent, slice and deal
 * in one admission transaction and wakes the engine, which alone sets
 * leverage and places orders.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { withRequestSignal } from '../../core/engine-transport';
import { CoreError } from '../../core/errors';
import type { Side } from '../../core/funding/scenario';
import { parseSymbol } from '../../core/numbers';
import type { Store } from '../../engine/db';
import type { FundingIntentRow } from '../../engine/funding-intents';
import { reconcileContract } from '../../engine/slice-reconcile';
import { SliceRefusal } from '../../engine/slices';
import type { AppDeps } from '../app';
import { TTL } from '../cache';
import { refuse } from '../errorReply';
import { fingerprintOf, parseAcceptBody, receipt, writeIntent, type AcceptBody } from '../funding/accept';
import { gatherEvidence, raceAbort, type FundingPorts } from '../funding/evidence';
import { executionTimes, type ExecutionTime } from '../funding/execution-time';
import type { LedgerView } from '../funding/gates';
import { judge } from '../funding/judge';
import { EVIDENCE_READ_TIMEOUT_MS, EVIDENCE_TTL_MS, PreviewRegistry, previewView, type LateAcceptance, type Preview } from '../funding/previews';
import { gateFundingReads } from '../funding/reads';
import { parsePreviewRequest, sameOrderTerms, type PreviewRequest } from '../funding/request';
import { activeDealsOn } from '../manualConflicts';

const ledgerView = (store: Store): LedgerView => ({
  reconcile: (contract, actual) => (store.slices.book(contract) ? reconcileContract(store.slices.contractState(contract), actual) : null),
  activeDeals: (contracts) => activeDealsOn(store, contracts),
});

const SLOW_INTENT_LOG_MS = 3_000;

async function runWithTimeout<T>(timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>): Promise<{ value: T; timedOut: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`evidence read timed out after ${timeoutMs} ms`)), timeoutMs);
  timer.unref();
  try {
    const value = await withRequestSignal(controller.signal, () => fn(controller.signal));
    return { value, timedOut: controller.signal.aborted };
  } finally {
    clearTimeout(timer);
  }
}

export function fundingIntentRoutes(deps: AppDeps) {
  const previews = new PreviewRegistry();
  return async function routes(app: FastifyInstance): Promise<void> {
    const ready = (): { store: Store; now: () => number; ports: FundingPorts } => {
      if (!deps.engine) throw new CoreError('the engine is not running', 'not-configured');
      if (!deps.funding) throw new CoreError('funding history is not available on this install', 'not-configured');
      const { history, legOf, reads, bookSamples } = deps.funding;
      const ports = { history, legOf, reads: reads ?? gateFundingReads(deps.getClients), bookSamples };
      return { store: deps.engine.store, now: () => deps.engine!.clock.now(), ports };
    };

    const timeoutMs = () => deps.funding?.evidenceTimeoutMs ?? EVIDENCE_READ_TIMEOUT_MS;

    const previewTimed = async (request: PreviewRequest): Promise<{ preview: Preview; elapsedMs: number; timedOut: boolean }> => {
      const started = performance.now();
      const { store, now, ports } = ready();
      const generation = store.admission.read().generation;
      const { value: evidence, timedOut } = await runWithTimeout(timeoutMs(), (signal) =>
        gatherEvidence(ports, request, now, signal));
      // Admission is judged as of the round, at the generation it began under.
      const admission = store.admission.read();
      const asOfRound = admission.generation === generation ? admission : { ...admission, open: false, reason: 'closed' as const };
      const judgement = judge(request, evidence, ledgerView(store), asOfRound);
      return {
        preview: previews.mint(request, judgement, evidence.readAt, generation, now()),
        elapsedMs: performance.now() - started,
        timedOut,
      };
    };

    const preview = async (request: PreviewRequest): Promise<Preview> => (await previewTimed(request)).preview;

    /** The wire preview with each leg venue's cached execution time; a failed read is UNKNOWN.
     * Refusal paths pass `cachedOnly: true` so cold 10-page historyOrders reads never delay 409 responses. */
    const view = async (p: Preview, opts?: { cachedOnly?: boolean }) => {
      const times = opts?.cachedOnly
        ? (deps.cache.peek<Map<string, ExecutionTime>>('funding:executionTimes')?.value ?? new Map<string, ExecutionTime>())
        : await deps.cache.get('funding:executionTimes', TTL.executionTimes, async () => {
          const { value } = await runWithTimeout(timeoutMs(), (signal) =>
            raceAbort(ready().ports.reads.historyOrders(), signal));
          return executionTimes(value);
        }).then((r) => r.value, () => new Map<string, ExecutionTime>());
      const of = (side: Side) => times.get(parseSymbol(p.request[side].symbol).exchange) ?? null;
      return previewView(p, { short: of('short'), long: of('long') });
    };

    /** 409, nothing written: a request the current state refuses. */
    const no = (reply: FastifyReply, label: string, message: string, extra?: Record<string, unknown>) =>
      refuse(reply, { code: 409, category: 'validation', label, message, retryable: extra !== undefined }, extra);

    /** 409 with a fresh preview of the same request, to confirm instead. */
    const refuseWithNewPreview = async (reply: FastifyReply, label: string, message: string, request: PreviewRequest, next?: Preview) =>
      no(reply, label, message, { preview: await view(next ?? await preview(request), { cachedOnly: true }) });

    app.post('/funding/preview', async (req, reply) => reply.ok(await view(await preview(parsePreviewRequest(req.body)))));

    app.post('/funding/intents', async (req, reply) => {
      const startedMs = performance.now();
      let evidenceMs: number | null = null;
      let evidenceTimedOut = false;
      let intentId = 'unknown';
      const warnIfNeeded = (status: number, label: string) => {
        const elapsedMs = performance.now() - startedMs;
        if (status < 400 && elapsedMs < SLOW_INTENT_LOG_MS) return;
        const ev = evidenceMs !== null ? ` (evidence=${Math.round(evidenceMs)}ms${evidenceTimedOut ? ',timed-out' : ''})` : '';
        console.warn(`funding intent ${intentId} -> ${status} (${label}) in ${Math.round(elapsedMs)}ms${ev}`);
      };
      const refuseNo = (label: string, message: string) => {
        warnIfNeeded(409, label);
        return no(reply, label, message);
      };
      const refuseFresh = async (label: string, message: string, request: PreviewRequest, next?: Preview) => {
        const res = await refuseWithNewPreview(reply, label, message, request, next);
        warnIfNeeded(409, label);
        return res;
      };
      try {
        const body: AcceptBody = parseAcceptBody(req.body);
        intentId = body.intentId;
        const { store, now } = ready();
        const answerExisting = (intent: FundingIntentRow) => {
          if (intent.fingerprint === fingerprintOf(body)) {
            warnIfNeeded(200, 'duplicate');
            return reply.ok({ ...receipt(store, intent), duplicate: true });
          }
          return refuseNo('intent-conflict', `intent ${body.intentId} was already accepted with different content; nothing was changed`);
        };
        const consumed = () => refuseNo('preview-consumed', 'this preview was already accepted under another intent');
        const existing = store.fundingIntents.get(body.intentId);
        if (existing) return answerExisting(existing);

        // Checks that need no evidence come first; none of them reads a venue.
        const confirmed = previews.get(body.previewId);
        if (!confirmed) return refuseNo('preview-unknown', 'this preview is unknown or was forgotten; preview again');
        if (!body.authorizeConversion) {
          return refuseNo('conversion-unauthorized', 'the maker expiry, or 20 consecutive post-only rejects while quoting at the best, converts the unfilled remainder to taker; it must be authorized');
        }
        if (!body.acknowledgeRisks) return refuseNo('risks-unacknowledged', 'the listed risks must be acknowledged');
        if (body.contentHash !== confirmed.contentHash) return refuseNo('preview-mismatch', 'the confirmed content is not this preview');
        if (confirmed.judgement.blockers.length) return refuseNo('preview-blocked', 'this preview was not acceptable');
        if (store.fundingIntents.byPreview(confirmed.id)) return consumed();
        if (now() >= confirmed.expiresAt) {
          return await refuseFresh('preview-expired', 'the preview expired; confirm the new one', confirmed.request);
        }

        // Re-read every piece of evidence against the confirmed request (whose
        // entryFloorBp was bound at minting; a 'best' quote re-checks at the fresh best).
        const round = await previewTimed(confirmed.request);
        evidenceMs = round.elapsedMs;
        evidenceTimedOut = round.timedOut;
        const fresh = round.preview;
        const at = now();
        if (at >= confirmed.expiresAt || at >= fresh.readAt + EVIDENCE_TTL_MS) {
          return await refuseFresh('preview-expired', 'the preview expired while its evidence was re-read; confirm the new one',
            confirmed.request, fresh);
        }
        if (fresh.judgement.blockers.length) {
          const why = fresh.judgement.blockers.map((b) => b.message).join('; ');
          return await refuseFresh('admission-refused', why, confirmed.request, fresh);
        }
        if (!sameOrderTerms(fresh.judgement.content, confirmed.judgement.content)) {
          const why = 'what you confirmed has changed; confirm the new preview';
          return await refuseFresh('preview-changed', why, confirmed.request, fresh);
        }

        let written;
        try {
          written = writeIntent(store, confirmed, fresh.judgement.plan!, body, at);
        } catch (err) {
          if (!(err instanceof SliceRefusal)) throw err;
          return refuseNo(`slice-${err.code}`, `${err.message}; nothing was created`);
        }
        if (!written.ok) {
          return refuseNo('admission-closed', `new funding opens are not admitted now (${written.state.reason}); nothing was created`);
        }
        const outcome = written.value;
        if (outcome.kind === 'existing') return answerExisting(outcome.intent);
        if (outcome.kind === 'preview-consumed') return consumed();
        if (outcome.kind === 'conflict') {
          const deals = outcome.deals.join(', ');
          return refuseNo('active-deal', `an unfinished deal started on these contracts meanwhile (${deals}); nothing was created`);
        }
        // Every refusal above came before the write; nothing after it may answer 4xx,
        // since the page releases an intent on a 4xx (ticket 14).
        deps.engine!.wake?.();
        warnIfNeeded(202, 'accepted');
        return reply.code(202).ok(receipt(store, outcome.intent));
      } catch (err) {
        const status = err instanceof CoreError && err.category === 'not-configured' ? 503 : err instanceof CoreError ? 400 : 500;
        const label = err instanceof Error ? err.name : 'error';
        warnIfNeeded(status, label);
        throw err;
      }
    });

    /**
     * Whether a request carrying this preview may still be accepted (ticket 14).
     * Acceptance writes synchronously only while `now < expiresAt`, so once the
     * server's clock reaches it, or the preview is consumed or unknown to this
     * process, no late request can ever be accepted with it.
     */
    const lateAcceptance = (store: Store, previewId: string, now: number): LateAcceptance => {
      const p = previews.get(previewId);
      if (!p) return { possible: false, reason: 'preview-unknown' };
      if (store.fundingIntents.byPreview(p.id)) return { possible: false, reason: 'preview-consumed' };
      if (now >= p.expiresAt) return { possible: false, reason: 'preview-expired' };
      return { possible: true, until: p.expiresAt };
    };

    // A candidate's accepted intents by exact id (ticket 14): what a page without
    // its own record can show; it claims nothing and admits nothing.
    app.get('/funding/intents', async (req, reply) => {
      const { store } = ready();
      const { candidateId } = req.query as { candidateId?: unknown };
      if (typeof candidateId !== 'string' || !candidateId) throw new CoreError('candidateId is required', 'validation');
      return reply.ok(store.fundingIntents.byCandidate(candidateId).map((intent) => receipt(store, intent)));
    });

    app.get('/funding/intents/:id', async (req, reply) => {
      const { store, now } = ready();
      const intent = store.fundingIntents.get((req.params as { id: string }).id);
      if (!intent) {
        const { previewId } = req.query as { previewId?: unknown };
        const extra = typeof previewId === 'string' ? { lateAcceptance: lateAcceptance(store, previewId, now()) } : undefined;
        return refuse(reply, { code: 404, category: 'validation', label: 'intent-unknown', retryable: false,
          message: 'no intent with this id was accepted by this ledger' }, extra);
      }
      return reply.ok(receipt(store, intent));
    });
  };
}
