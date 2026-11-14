/**
 * The opportunity order flow (ticket 13) over ticket 12's protocol: draft →
 * preview (valid until the server's expiresAt) → confirm → accept. A shown
 * preview re-previews in the background every REFRESH_MS; an edit marks it
 * stale (not holdable) and re-previews once typing pauses, retrying a failed
 * re-preview every REFRESH_MS. A refusal that carries a new preview replaces
 * it and must be confirmed again. The acceptance is recorded durably before
 * its one send (ticket 14); a lost or 5xx answer is handed to the page's
 * submissions, which look it up by id. No acceptance is retried or re-created
 * from here, and nothing here decides admission; the server does.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { HistoryDays } from '../../../../src/core/funding/history';
import { ApiError, readEvidence } from '../../api/client';
import { acceptFunding, previewFunding, type FundingPreview } from '../../api/fundingIntents';
import type { BoardRow } from '../../api/fundingOpportunities';
import { uuid } from '../../lib/uuid';
import { useFundingSubmissions } from './FundingSubmissions';
import { DEFAULT_DRAFT, draftErrors, previewRequest, type OrderDraft, type SuggestedField } from './orderDraft';

export type OrderStage =
  | { kind: 'draft'; message?: string }
  | { kind: 'previewing' }
  | { kind: 'preview'; preview: FundingPreview; deadline: number; stale: boolean; notice?: string; error?: string }
  | { kind: 'sending'; preview: FundingPreview; deadline: number; intentId: string };

/**
 * The server's expiry on this browser's clock, never later than it can be.
 * `expiresAt - readAt` includes the evidence round and review window. Using
 * `sentAt` as a lower bound for `readAt` gives a conservative deadline, capped
 * by the server clock when the envelope carries it (a refusal's does not).
 */
function deadlineOf(preview: FundingPreview, sentAt: number, now: number): number {
  const bound = sentAt + (preview.expiresAt - preview.readAt);
  const serverNow = readEvidence(preview)?.ts;
  return serverNow === undefined ? bound : Math.min(bound, now + (preview.expiresAt - serverNow));
}

/** A refusal's `preview`, only when it has the shape of one. */
function previewIn(details: Record<string, unknown> | undefined): FundingPreview | undefined {
  const p = details?.preview as Partial<FundingPreview> | undefined;
  const ok = !!p && typeof p === 'object' && typeof p.expiresAt === 'number' && typeof p.readAt === 'number'
    && typeof p.contentHash === 'string' && !!p.content && Array.isArray(p.blockers);
  return ok ? (p as FundingPreview) : undefined;
}

/** Background re-preview cadence; matches the server's 10 s evidence cache. */
export const REFRESH_MS = 10_000;
/** Quiet time after an edit before the stale preview is re-previewed. */
const EDIT_DEBOUNCE_MS = 500;

/**
 * Only a 4xx is a definitive refusal; anything else may have been accepted.
 * `intent-conflict` says an intent with this id is already in the ledger: look it up.
 */
const definitive = (err: unknown): err is ApiError =>
  err instanceof ApiError && err.httpStatus !== undefined && err.httpStatus >= 400 && err.httpStatus < 500 && err.label !== 'intent-conflict';

/** Shown numbers no longer match the inputs: keep them on screen, not holdable, until re-previewed. */
const markStale = (s: OrderStage): OrderStage => (s.kind === 'preview' ? { ...s, stale: true, notice: undefined, error: undefined }
  : s.kind === 'previewing' || s.kind === 'draft' ? { kind: 'draft' } : s);

