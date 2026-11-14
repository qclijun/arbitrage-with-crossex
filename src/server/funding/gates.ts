/**
 * The account-side gates of a funding acceptance (ticket 12), pure over one
 * evidence round: position and execution conflicts on both contracts, and
 * margin. An unread source is a
 * blocker, never a pass.
 */
import type { CrossexAccount } from 'gate-api';
import { add, cmp, decimal, div, exact, mul, type Exact } from '../../core/funding/exact';
import type { FundingScenario, Side } from '../../core/funding/scenario';
import type { Reconciliation } from '../../engine/slice-reconcile';
import { fx } from '../../engine/fx';

export interface Blocker { code: string; message: string }

/** The slice ledger and engine, as the gates see them. */
export interface LedgerView {
  /** null when no slice has ever tracked the contract. */
  reconcile(contract: string, actual: string): Reconciliation | null;
  activeDeals(contracts: string[]): string[];
}

/** Opening a short sells: its net goes negative. */
const SIGN: Record<Side, 1n | -1n> = { short: -1n, long: 1n };

export function positionBlockers(
  contracts: Record<Side, string>,
  positions: Map<string, string> | null,
  openOrders: Set<string> | null,
  ledger: LedgerView,
): Blocker[] {
  const out: Blocker[] = [];
  const no = (code: string, message: string) => out.push({ code, message });
  const deals = ledger.activeDeals(Object.values(contracts));
  if (deals.length) no('active-deal', `an unfinished deal already works these contracts (${deals.join(', ')})`);
  if (!openOrders) no('open-orders-unknown', 'open orders could not be read');
  if (!positions) no('positions-unknown', 'positions could not be read');
  for (const side of ['short', 'long'] as const) {
    const contract = contracts[side].toUpperCase();
    if (openOrders?.has(contract)) no('open-order', `an open order is working on ${contract}`);
    if (!positions) continue;
    const held = positions.get(contract) ?? '0';
    const heldFx = fx(held);
    if (heldFx !== 0n && (heldFx > 0n ? 1n : -1n) !== SIGN[side]) {
      no('opposite-position', `${contract} holds ${held}, opposite to this ${side} leg; opening would first reduce it`);
      continue;
    }
    // A same-side position no slice owns may be shared: an untracked contract
    // starts its book at the fresh reading, which stays unattributed, and the
    // new slice owns only its own fills. A tracked contract must reconcile
    // exactly, so any change outside the ledger since still blocks.
    const rec = ledger.reconcile(contract, held);
    if (rec !== null && rec.status !== 'reconciled') {
      no('contract-unreconciled',
        `${contract} is ${rec.status} in the slice ledger (explains ${rec.explained}, holds ${held}, unattributed ${rec.unattributed})`);
    }
  }
  return out;
}

/** Initial margin at the confirmed leverage, plus both legs' taker fee, must
 * fit the available margin. Amounts in the scenario's common currency. */
export function marginBlocker(
  account: CrossexAccount | null,
  scenario: FundingScenario,
  leverage: Record<Side, string>,
  takers: Record<Side, string> | null,
): Blocker | null {
  const available = account ? exact(account.availableMargin ?? '') : null;
  const legs = (['short', 'long'] as const).map((side) => {
    const notional = scenario.legs[side].notional;
    const n = notional.status === 'known' ? exact(notional.value) : null;
    return { n, lev: exact(leverage[side]), fee: takers ? exact(takers[side]) : null };
  });
  if (!available || legs.some((l) => !l.n || !l.lev || !l.fee)) {
    return { code: 'margin-unknown', message: 'available margin or the position notional could not be established' };
  }
  const required = legs.reduce<Exact>((acc, l) => add(acc, add(div(l.n!, l.lev!), mul(l.n!, l.fee!))), { n: 0n, d: 1n });
  if (cmp(required, available) > 0) {
    return { code: 'margin-insufficient',
      message: `needs ${decimal(required, 2)} ${scenario.currency} of margin with fee reserve; ${decimal(available, 2)} is available` };
  }
  return null;
}
