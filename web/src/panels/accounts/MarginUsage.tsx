/**
 * IM / MM used as one bar and its percentage. The Accounts card reads it per
 * account and the Risk page per venue, so a figure in both places is one
 * figure. Every account liquidates at 100% MM used, so one scale covers all.
 */
import { t } from '../../i18n';
import { fmtPct } from '../../lib/fmt';
import { RISK_MM_USED, WATCH_MM_USED, type RiskLevel } from './accountsModel';

// Bars stay neutral while an account is healthy; colour only when it needs
// attention (amber) or is near liquidation (guava) — colour is meaning.
export const BAR: Record<RiskLevel, string> = { ok: 'bg-ink-300', watch: 'bg-warning', risk: 'bg-guava' };
export const TEXT: Record<RiskLevel, string> = { ok: 'text-ink-100', watch: 'text-amber-300', risk: 'text-rose-300' };

/**
 * A bar and its percentage. `ticks` marks the amber and red lines (MM only).
 * `label` puts the figure's name in front, and `stretch` lets the bar take the
 * rest of the line — the stacked layout of a card rather than a table cell.
 */
export function Usage({
  label,
  used,
  barClass,
  textClass,
  ticks = false,
  stretch = false,
}: {
  label?: string;
  used: number | null;
  barClass: string;
  textClass: string;
  ticks?: boolean;
  stretch?: boolean;
}) {
  const pct = used === null ? 0 : Math.max(0, Math.min(100, used * 100));
  return (
    <span className={`flex items-center gap-3 ${stretch ? 'w-full' : ''}`}>
      {label !== undefined && <span className="w-14 shrink-0 text-xs text-ink-400">{label}</span>}
      <span className={`relative block h-1 overflow-hidden rounded-full bg-wash/[0.12] ${stretch ? 'flex-1' : 'w-24'}`}>
        <span className={`block h-full rounded-full ${used === null ? 'bg-ink-600' : barClass}`} style={{ width: `${pct}%` }} />
        {ticks && (
          <>
            <span className="absolute inset-y-0 w-px bg-ink-500" style={{ left: `${WATCH_MM_USED * 100}%` }} />
            <span className="absolute inset-y-0 w-px bg-ink-500" style={{ left: `${RISK_MM_USED * 100}%` }} />
          </>
        )}
      </span>
      <span className={`num w-9 shrink-0 text-right ${textClass}`}>{used === null ? t('accounts.ui.na') : fmtPct(used, 0)}</span>
    </span>
  );
}
