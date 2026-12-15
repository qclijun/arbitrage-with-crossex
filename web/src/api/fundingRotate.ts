import { useQuery } from '@tanstack/react-query';
import type {
  RotateAcceptBody,
  RotatePreviewContent,
  RotatePreviewDto,
  RotatePreviewRequest,
  RotateReceiptDto,
  RotateRecommendationRow,
  RotateRecommendationsResponse,
  TargetSliceOption,
} from '../../../src/server/funding/rotate/request';
import { ApiError, fetchJson, postJson } from './client';
import { ACCEPT_TIMEOUT_MS, FINAL_MODES, type LateAcceptance } from './fundingIntents';

export type RotatePreview = RotatePreviewDto;
export type RotateReceipt = RotateReceiptDto & { duplicate?: boolean };
export type {
  RotateAcceptBody,
  RotatePreviewContent,
  RotatePreviewRequest,
  RotateRecommendationRow,
  RotateRecommendationsResponse,
  TargetSliceOption,
};

export type RotateIntentLookup =
  | { kind: 'accepted'; receipt: RotateReceipt }
  | { kind: 'pending'; until: number | null }
  | { kind: 'never'; reason: Extract<LateAcceptance, { possible: false }>['reason'] };

export type LateRotateAcceptOutcome = { receipt: RotateReceipt } | { error: unknown };

export const fetchRotateRecommendations = (sliceId: string) =>
  fetchJson<RotateRecommendationsResponse>(`/funding/rotate/recommendations?sliceId=${encodeURIComponent(sliceId)}`);

export const previewRotate = (req: RotatePreviewRequest) =>
  postJson<RotatePreview>('/funding/rotate/preview', req);

/** Single send of rotation acceptance; a timeout falls back to lookup-by-id and never resends. */
export async function acceptRotate(
  body: RotateAcceptBody,
  timeoutMs = ACCEPT_TIMEOUT_MS,
  onLate?: (outcome: LateRotateAcceptOutcome) => void,
): Promise<RotateReceipt> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const req = postJson<RotateReceipt>('/funding/rotate/intents', body);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new ApiError({ category: 'network', message: `no answer within ${timeoutMs / 1000} s`, retryable: false }));
    }, timeoutMs);
  });
  void req.then(
    (receipt) => { if (timedOut) onLate?.({ receipt }); },
    (error) => { if (timedOut) onLate?.({ error }); },
  );
  try {
    return await Promise.race([req, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function lookupRotateIntent(body: Pick<RotateAcceptBody, 'intentId' | 'previewId'>): Promise<RotateIntentLookup> {
  try {
    const path = `/funding/rotate/intents/${encodeURIComponent(body.intentId)}?previewId=${encodeURIComponent(body.previewId)}`;
    return { kind: 'accepted', receipt: await fetchJson<RotateReceipt>(path) };
  } catch (err) {
    if (!(err instanceof ApiError && err.httpStatus === 404 && err.label === 'intent-unknown')) throw err;
    const late = err.details?.lateAcceptance as LateAcceptance | undefined;
    if (late?.possible === false) return { kind: 'never', reason: late.reason };
    return { kind: 'pending', until: late?.possible ? late.until : null };
  }
}

export function useRotateRecommendations(sliceId: string | null) {
  return useQuery({
    queryKey: ['funding', 'rotate', 'recommendations', sliceId],
    queryFn: () => fetchRotateRecommendations(sliceId!),
    enabled: Boolean(sliceId),
  });
}

export function useSliceRotateIntents(fromSliceId: string | null) {
  return useQuery({
    queryKey: ['funding', 'rotate', 'intents', fromSliceId],
    queryFn: () => fetchJson<RotateReceipt[]>(`/funding/rotate/intents?fromSliceId=${encodeURIComponent(fromSliceId!)}`),
    enabled: Boolean(fromSliceId),
    refetchInterval: (query) => (query.state.data?.some((r) => !FINAL_MODES.has(r.deal.mode)) ? 5_000 : false),
  });
}
