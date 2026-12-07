/**
 * Available / balance in one format: the account's own coin first and the
 * dollars under it when it has a coin, plain dollars otherwise. The Accounts
 * table and the Risk venue cards both read it, so the two can never drift.
 */
import { useTranslation } from 'react-i18next';
import { fmtTokenQty, fmtUsd } from '../../lib/fmt';
import type { AccountRow } from './accountsModel';

export function AccountMoney({
  availableUsd,
  balanceUsd,
  token,
  size = 'table',
  align = 'right',
}: {
  availableUsd: number | null;
  balanceUsd: number | null;
  /** Boros: the same two figures in the account's collateral (ETH, BTC…). */
  token: AccountRow['token'];
  /** `card` is the larger figure of the Risk venue cards. */
  size?: 'table' | 'card';
  align?: 'left' | 'right';
}) {
  const { t } = useTranslation();
  const money = (usd: number | null) => (usd === null ? t('accounts.ui.na') : fmtUsd(usd));
  const main = size === 'card' ? 'text-lg' : '';
  const share = `${size === 'card' ? 'text-xs' : 'text-[11px]'} text-ink-500`;
  if (!token) {
    return (
      <span className={`num ${main}`}>
        <span className="text-ink-50">{money(availableUsd)}</span>
        <span className="text-ink-500"> / {money(balanceUsd)}</span>
      </span>
    );
  }
  return (
    <span className={`flex flex-col gap-1 leading-none ${align === 'right' ? 'items-end' : 'items-start'}`}>
      <span className={`num ${main}`}>
        <span className="text-ink-50">{fmtTokenQty(token.available, token.symbol)}</span>
        <span className="text-ink-500">
          {' '}/ {token.balance === null ? t('accounts.ui.na') : fmtTokenQty(token.balance, token.symbol)}
        </span>
      </span>
      <span className={`num ${share}`}>
        {money(availableUsd)} / {money(balanceUsd)}
      </span>
    </span>
  );
}
