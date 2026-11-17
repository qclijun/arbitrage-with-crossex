/**
 * The accounts view: the Gate account the app already polls, and the light
 * Boros margin read (`/boros/margin`), so the header can show it on every
 * tab without polling the whole asset view.
 */
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useAccount, useBorosMargin } from '../../api/queries';
import { useTrackedAddress } from '../trackedAddress';
import { buildAccountsView, type AccountsView } from './accountsModel';

/** Ask the shell to open the Accounts tab (it listens; see App.tsx). */
export function openAccounts(): void {
  window.dispatchEvent(new CustomEvent('crossex:open-tab', { detail: 'balances' }));
}

/** The view, plus whether either side is still on its first load (Boros is the
 * slow feed, so its rows arrive seconds after Gate's). A venue that has not
 * answered yet reads as "reading", never as an empty account. */
export function useAccountsView(): (AccountsView & { gatePending: boolean; borosPending: boolean }) | null {
  const { i18n } = useTranslation();
  const { address } = useTrackedAddress();
  const gate = useAccount();
  const acc = gate.data;
  const boros = useBorosMargin(address);
  const borosMargin = boros.data?.borosMargin;
  const borosPending = Boolean(address) && boros.isPending;
  return useMemo(() => {
    if (!acc && !borosMargin) return null;
    const built = buildAccountsView({ acc, borosMargin: borosMargin ?? [] });
    return { ...built, gatePending: !acc && gate.isPending, borosPending };
  }, [acc, gate.isPending, borosMargin, borosPending, i18n.language]);
}
