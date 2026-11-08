import { decimal, exact } from './exact';

/** Canonical, bounded decimal accepted by every entry-floor input surface. */
export function normalizeEntryFloorBp(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 80 ||
    !/^[+-]?(?:\d+(?:\.\d{0,18})?|\.\d{1,18})$/.test(value)) return null;
  let plain = value.replace(/^\+/, '');
  plain = plain.replace(/^(-?)\./, (_match, sign: string) => `${sign}0.`).replace(/\.$/, '');
  const parsed = exact(plain);
  return parsed ? decimal(parsed) : null;
}
