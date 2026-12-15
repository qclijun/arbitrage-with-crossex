import { randomUUID } from 'node:crypto';
import type { RotateExecutionTimeHint } from './judge';
import type { RotateJudgement } from './judge';
import { rotateContentHash, type RotatePreviewContent, type RotatePreviewRequest } from './request';
import { EVIDENCE_TTL_MS, PREVIEW_TTL_MS, type LateAcceptance } from '../previews';

export { EVIDENCE_TTL_MS, PREVIEW_TTL_MS, type LateAcceptance };
const RETAIN_MS = 120_000;

export interface RotatePreview {
  id: string;
  request: RotatePreviewRequest;
  judgement: RotateJudgement;
  contentHash: string;
  readAt: number;
  expiresAt: number;
  generation: number;
}

export class RotatePreviewRegistry {
  private readonly previews = new Map<string, RotatePreview>();

  mint(request: RotatePreviewRequest, judgement: RotateJudgement, readAt: number, generation: number, now: number): RotatePreview {
    for (const [id, p] of this.previews) if (now - p.expiresAt > RETAIN_MS) this.previews.delete(id);
    const { content } = judgement;
    const boundRequest: RotatePreviewRequest = {
      ...request,
      leadLeg: content.leadLeg,
      targetMode: content.targetMode,
      targetSliceId: content.targetSliceId,
      ...(content.entryFloorBp === null ? {} : { entryFloorBp: content.entryFloorBp }),
    };
    const preview: RotatePreview = {
      id: randomUUID(),
      request: boundRequest,
      judgement,
      contentHash: rotateContentHash(content),
      readAt,
      expiresAt: now + PREVIEW_TTL_MS,
      generation,
    };
    this.previews.set(preview.id, preview);
    return preview;
  }

  get(id: string): RotatePreview | null {
    return this.previews.get(id) ?? null;
  }
}

export function rotatePreviewView(
  p: RotatePreview,
  executionTime: Record<'old' | 'new', RotateExecutionTimeHint | null>,
): {
  previewId: string | null;
  expiresAt: number;
  readAt: number;
  contentHash: string;
  content: RotatePreviewContent;
  blockers: RotateJudgement['blockers'];
  executionTime: Record<'old' | 'new', RotateExecutionTimeHint | null>;
} {
  const acceptable = p.judgement.blockers.length === 0;
  return {
    previewId: acceptable ? p.id : null,
    expiresAt: p.expiresAt,
    readAt: p.readAt,
    contentHash: p.contentHash,
    content: p.judgement.content,
    blockers: p.judgement.blockers,
    executionTime,
  };
}