export function useFundingOrder(opts: {
  row: BoardRow; days: HistoryDays; snapshotId: string; now: () => number; acceptTimeoutMs?: number;
  /** Live-read defaults; each fills its field once, while still blank and untouched. */
  suggested?: Partial<Record<SuggestedField, string | null>>;
}) {
  const { row, days, snapshotId, now, acceptTimeoutMs, suggested } = opts;
  const submissions = useFundingSubmissions();
  const client = useQueryClient();
  const [draft, setDraft] = useState<OrderDraft>(DEFAULT_DRAFT);
  // A field the user has typed in is theirs: a suggestion never lands there, even after they clear it.
  const touched = useRef(new Set<keyof OrderDraft>());
  const [stage, setStage] = useState<OrderStage>({ kind: 'draft' });
  const [clock, setClock] = useState(now());
  // A preview answer for an older draft is dropped, never shown.
  const seq = useRef(0);
  const sending = useRef(false);
  // While the user holds to open, no background refresh starts; one already in flight cancels the hold (confirmKey).
  const holding = useRef(false);

  useEffect(() => {
    const t = setInterval(() => setClock(now()), 250);
    return () => clearInterval(t);
  }, [now]);

  // A preview names its snapshot: a new snapshot makes it stale, though the draft stays.
  useEffect(() => {
    seq.current += 1;
    setStage(markStale);
  }, [snapshotId]);

  const sQuantity = suggested?.quantity;
  const sShort = suggested?.leverageShort;
  const sLong = suggested?.leverageLong;
  useEffect(() => {
    const fill = { quantity: sQuantity, leverageShort: sShort, leverageLong: sLong };
    setDraft((d) => {
      let next = d;
      for (const [key, value] of Object.entries(fill) as [SuggestedField, string | null | undefined][]) {
        if (value && d[key] === '' && !touched.current.has(key)) next = { ...next, [key]: value };
      }
      return next;
    });
  }, [sQuantity, sShort, sLong]);

  const locked = stage.kind === 'sending' || submissions.blocked !== null;
  const errors = draftErrors(draft);

  const edit = useCallback(<K extends keyof OrderDraft>(field: K, value: OrderDraft[K]) => {
    seq.current += 1;
    touched.current.add(field);
    setDraft((d) => ({ ...d, ...(!touched.current.has('entryFloorBp') ? { entryFloorBp: '' } : {}), [field]: value }));
    setStage(markStale);
  }, []);

  const show = (preview: FundingPreview, sentAt: number, notice?: string) => {
    const at = now();
    setClock(at);
    if (!touched.current.has('entryFloorBp')) setDraft((d) => ({ ...d, entryFloorBp: preview.content.entryFloorBp ?? '' }));
    setStage({ kind: 'preview', preview, deadline: deadlineOf(preview, sentAt, at), stale: false, notice });
  };

  const requestPreview = async () => {
    if (Object.keys(errors).length || locked) return;
    const request = ++seq.current;
    // A shown preview stays on screen until its replacement arrives.
    setStage((s) => (s.kind === 'preview' ? s : { kind: 'previewing' }));
    const sentAt = now();
    try {
      const preview = await previewFunding(previewRequest(row, days, snapshotId, { ...draft, entryFloorBp: touched.current.has('entryFloorBp') ? draft.entryFloorBp : '' }));
      // A newer history snapshot was published: re-read the board so the next preview names it.
      if (preview.blockers.some((b) => b.code === 'history-snapshot-superseded')) void client.invalidateQueries({ queryKey: ['funding', 'opportunities'] });
      if (request === seq.current) show(preview, sentAt);
    } catch (err) {
      const message = (err as Error).message;
      if (request === seq.current) setStage((s) => (s.kind === 'preview' ? { ...s, error: message } : { kind: 'draft', message }));
    }
  };
  const refresh = useRef(requestPreview);
  refresh.current = requestPreview;

  const fresh = stage.kind === 'preview' && !stage.stale;
  useEffect(() => {
    if (!fresh) return;
    const t = setInterval(() => { if (!holding.current) void refresh.current(); }, REFRESH_MS);
    return () => clearInterval(t);
  }, [fresh]);

  // A stale preview re-previews once typing pauses; a failed attempt (a new stage object
  // carrying the error) is retried after REFRESH_MS; an unblocked page re-arms it too.
  const staleStage = stage.kind === 'preview' && stage.stale ? stage : null;
  const stale = staleStage !== null;
  useEffect(() => {
    if (!staleStage) return;
    const t = setTimeout(() => void refresh.current(), staleStage.error ? REFRESH_MS : EDIT_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [staleStage, draft, snapshotId, locked]);

  const confirm = async () => {
    const previewId = stage.kind === 'preview' ? stage.preview.previewId : null;
    // One send per confirmation, even if a second hold lands before the re-render.
    if (stage.kind !== 'preview' || stage.stale || !previewId || sending.current) return;
    const { preview, deadline } = stage;
    // The countdown ticks every 250 ms; the deadline is checked at the moment of confirming too.
    if (now() >= deadline) {
      setClock(now());
      return;
    }
    // Holding to open confirms the displayed conversion policy and risks.
    const body = { intentId: uuid(), previewId, contentHash: preview.contentHash,
      authorizeConversion: true, acknowledgeRisks: true };
    const notRecorded = submissions.record(row.id, body);
    if (notRecorded !== null) {
      setStage({ ...stage, error: `Not sent: ${notRecorded}.` });
      return;
    }
    sending.current = true;
    seq.current += 1;
    setStage({ kind: 'sending', preview, deadline, intentId: body.intentId });
    const sentAt = now();
    try {
      const receipt = await acceptFunding(body, acceptTimeoutMs);
      submissions.settled(body.intentId, { receipt });
      setStage({ kind: 'draft' });
    } catch (err) {
      if (!definitive(err)) {
        submissions.settled(body.intentId, { unknown: true });
        setStage({ kind: 'draft' });
        return;
      }
      submissions.settled(body.intentId, { refused: true });
      const next = previewIn(err.details);
      if (next) show(next, sentAt, err.message);
      else setStage({ kind: 'draft', message: err.message });
    } finally {
      sending.current = false;
    }
  };

  const expired = (stage.kind === 'preview' || stage.kind === 'sending') && clock >= stage.deadline;
  const setHolding = useCallback((on: boolean) => { holding.current = on; }, []);
  return { draft, errors, edit, stage, locked, expired, stale, clock, requestPreview, confirm, setHolding };
}
