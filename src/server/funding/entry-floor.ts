import { decimal, exact, sub } from '../../core/funding/exact';

/** Shared by the confirmation form and server's omitted-floor default. */
export const ENTRY_FLOOR_OFFSET_BP = '10';

export function defaultEntryFloorBp(spreadBp: string | null): string | null {
  const spread = spreadBp === null ? null : exact(spreadBp);
  // 2 decimals so the bound floor reads the same as what the form shows.
  return spread ? decimal(sub(spread, exact(ENTRY_FLOOR_OFFSET_BP)!), 2) : null;
}
