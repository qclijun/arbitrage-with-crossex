import { decimal, exact, sub } from '../../core/funding/exact';

/** Shared by the confirmation form and server's omitted-floor default. */
export const ENTRY_FLOOR_OFFSET_BP = '10';

export function defaultEntryFloorBp(spreadBp: string | null): string | null {
  const spread = spreadBp === null ? null : exact(spreadBp);
  return spread ? decimal(sub(spread, exact(ENTRY_FLOOR_OFFSET_BP)!)) : null;
}
