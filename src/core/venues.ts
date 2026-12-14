/**
 * Venues temporarily disabled across the terminal (discovery, feeds, book
 * sampling, and new opens). Remove a venue from this list to re-enable it.
 *
 * Existing positions, history, and reduce-only closes remain accessible so a
 * trader can always inspect and unwind exposure held before a venue was disabled.
 */
export const DISABLED_VENUES: readonly string[] = ['KRAKEN'];

/** True when `venue` is temporarily disabled, whatever its case. */
export function isVenueDisabled(venue: string, disabled: readonly string[] = DISABLED_VENUES): boolean {
  const upper = (venue ?? '').toUpperCase();
  return upper !== '' && disabled.some((v) => v.toUpperCase() === upper);
}
