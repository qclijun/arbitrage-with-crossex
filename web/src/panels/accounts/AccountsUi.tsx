/**
 * The one place that answers "is any of my
 * accounts in trouble?" for CrossEx AND Boros, plus its two echoes — the
 * header status and the Positions warning.
 */
import { AlertTriangle, CheckCircle2, ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { useAccount } from '../../api/queries';
import { useTranslation } from 'react-i18next';
import { TokenIcon, VenueIcon } from '../../components/AssetIcon';
import { Skeleton } from '../../components/Skeleton';
import { fmtPct, fmtUsd } from '../../lib/fmt';
import { AccountMoney } from './AccountMoney';
import {
  RISK_MM_USED,
  WATCH_MM_USED,
  verdictText,
  type AccountRow,
  type AccountsView,
  type RiskLevel,
} from './accountsModel';
import { BAR, TEXT, Usage } from './MarginUsage';
import { openAccounts, useAccountsView } from './useAccountsView';

const BOX: Record<RiskLevel, string> = {
  ok: 'border-grass/40 bg-grass/[0.06] text-grass',
  watch: 'border-gold/50 bg-gold/[0.08] text-amber-200',
  risk: 'border-guava/60 bg-guava/[0.10] text-rose-200',
};
/** The verdict tag: small, neutral with a tick while healthy. */
const TAG: Record<RiskLevel, string> = {
  ok: 'bg-wash/[0.08] text-ink-300',
  watch: 'bg-warning/10 text-warning',
  risk: 'bg-guava/10 text-guava',
};
/** A row's ground: the list's quiet tile, tinted when the account needs a look. */
const ROW: Record<RiskLevel, string> = {
  ok: 'bg-wash/[0.05] group-hover:bg-wash/[0.08]',
  watch: 'bg-warning/10 group-hover:bg-warning/[0.15]',
  risk: 'bg-guava/10 group-hover:bg-guava/[0.15]',
};

function VerdictIcon({ level, size = 14 }: { level: RiskLevel; size?: number }) {
  return level === 'ok' ? <CheckCircle2 size={size} aria-hidden /> : <AlertTriangle size={size} aria-hidden />;
}

/** A list row drawn as a tile: the cells share one ground, rounded at the
 * row's two ends. Kept a real table row so the columns stay a table. */
export const TILE_CELL = 'px-2.5 py-3 align-middle transition-colors first:rounded-l-[8px] first:pl-4 last:rounded-r-[8px] last:pr-4';
/** The list's column heads: quiet, on the tiles' own columns. */
export const TILE_HEAD = 'px-2.5 pb-1 text-[12px] font-normal text-ink-300 first:pl-4 last:pr-4';

/** An icon over a name and a quiet line under it — the Boros list identity. */
export function Identity({ icon, name, sub }: { icon: ReactNode; name: ReactNode; sub?: ReactNode }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2.5">
      <span className="inline-flex size-8 shrink-0 items-center justify-center">{icon}</span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-[14px] font-semibold leading-[17px] text-ink-50">{name}</span>
        {/* A space between the two lines, so they read as two words (it
            takes no room in the column). */}
        {sub && ' '}
        {sub && <span className="truncate text-[12px] leading-[15px] text-ink-500">{sub}</span>}
      </span>
    </span>
  );
}

function Row({ r }: { r: AccountRow }) {
  const cell = `${TILE_CELL} ${ROW[r.level]}`;
  // Gate's mark for the CrossEx account; a Boros account by its collateral.
  const coin = r.token?.symbol ?? /^[A-Z]{2,5}/.exec(r.name)?.[0] ?? 'USDT';
  return (
    <tr className="group">
      <td className={cell}>
        <Identity
          icon={
            r.venue === 'CrossEx' ? (
              <span className="inline-flex size-8 items-center justify-center rounded-[6px] bg-wash/[0.08]">
                <VenueIcon venue="GATE" size={20} />
              </span>
            ) : (
              <TokenIcon symbol={coin} size={32} />
            )
          }
          name={r.name}
          sub={r.venue}
        />
      </td>
      <td className={`${cell} num text-right text-[12px]`}>
        <AccountMoney availableUsd={r.availableUsd} balanceUsd={r.balanceUsd} token={r.token} />
      </td>
      <td className={`${cell} pl-10 text-[12px]`}>
        <Usage used={r.imUsed} barClass="bg-ink-400" textClass="text-ink-300" />
      </td>
      <td className={`${cell} text-[12px]`}>
        <Usage used={r.mmUsed} barClass={BAR[r.level]} textClass={TEXT[r.level]} ticks />
      </td>
    </tr>
  );
}

/** A venue's group label: its name in small caps and a rule running to the
 * edge, so CrossEx and Boros read as two separate places. */
export function VenueGroupLabel({ venue, first = false }: { venue: string; first?: boolean }) {
  return (
    <span className={`flex items-center gap-3 ${first ? '' : 'pt-4'}`}>
      <span className="whitespace-nowrap text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-500">{venue}</span>
      <span aria-hidden className="h-px flex-1 bg-wash/[0.08]" />
    </span>
  );
}

/** Top of the Accounts tab: the verdict, then every account in one format,
 * grouped by venue. Bare: the page puts it in its card. */
