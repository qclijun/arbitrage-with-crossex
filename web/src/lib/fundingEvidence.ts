import type { ReadEvidence } from '../api/client';
import { floatingApplicability, SLICE_EVIDENCE_MAX_AGE_SECONDS } from './fundingApplicability';
import type { RiskInputs } from './riskSources';

/** Shared report/page explanation; all times are source observations, never refresh labels. */
export function fundingEvidence(input: RiskInputs, credentialId: string, now: number,
  evidenceFor: (data: unknown) => ReadEvidence | undefined,
  legs: Parameters<typeof floatingApplicability>[1]) {
  const reasons: string[] = [];
  const source = (name: 'positions' | 'slices') => {
    const read = input[name], meta = evidenceFor(read?.data);
    const observedAt = meta?.observedAt === undefined ? null : meta.observedAt / 1000;
    const ageSeconds = observedAt === null ? null : now - observedAt;
    const reason = read?.isError ? 'read failed' : !read?.data ? 'unavailable' : read.isPlaceholderData ? 'placeholder'
      : meta?.credentialId !== credentialId || !credentialId ? 'credential mismatch' : meta?.stale ? 'stale source'
        : ageSeconds === null || !Number.isFinite(ageSeconds) ? 'missing observation time'
          : ageSeconds < 0 ? 'future observation' : ageSeconds > SLICE_EVIDENCE_MAX_AGE_SECONDS ? 'older than 12 seconds' : null;
    if (reason) reasons.push(`${name}: ${reason}`);
    return { observedAt, ageSeconds };
  };
  const positions = source('positions'), slices = source('slices');
  const applicability = floatingApplicability(reasons.length ? null : input.slices!.data!, legs);
  reasons.push(...applicability.reasons);
  return { applicability, evidence: { known: applicability.known, evaluatedAt: now, maxAgeSeconds: SLICE_EVIDENCE_MAX_AGE_SECONDS,
    positions, slices, reasons } };
}
