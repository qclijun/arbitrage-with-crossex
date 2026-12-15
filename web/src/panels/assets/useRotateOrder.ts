import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { TIMEOUT_DEFAULT_S, TIMEOUT_MAX_S, TIMEOUT_MIN_S } from '../../../../src/server/funding/timeouts';
import { ApiError, readEvidence } from '../../api/client';
import {
  acceptRotate,
  previewRotate,
  type RotatePreview,
  type RotatePreviewRequest,
  type RotateRecommendationRow,
} from '../../api/fundingRotate';
import { uuid } from '../../lib/uuid';
import { useFundingSubmissions } from '../funding/FundingSubmissions';
import type { RotateExecution, RotateLeadLeg, RotateSide } from '../../../../src/core/funding/rotate-types';

export interface RotateNewLegPick {
  venue: string;
  contractId: string | null;
  symbol: string;
}

export interface RotateDraft {
  retainedSide: RotateSide;
  newLeg: RotateNewLegPick | null;
  quantity: string;
  execution: RotateExecution;
  leadLeg: RotateLeadLeg | null;
  newLegLeverage: string;
  makerPrice: string;
  timeoutSec: string;
  entryFloorBp: string;
  targetMode?: 'new' | 'add';
  targetSliceId?: string | null;
}

export type RotateOrderStage =
  | { kind: 'draft'; message?: string }
  | { kind: 'previewing' }
  | { kind: 'preview'; preview: RotatePreview; deadline: number; stale: boolean; notice?: string; error?: string }
  | { kind: 'sending'; preview: RotatePreview; deadline: number; intentId: string };

export const ROTATE_REFRESH_MS = 10_000;
const EDIT_DEBOUNCE_MS = 500;
const POS_DEC = /^\d+(\.\d{1,12})?$/;
const POS_INT = /^[1-9]\d{0,2}$/;
const FLOOR_DEC = /^-?\d+(\.\d{1,18})?$/;

export const DEFAULT_ROTATE_DRAFT: RotateDraft = {
  retainedSide: 'long',
  newLeg: null,
  quantity: '',
  execution: 'maker',
  leadLeg: null,
  newLegLeverage: '5',
  makerPrice: '',
  timeoutSec: String(TIMEOUT_DEFAULT_S),
  entryFloorBp: '',
};

const deadlineOf = (preview: RotatePreview, sentAt: number, now: number): number => {
  const bound = sentAt + (preview.expiresAt - preview.readAt);
  const serverNow = readEvidence(preview)?.ts;
  return serverNow === undefined ? bound : Math.min(bound, now + (preview.expiresAt - serverNow));
};

function previewIn(details: Record<string, unknown> | undefined): RotatePreview | undefined {
  const p = details?.preview as Partial<RotatePreview> | undefined;
  const ok = !!p && typeof p === 'object' && typeof p.expiresAt === 'number' && typeof p.readAt === 'number'
    && typeof p.contentHash === 'string' && !!p.content && Array.isArray(p.blockers);
  return ok ? (p as RotatePreview) : undefined;
}

const definitive = (err: unknown): err is ApiError =>
  err instanceof ApiError && err.httpStatus !== undefined && err.httpStatus >= 400 && err.httpStatus < 500 && err.label !== 'intent-conflict';

const markStale = (s: RotateOrderStage): RotateOrderStage => (
  s.kind === 'preview' ? { ...s, stale: true, notice: undefined, error: undefined }
    : s.kind === 'previewing' || s.kind === 'draft' ? { kind: 'draft' }
    : s
);

export function validateRotateDraft(d: RotateDraft): boolean {
  if (!d.newLeg || !d.newLeg.symbol.trim()) return false;
  if (!POS_DEC.test(d.quantity.trim()) || Number(d.quantity) <= 0) return false;
  if (!POS_INT.test(d.newLegLeverage.trim())) return false;
  const timeout = Number(d.timeoutSec.trim());
  if (!Number.isInteger(timeout) || timeout < TIMEOUT_MIN_S || timeout > TIMEOUT_MAX_S) return false;
  if (d.execution === 'maker' && d.makerPrice.trim() !== '' && (!POS_DEC.test(d.makerPrice.trim()) || Number(d.makerPrice) <= 0)) return false;
  if (d.entryFloorBp.trim() !== '' && !FLOOR_DEC.test(d.entryFloorBp.trim())) return false;
  return true;
}