export function AccountsOverview() {
  const { t } = useTranslation();
  const v = useAccountsView();
  if (!v) return null;
  const groups = (['CrossEx', 'Boros'] as const).filter((venue) =>
    v.rows.some((r) => r.venue === venue) || (venue === 'Boros' && v.borosPending),
  );
  const group = (venue: 'CrossEx' | 'Boros') => {
    const rows = v.rows.filter((r) => r.venue === venue);
    const loading = venue === 'Boros' && rows.length === 0 && v.borosPending;
    if (rows.length === 0 && !loading) return null;
    return (
      <tbody key={venue}>
        <tr>
          <td colSpan={4} className="pb-0.5">
            <VenueGroupLabel venue={venue} first={venue === groups[0]} />
          </td>
        </tr>
        {rows.map((r) => (
          <Row key={r.key} r={r} />
        ))}
        {loading && (
          <tr>
            <td colSpan={4}>
              <Skeleton className="h-14 w-full rounded-[8px]" />
            </td>
          </tr>
        )}
      </tbody>
    );
  };
  return (
    <section aria-label={t('accounts.ui.title')} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-[16px] font-semibold leading-5 text-ink-50">{t('accounts.ui.title')}</h2>
        <span className={`inline-flex h-5 items-center gap-1 rounded px-1.5 text-[11px] font-semibold ${TAG[v.level]}`}>
          <VerdictIcon level={v.level} size={11} />
          {verdictText(v)}
        </span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] table-fixed border-separate border-spacing-x-0 border-spacing-y-2 text-[13px]">
          <colgroup>
            <col style={{ width: '25%' }} />
            <col style={{ width: '25%' }} />
            <col style={{ width: '25%' }} />
            <col />
          </colgroup>
          <thead>
            <tr className="text-left">
              <th className={TILE_HEAD}>{t('common.account')}</th>
              <th className={`${TILE_HEAD} text-right`}>{t('accounts.ui.availableBalance')}</th>
              <th className={`${TILE_HEAD} pl-10`} title={t('accounts.ui.imTitle')}>
                <span className="tip-label">{t('accounts.ui.imUsed')}</span>
              </th>
              <th
                className={TILE_HEAD}
                title={t('accounts.ui.mmTitle', { watch: fmtPct(WATCH_MM_USED, 0), risk: fmtPct(RISK_MM_USED, 0) })}
              >
                <span className="tip-label">{t('accounts.ui.mmUsed')}</span>
              </th>
            </tr>
          </thead>
          {group('CrossEx')}
          {group('Boros')}
        </table>
      </div>
    </section>
  );
}

/** The header, minimal: is anything at risk (and which account), then each
 * venue's available against its balance. One click opens Accounts. */
export function AccountStatusStrip({ children }: { children?: ReactNode }) {
  const { t } = useTranslation();
  const v = useAccountsView();
  const account = useAccount();
  const gateFailure = account.isError && !account.data ? (
    <button
      type="button"
      className="text-xs text-amber-400"
      onClick={() => void account.refetch()}
    >
      {t('accounts.ui.gateUnavailableRetry')}
    </button>
  ) : null;
  if (!v) return <div className="ml-auto">{gateFailure}</div>;
  const stat = (label: string, total: { availableUsd: number; balanceUsd: number } | null) =>
    total === null ? null : (
      <span className="flex items-baseline gap-1.5 whitespace-nowrap">
        <span className="text-ink-400">{label}</span>
        <span className="num font-medium text-ink-50">{fmtUsd(total.availableUsd, 0)}</span>
        <span className="num text-ink-500">/ {fmtUsd(total.balanceUsd, 0)}</span>
      </span>
    );
  return (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
      <button
        type="button"
        onClick={openAccounts}
        className="flex items-center gap-3 rounded px-1.5 py-1 text-xs hover:bg-wash/[0.06]"
        title={t('accounts.ui.stripTitle')}
      >
        {/* Healthy reads in Boros blue in the bar (green is kept for a long). */}
        <span className={`flex items-center gap-1.5 whitespace-nowrap font-medium ${v.level === 'ok' ? 'text-pastel-blue' : TEXT[v.level]}`}>
          <VerdictIcon level={v.level} size={13} />
          {v.worst
            ? t('accounts.ui.worstStrip', { venue: v.worst.venue, name: v.worst.name, pct: fmtPct(v.worst.mmUsed ?? 0, 0) })
            : t('accounts.ui.healthy')}
        </span>
        {stat('Gate', v.totals.CrossEx)}
        {stat('Boros', v.totals.Boros)}
      </button>
      {gateFailure}
      {children}
    </div>
  );
}

/** Positions: silent when healthy; one line pointing at Accounts otherwise.
 * Replaces the per-account Boros block. */
export function AccountsAlert({ view }: { view?: AccountsView | null }) {
  const { t } = useTranslation();
  const own = useAccountsView();
  const v = view ?? own;
  if (!v || v.level === 'ok') return null;
  const worst = v.worst;
  return (
    <button
      type="button"
      onClick={openAccounts}
      className={`mb-6 flex w-full items-center gap-2 rounded border px-3 py-2 text-left text-[12.5px] ${BOX[v.level]}`}
    >
      <VerdictIcon level={v.level} />
      <span className="font-semibold">{verdictText(v)}</span>
      {worst && (
        <span className="text-ink-200">
          {t('accounts.ui.worstAlert', { venue: worst.venue, name: worst.name, pct: fmtPct(worst.mmUsed ?? 0, 0) })}
        </span>
      )}
      <span className="ml-auto inline-flex items-center gap-1 text-ink-300">
        {t('accounts.ui.viewAccounts')} <ChevronRight size={12} aria-hidden />
      </span>
    </button>
  );
}
