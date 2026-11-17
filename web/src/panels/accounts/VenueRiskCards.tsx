/**
 * The two venue cards at the top of the Risk page: what Gate CrossEx and
 * Boros hold, and the numbers that decide a liquidation — IM used and MM used.
 * Read from the same view as the Accounts card, so the Risk page and the
 * Accounts tab can never disagree; every account liquidates at 100% MM used.
 */
import { useTranslation } from 'react-i18next';
import { fmtUsd } from '../../lib/fmt';
import { BAR, TEXT, Usage } from './MarginUsage';
import type { AccountRow } from './accountsModel';
import { useAccountsView } from './useAccountsView';

const VENUES = [
  { venue: 'CrossEx', title: 'accounts.ui.gateAccount', figure: 'accounts.ui.marginBalance' },
  { venue: 'Boros', title: 'accounts.ui.boros', figure: 'accounts.ui.equity' },
] as const;

function Card({
  title,
  figure,
  rows,
  balanceUsd,
  pending,
}: {
  title: string;
  figure: string;
  rows: AccountRow[];
  balanceUsd: number | null;
  /** The read has not arrived yet, so an empty card is not an empty account. */
  pending: boolean;
}) {
  const { t } = useTranslation();
  return (
    <section aria-label={title} className="rounded-xl border border-ink-700 bg-ink-900 p-5">
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-sm text-ink-300">{title}</p>
        {rows.length > 1 && (
          <p className="num text-xs text-ink-500">{t('accounts.ui.accountsCount', { count: rows.length })}</p>
        )}
      </div>
      <p className="num mt-2 text-2xl text-ink-50">
        {balanceUsd === null ? (
          <span className="text-base text-ink-500">{t('accounts.ui.unknownValue')}</span>
        ) : (
          fmtUsd(balanceUsd)
        )}
      </p>
      <p className="mt-1 text-xs text-ink-500">{figure}</p>
      <div className="mt-3 space-y-2">
        {rows.length === 0 ? (
          <p className="text-xs text-ink-500">{t(!pending ? 'accounts.ui.noAccount' : 'accounts.ui.reading')}</p>
        ) : (
          rows.map((r) => (
            <div key={r.key} className="space-y-1">
              {rows.length > 1 && <p className="text-xs text-ink-500">{r.name}</p>}
              <Usage
                label={t('accounts.ui.imUsed')}
                used={r.imUsed}
                barClass="bg-info"
                textClass="text-ink-200"
                stretch
              />
              <Usage
                label={t('accounts.ui.mmUsed')}
                used={r.mmUsed}
                barClass={BAR[r.level]}
                textClass={TEXT[r.level]}
                ticks
                stretch
              />
            </div>
          ))
        )}
      </div>
    </section>
  );
}

/** Both venue cards, as grid items of the caller's grid. */
export function VenueRiskCards() {
  const { t } = useTranslation();
  const view = useAccountsView();
  return (
    <>
      {VENUES.map(({ venue, title, figure }) => (
        <Card
          key={venue}
          title={t(title)}
          figure={t(figure)}
          rows={view?.rows.filter((r) => r.venue === venue) ?? []}
          balanceUsd={view?.totals[venue]?.balanceUsd ?? null}
          pending={venue === 'Boros' ? (view?.borosPending ?? true) : (view?.gatePending ?? true)}
        />
      ))}
    </>
  );
}
