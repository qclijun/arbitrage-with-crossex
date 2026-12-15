/**
 * Single-leg rotation preview, recommendations, acceptance and receipts (Tickets 01, 02, 03).
 *
 *   GET  /api/funding/rotate/recommendations?sliceId=   cached-only candidate rankings
 *   POST /api/funding/rotate/preview                    fresh read-only preview
 *   POST /api/funding/rotate/intents                    atomic admission + mixed deal creation
 *   GET  /api/funding/rotate/intents/:id?previewId=     durable receipt / late lookup
 *   GET  /api/funding/rotate/intents?fromSliceId=       source slice receipts
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { withRequestSignal } from '../../core/engine-transport';
import { CoreError } from '../../core/errors';
import { parseSymbol } from '../../core/numbers';
import type { Store } from '../../engine/db';
import type { RotateIntentRow } from '../../engine/rotate-intents';
import { reconcileContract } from '../../engine/slice-reconcile';
import { SliceRefusal } from '../../engine/slices';
import { readCrossEx, type AppDeps } from '../app';
import { TTL } from '../cache';
import { refuse } from '../errorReply';
import { executionTimes, type ExecutionTime } from '../funding/execution-time';
import { EVIDENCE_READ_TIMEOUT_MS } from '../funding/previews';
import { gateFundingReads } from '../funding/reads';
import {
  parseRotateAcceptBody,
  rotateFingerprintOf,
  rotateReceipt,
  writeRotateIntent,
  type RotateAcceptBody,
} from '../funding/rotate/accept';
import { gatherRotateEvidence } from '../funding/rotate/evidence';
import { judgeRotate, type RotateLedgerView } from '../funding/rotate/judge';
import {
  EVIDENCE_TTL_MS,
  RotatePreviewRegistry,
  rotatePreviewView,
  type LateAcceptance,
  type RotatePreview,
} from '../funding/rotate/previews';
import { buildRotateRecommendations } from '../funding/rotate/recommendations';
import {
  parseRotatePreviewRequest,
  rotateCurrencyOf,
  sameRotateOrderTerms,
  type RotatePreviewRequest,
} from '../funding/rotate/request';
import { activeDealsOn } from '../manualConflicts';
import { plainDealLock } from '../runLocks';

const TRANSFER_SETTLE_MS = 5_000;

const rotateLedgerView = (store: Store): RotateLedgerView => ({
  reconcile: (contract, actual) => (store.slices.book(contract) ? reconcileContract(store.slices.contractState(contract), actual) : null),
  activeDeals: (contracts) => activeDealsOn(store, contracts),
  hasActiveDeal: (sliceId) => store.slices.hasActiveDeal(sliceId),
  reducible: (sliceId) => store.slices.reducible(sliceId),
  allSlices: () => store.slices.list(),
});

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

export function fundingRotateRoutes(deps: AppDeps) {
  const previews = new RotatePreviewRegistry();
  return async function routes(app: FastifyInstance): Promise<void> {
    const ready = () => {
      if (!deps.engine) throw new CoreError('the engine is not running', 'not-configured');
      if (!deps.funding) throw new CoreError('funding history is not available on this install', 'not-configured');
      const { legOf, reads, bookSamples } = deps.funding;
      return {
        store: deps.engine.store,
        now: () => deps.engine!.clock.now(),
        legOf,
        reads: reads ?? gateFundingReads(deps.getClients),
        bookSamples,
        historyEvaluate: deps.opportunities?.history,
      };
    };

    const timeoutMs = () => deps.funding?.evidenceTimeoutMs ?? EVIDENCE_READ_TIMEOUT_MS;

    const globalLocks = (nowMs: number) => {
      const transfer = deps.transfer?.jobs.read() ?? null;
      const transferSettling = transfer?.status === 'moving' && (transfer.acceptedAt === null || nowMs - transfer.acceptedAt < TRANSFER_SETTLE_MS);
      const dummyId = '__rotate_check__';
      return {
        plainDealLock: plainDealLock(deps, dummyId, 'start rotation'),
        transferSettling,
      };
    };

    const cachedExecTimes = async (cachedOnly = false): Promise<Map<string, ExecutionTime>> => {
      if (cachedOnly) {
        return deps.cache.peek<Map<string, ExecutionTime>>('funding:executionTimes')?.value ?? new Map<string, ExecutionTime>();
      }
      return await deps.cache.get('funding:executionTimes', TTL.executionTimes, async () => {
        const { value } = await runWithTimeout(timeoutMs(), (signal) =>
          Promise.race([
            ready().reads.historyOrders(),
            new Promise<never>((_, rej) => signal.addEventListener('abort', () => rej(signal.reason), { once: true })),
          ]));
        return executionTimes(value);
      }).then((r) => r.value, () => new Map<string, ExecutionTime>());
    };

    const previewTimed = async (request: RotatePreviewRequest): Promise<{ preview: RotatePreview; elapsedMs: number; timedOut: boolean }> => {
      const started = performance.now();
      const { store, now, legOf, reads, bookSamples, historyEvaluate } = ready();
      const generation = store.admission.read().generation;
      const sourceSlice = store.slices.get(request.fromSliceId);
      const changedSide = request.retainedSide === 'short' ? 'long' : 'short';
      const oldLeg = sourceSlice?.legs.find((l) => l.side === changedSide);
      const retLeg = sourceSlice?.legs.find((l) => l.side === request.retainedSide);
      const oldSymbol = oldLeg?.contract.toUpperCase() ?? request.newLeg.symbol;
      const retSymbol = retLeg?.contract.toUpperCase() ?? request.newLeg.symbol;
      const newSymbol = request.newLeg.symbol.toUpperCase();
      const underlying = retLeg ? parseSymbol(retSymbol).base : parseSymbol(newSymbol).base;
      const execMap = await cachedExecTimes(false);

      const { value: evidence, timedOut } = await runWithTimeout(timeoutMs(), (signal) =>
        gatherRotateEvidence(
          {
            legOf,
            reads,
            bookSamples,
            historyEvaluate,
            readInterestRates: () => readCrossEx(deps, async (c) => (await c.getCrossexInterestRate()).body ?? []),
          },
          {
            underlying,
            changedSide,
            oldSymbol,
            newSymbol,
            retainedSymbol: retSymbol,
            qtyForSamples: request.quantity,
            currency: rotateCurrencyOf([oldSymbol, newSymbol, retSymbol]),
          },
          now,
          signal,
        ));

      const admission = store.admission.read();
      const asOfRound = admission.generation === generation ? admission : { ...admission, open: false, reason: 'closed' as const };
      const executionTime = {
        old: execMap.get(parseSymbol(oldSymbol).exchange) ?? null,
        new: execMap.get(parseSymbol(newSymbol).exchange) ?? null,
      };
      const judgement = judgeRotate({
        req: request,
        sourceSlice,
        ev: evidence,
        ledger: rotateLedgerView(store),
        admission: asOfRound,
        globalLocks: globalLocks(now()),
        executionTime,
      });

      return {
        preview: previews.mint(request, judgement, evidence.readAt, generation, now()),
        elapsedMs: performance.now() - started,
        timedOut,
      };
    };

    const view = async (p: RotatePreview, cachedOnly = false) => {
      const execMap = await cachedExecTimes(cachedOnly);
      const oldVenue = p.judgement.content.legs.old.venue;
      const newVenue = p.judgement.content.legs.new.venue;
      return rotatePreviewView(p, {
        old: execMap.get(oldVenue) ?? null,
        new: execMap.get(newVenue) ?? null,
      });
    };

    const no = (reply: FastifyReply, label: string, message: string, extra?: Record<string, unknown>) =>
      refuse(reply, { code: 409, category: 'validation', label, message, retryable: extra !== undefined }, extra);

    app.get('/funding/rotate/recommendations', async (req, reply) => {
      const { store, now, legOf, bookSamples } = ready();
      if (!deps.opportunities) throw new CoreError('funding opportunities are not wired in this mode', 'not-configured');
      const { sliceId } = req.query as { sliceId?: unknown };
      if (typeof sliceId !== 'string' || !sliceId.trim()) throw new CoreError('sliceId is required', 'validation');
      const slice = store.slices.get(sliceId.trim());
      if (!slice || slice.kind !== 'funding-two-leg' || slice.legs.length !== 2) {
        return refuse(reply, { code: 404, category: 'validation', label: 'unknown-slice', message: `unknown two-leg slice ${sliceId}`, retryable: false });
      }
      const data = await buildRotateRecommendations({
        deps,
        fromSliceId: slice.id,
        ledger: rotateLedgerView(store),
        history: deps.opportunities.history,
        market: deps.opportunities.market.view(),
        legOf,
        bookSamples,
        now: now(),
      });
      return reply.ok(data, { stale: data.stale });
    });

    app.post('/funding/rotate/preview', async (req, reply) => {
      const parsed = parseRotatePreviewRequest(req.body);
      const { preview } = await previewTimed(parsed);
      return reply.ok(await view(preview));
    });

    app.post('/funding/rotate/intents', async (req, reply) => {
      const body: RotateAcceptBody = parseRotateAcceptBody(req.body);
      const { store, now } = ready();
      const refuseNo = (label: string, message: string) => no(reply, label, message);
      const refuseFresh = async (label: string, message: string, request: RotatePreviewRequest, next?: RotatePreview) => {
        const replacement = next ?? (await previewTimed(request)).preview;
        return no(reply, label, message, { preview: await view(replacement, true) });
      };

      const answerExisting = (intent: RotateIntentRow) => {
        if (intent.fingerprint === rotateFingerprintOf(body)) {
          return reply.ok({ ...rotateReceipt(store, intent), duplicate: true });
        }
        return refuseNo('intent-conflict', `intent ${body.intentId} was already accepted with different content; nothing was changed`);
      };
      const existing = store.rotateIntents.get(body.intentId);
      if (existing) return answerExisting(existing);

      const confirmed = previews.get(body.previewId);
      if (!confirmed) return refuseNo('preview-unknown', 'this preview is unknown or was forgotten; preview again');
      if (!body.authorizeConversion) return refuseNo('conversion-unauthorized', 'maker expiry conversion must be authorized');
      if (!body.acknowledgeRisks) return refuseNo('risks-unacknowledged', 'listed risks must be acknowledged');
      if (body.contentHash !== confirmed.contentHash) return refuseNo('preview-mismatch', 'confirmed content does not match preview');
      if (confirmed.judgement.blockers.length) return refuseNo('preview-blocked', 'this preview was not acceptable');
      if (store.rotateIntents.byPreview(confirmed.id)) return refuseNo('preview-consumed', 'this preview was already accepted');
      if (now() >= confirmed.expiresAt) {
        return await refuseFresh('preview-expired', 'preview expired; confirm the new one', confirmed.request);
      }

      const round = await previewTimed(confirmed.request);
      const fresh = round.preview;
      const at = now();
      if (at >= confirmed.expiresAt || at >= fresh.readAt + EVIDENCE_TTL_MS) {
        return await refuseFresh('preview-expired', 'preview expired during re-check; confirm the new one', confirmed.request, fresh);
      }
      if (fresh.judgement.blockers.length) {
        return await refuseFresh('admission-refused', fresh.judgement.blockers.map((b) => b.message).join('; '), confirmed.request, fresh);
      }
      if (!sameRotateOrderTerms(fresh.judgement.content, confirmed.judgement.content)) {
        return await refuseFresh('preview-changed', 'order terms changed; confirm the new preview', confirmed.request, fresh);
      }

      let written;
      try {
        written = writeRotateIntent(
          store,
          () => {
            const locks = globalLocks(now());
            return locks.plainDealLock ?? (locks.transferSettling ? 'transfer settling' : null);
          },
          confirmed,
          fresh.judgement.plan!,
          body,
          at,
        );
      } catch (err) {
        if (!(err instanceof SliceRefusal)) throw err;
        return refuseNo(`slice-${err.code}`, `${err.message}; nothing was created`);
      }

      if (!written.ok) {
        return refuseNo('admission-closed', `rotations are not admitted now (${written.state.reason}); nothing was created`);
      }
      const outcome = written.value;
      if (outcome.kind === 'existing') return answerExisting(outcome.intent);
      if (outcome.kind === 'preview-consumed') return refuseNo('preview-consumed', 'this preview was already accepted');
      if (outcome.kind === 'lock-busy') return refuseNo('run-lock', outcome.message);
      if (outcome.kind === 'conflict') {
        return refuseNo('active-deal', `an unfinished deal started meanwhile (${outcome.deals.join(', ')}); nothing was created`);
      }
      deps.engine!.wake?.();
      return reply.code(202).ok(rotateReceipt(store, outcome.intent));
    });

    const lateAcceptance = (store: Store, previewId: string, nowMs: number): LateAcceptance => {
      const p = previews.get(previewId);
      if (!p) return { possible: false, reason: 'preview-unknown' };
      if (store.rotateIntents.byPreview(p.id)) return { possible: false, reason: 'preview-consumed' };
      if (nowMs >= p.expiresAt) return { possible: false, reason: 'preview-expired' };
      return { possible: true, until: p.expiresAt };
    };

    app.get('/funding/rotate/intents', async (req, reply) => {
      const { store } = ready();
      const { fromSliceId } = req.query as { fromSliceId?: unknown };
      if (typeof fromSliceId !== 'string' || !fromSliceId) throw new CoreError('fromSliceId is required', 'validation');
      return reply.ok(store.rotateIntents.byFromSlice(fromSliceId).map((i) => rotateReceipt(store, i)));
    });

    app.get('/funding/rotate/intents/:id', async (req, reply) => {
      const { store, now } = ready();
      const intent = store.rotateIntents.get((req.params as { id: string }).id);
      if (!intent) {
        const { previewId } = req.query as { previewId?: unknown };
        const extra = typeof previewId === 'string' ? { lateAcceptance: lateAcceptance(store, previewId, now()) } : undefined;
        return refuse(reply, {
          code: 404,
          category: 'validation',
          label: 'intent-unknown',
          retryable: false,
          message: 'no rotation intent with this id was accepted by this ledger',
        }, extra);
      }
      return reply.ok(rotateReceipt(store, intent));
    });
  };
}
