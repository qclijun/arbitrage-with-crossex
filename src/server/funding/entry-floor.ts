import { cmp, decimal, exact, sub } from '../../core/funding/exact';

/** Shared by the confirmation form and server's omitted-floor default. */
export const ENTRY_FLOOR_OFFSET_BP = '5';

/** The offset below the better of the current spread and the pair's typical (median) one:
 * an entry never gives up more than the offset against either. No spread, no default. */
export function defaultEntryFloorBp(spreadBp: string | null, medianBp: string | null = null): string | null {
  const spread = spreadBp === null ? null : exact(spreadBp);
  const median = medianBp === null ? null : exact(medianBp);
  const anchor = spread && median && cmp(median, spread) > 0 ? median : spread;
  // 2 decimals so the bound floor reads the same as what the form shows.
  return anchor ? decimal(sub(anchor, exact(ENTRY_FLOOR_OFFSET_BP)!), 2) : null;
}
