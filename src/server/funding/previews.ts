/**
 * Minted previews (ticket 12), in memory only: a restart forgets them, and a
 * forgotten preview can only be replaced by a new one, never accepted. A
 * preview expires 60 s after it is minted, so evidence reads do not consume
 * the user's review time. It is kept a little longer only so an
 * expired acceptance can be answered with a fresh preview of the same request.
 */
import { randomUUID } from 'node:crypto';
import type { Side } from '../../core/funding/scenario';
import type { ExecutionTime } from './execution-time';
import type { Judgement } from './judge';
import { contentHash, type PreviewRequest } from './request';

export const PREVIEW_TTL_MS = 60_000;
/** Acceptance must still finish within 10 s of starting its fresh evidence round. */
export const EVIDENCE_TTL_MS = 10_000;
/** Hard wall-clock deadline for one evidence round, strictly below EVIDENCE_TTL_MS
 * so a hung Gate read cannot push POST /api/funding/intents past client timeout. */
export const EVIDENCE_READ_TIMEOUT_MS = 9_000;
const RETAIN_MS = 120_000;

export interface Preview {
  id: string;
  request: PreviewRequest;
  judgement: Judgement;
  contentHash: string;
  readAt: number;
  expiresAt: number;
  /** Admission generation it was minted under; acceptance must match it. */
  generation: number;
}

export class PreviewRegistry {
  private readonly previews = new Map<string, Preview>();

  mint(request: PreviewRequest, judgement: Judgement, readAt: number, generation: number, now: number): Preview {
    for (const [id, p] of this.previews) if (now - p.expiresAt > RETAIN_MS) this.previews.delete(id);
    const boundRequest = { ...request, ...(judgement.content.entryFloorBp === null ? {} : { entryFloorBp: judgement.content.entryFloorBp }) };
    const preview = { id: randomUUID(), request: boundRequest, judgement, contentHash: contentHash(judgement.content), readAt,
      expiresAt: now + PREVIEW_TTL_MS, generation };
    this.previews.set(preview.id, preview);
    return preview;
  }

  get(id: string): Preview | null {
    return this.previews.get(id) ?? null;
  }
}

/** Whether a request carrying a preview may still be accepted (ticket 14's lookup). */
export type LateAcceptance =
  | { possible: true; until: number }
  | { possible: false; reason: 'preview-unknown' | 'preview-consumed' | 'preview-expired' };

/** The wire form of a preview: acceptable only without blockers. Execution
 * time is shown beside, never inside, the confirmed content, so it cannot change the hash or verdict. */
export function previewView(p: Preview, executionTime: Record<Side, ExecutionTime | null>) {
  const acceptable = p.judgement.blockers.length === 0;
  return {
    previewId: acceptable ? p.id : null,
    expiresAt: p.expiresAt,
    readAt: p.readAt,
    contentHash: p.contentHash,
    content: p.judgement.content,
    blockers: p.judgement.blockers,
    scenario: p.judgement.scenario,
    executionTime,
  };
}