function buildRequest(sliceId: string, d: RotateDraft, keepTouchedFloor: boolean): RotatePreviewRequest | null {
  if (!validateRotateDraft(d) || !d.newLeg) return null;
  const floor = keepTouchedFloor ? d.entryFloorBp.trim() : '';
  return {
    fromSliceId: sliceId,
    retainedSide: d.retainedSide,
    newLeg: d.newLeg,
    quantity: d.quantity.trim(),
    execution: d.execution,
    leadLeg: d.leadLeg,
    newLegLeverage: d.newLegLeverage.trim(),
    makerPrice: d.execution === 'both-taker' || d.makerPrice.trim() === '' ? null : d.makerPrice.trim(),
    timeoutSec: Number(d.timeoutSec.trim()),
    ...(floor !== '' ? { entryFloorBp: floor } : {}),
    ...(d.targetMode !== undefined ? { targetMode: d.targetMode } : {}),
    ...(d.targetSliceId !== undefined ? { targetSliceId: d.targetSliceId } : {}),
  };
}

export function useRotateOrder(opts: {
  sliceId: string | null;
  defaultQty: string;
  now?: () => number;
  acceptTimeoutMs?: number;
  onSubmitted?: () => void;
}) {
  const { sliceId, defaultQty, now = Date.now, acceptTimeoutMs, onSubmitted } = opts;
  const submissions = useFundingSubmissions();
  const client = useQueryClient();

  const [draft, setDraft] = useState<RotateDraft>(() => ({ ...DEFAULT_ROTATE_DRAFT, quantity: defaultQty }));
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const touchedFloor = useRef(false);
  const touchedQty = useRef(false);
  const defaultQtyRef = useRef(defaultQty);
  defaultQtyRef.current = defaultQty;
  const [stage, setStage] = useState<RotateOrderStage>({ kind: 'draft' });
  const [clock, setClock] = useState(now);
  const seq = useRef(0);
  const sending = useRef(false);
  const holding = useRef(false);

  const invalidateAll = useCallback((id: string | null) => {
    void client.invalidateQueries({ queryKey: ['slices'] });
    void client.invalidateQueries({ queryKey: ['positions'] });
    void client.invalidateQueries({ queryKey: ['assetView'] });
    void client.invalidateQueries({ queryKey: ['account'] });
    if (id) {
      void client.invalidateQueries({ queryKey: ['funding', 'rotate', 'intents', id] });
      void client.invalidateQueries({ queryKey: ['funding', 'rotate', 'recommendations', id] });
    }
  }, [client]);

  useEffect(() => {
    const t = setInterval(() => setClock(now()), 250);
    return () => clearInterval(t);
  }, [now]);

  // Reset form draft only when switching source slices.
  useEffect(() => {
    seq.current += 1;
    touchedFloor.current = false;
    touchedQty.current = false;
    setDraft({ ...DEFAULT_ROTATE_DRAFT, quantity: defaultQtyRef.current });
    setStage({ kind: 'draft' });
  }, [sliceId]);

  // Sync max rotatable default once loaded unless the user already edited quantity.
  useEffect(() => {
    if (touchedQty.current || !defaultQty || Number(defaultQty) <= 0) return;
    setDraft((d) => (d.quantity === defaultQty ? d : { ...d, quantity: defaultQty }));
  }, [defaultQty]);

  const locked = stage.kind === 'sending' || submissions.blocked !== null;
  const valid = validateRotateDraft(draft);

  const edit = useCallback(<K extends keyof RotateDraft>(field: K, value: RotateDraft[K]) => {
    seq.current += 1;
    if (field === 'entryFloorBp') touchedFloor.current = true;
    if (field === 'quantity') touchedQty.current = true;
    const clearFloor = field !== 'entryFloorBp' && !touchedFloor.current;
    setDraft((d) => ({
      ...d,
      ...(clearFloor ? { entryFloorBp: '' } : {}),
      [field]: value,
      ...(field === 'retainedSide' || field === 'newLeg' ? { targetMode: undefined, targetSliceId: undefined } : {}),
    }));
    setStage(markStale);
  }, []);

  const show = useCallback((preview: RotatePreview, sentAt: number, notice?: string) => {
    const at = now();
    setClock(at);
    if (!touchedFloor.current) {
      setDraft((d) => ({ ...d, entryFloorBp: preview.content.entryFloorBp ?? '' }));
    }
    setStage({ kind: 'preview', preview, deadline: deadlineOf(preview, sentAt, at), stale: false, notice });
  }, [now]);

  const runPreview = useCallback(async (targetDraft?: RotateDraft) => {
    const d = targetDraft ?? draftRef.current;
    if (!sliceId || locked) return;
    const req = buildRequest(sliceId, d, touchedFloor.current);
    if (!req) return;
    const request = ++seq.current;
    setStage((s) => (s.kind === 'preview' ? s : { kind: 'previewing' }));
    const sentAt = now();
    try {
      const preview = await previewRotate(req);
      if (request === seq.current) show(preview, sentAt);
    } catch (err) {
      const message = (err as Error).message;
      if (request === seq.current) {
        setStage((s) => (s.kind === 'preview' ? { ...s, error: message } : { kind: 'draft', message }));
      }
    }
  }, [locked, now, show, sliceId]);

  const refreshRef = useRef(runPreview);
  refreshRef.current = runPreview;

  const fresh = stage.kind === 'preview' && !stage.stale;
  useEffect(() => {
    if (!fresh) return;
    const t = setInterval(() => { if (!holding.current) void refreshRef.current(); }, ROTATE_REFRESH_MS);
    return () => clearInterval(t);
  }, [fresh]);

  const staleStage = stage.kind === 'preview' && stage.stale ? stage : null;
  useEffect(() => {
    if (!staleStage) return;
    const t = setTimeout(() => void refreshRef.current(), staleStage.error ? ROTATE_REFRESH_MS : EDIT_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [staleStage, draft, locked]);

  const applyRecommendation = useCallback((row: RotateRecommendationRow, maxRotatableQty: string) => {
    seq.current += 1;
    touchedFloor.current = false;
    const next: RotateDraft = {
      ...draftRef.current,
      retainedSide: row.retainedSide,
      newLeg: row.newLeg,
      quantity: row.recommendedQty ?? (draftRef.current.quantity || maxRotatableQty),
      entryFloorBp: '',
      targetMode: undefined,
      targetSliceId: undefined,
    };
    draftRef.current = next;
    setDraft(next);
    void runPreview(next);
  }, [runPreview]);

  const setTargetSelection = useCallback((targetMode: 'new' | 'add', targetSliceId: string | null) => {
    seq.current += 1;
    const next: RotateDraft = { ...draftRef.current, targetMode, targetSliceId };
    draftRef.current = next;
    setDraft(next);
    if (stage.kind === 'preview') void runPreview(next);
  }, [runPreview, stage.kind]);

  const confirm = async () => {
    const previewId = stage.kind === 'preview' ? stage.preview.previewId : null;
    if (!sliceId || stage.kind !== 'preview' || stage.stale || !previewId || sending.current) return;
    const { preview, deadline } = stage;
    if (now() >= deadline) {
      setClock(now());
      return;
    }
    const body = {
      intentId: uuid(),
      previewId,
      contentHash: preview.contentHash,
      authorizeConversion: true,
      acknowledgeRisks: true,
    };
    const notRecorded = submissions.record(sliceId, body, 'rotate');
    if (notRecorded !== null) {
      setStage({ ...stage, error: notRecorded });
      return;
    }
    onSubmitted?.();
    sending.current = true;
    seq.current += 1;
    setStage({ kind: 'sending', preview, deadline, intentId: body.intentId });
    const sentAt = now();
    try {
      const receipt = await acceptRotate(body, acceptTimeoutMs, (late) => {
        if ('receipt' in late) {
          submissions.settled(body.intentId, { receipt: late.receipt });
          invalidateAll(sliceId);
        } else if (definitive(late.error)) {
          submissions.settled(body.intentId, { refused: true, reason: late.error.message });
        }
      });
      submissions.settled(body.intentId, { receipt });
      invalidateAll(sliceId);
      setStage({ kind: 'draft' });
    } catch (err) {
      if (!definitive(err)) {
        submissions.settled(body.intentId, { unknown: true });
        setStage({ kind: 'draft' });
        return;
      }
      submissions.settled(body.intentId, { refused: true, reason: err.message });
      const next = previewIn(err.details);
      if (next) show(next, sentAt, err.message);
      else setStage({ kind: 'draft', message: err.message });
    } finally {
      sending.current = false;
    }
  };

  const expired = (stage.kind === 'preview' || stage.kind === 'sending') && clock >= stage.deadline;
  const setHolding = useCallback((on: boolean) => { holding.current = on; }, []);

  return {
    draft,
    valid,
    stage,
    locked,
    expired,
    stale: stage.kind === 'preview' && stage.stale,
    clock,
    edit,
    applyRecommendation,
    setTargetSelection,
    requestPreview: () => runPreview(),
    confirm,
    setHolding,
    invalidateAll,
  };
}
