import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { normalizeEntryFloorBp } from '../../../src/core/funding/entry-floor';
import { cmp, exact, sign } from '../../../src/core/funding/exact';
import { underlyingOf } from '../../../src/core/funding/spreads';
import { entrySpreadBp } from '../../../src/engine/entry-spread';
import { defaultEntryFloorBp, ENTRY_FLOOR_OFFSET_BP } from '../../../src/server/funding/entry-floor';
import type { ActionInput, PreviewResult } from '../api/types';
import { parseSymbol } from '../lib/fmt';
import { restOffsetPrice } from './makerPrice';
import { readPendingEntryFloor } from './pendingBasket';

type MakerPricing = 'best' | 'touch' | 'fixed';

/** Resolver and book adapters use base quantity; contractSize scales sizes, not prices.
 * Follow v1's USD/USDT/USDC parity assumption, without normalizing multiplier coins. */
function reliableSpread(actions: ActionInput[] | null, previews: PreviewResult[] | null | undefined, pricing: MakerPricing): {
  spread: string | null;
  hedgeTick: string | null;
  hedgePrice: string | null;
} {
  const empty = { spread: null, hedgeTick: null, hedgePrice: null };
  if (!actions || !previews || actions.length !== 2 || previews.length !== 2) return empty;
  const makerIndex = actions.findIndex((a) => a.kind === 'open-limit' && a.pairRole === 'maker');
  const hedgeIndex = actions.findIndex((a) => a.kind === 'open-market' && a.pairRole === 'hedge');
  if (makerIndex < 0 || hedgeIndex < 0) return empty;
  const maker = previews[makerIndex];
  const hedge = previews[hedgeIndex];
  const estimate = hedge.fillEstimate;
  const a = parseSymbol(maker.symbol);
  const b = parseSymbol(hedge.symbol);
  const stable = (quote: string) => ['USD', 'USDT', 'USDC'].includes(quote);
  if (a.business !== 'FUTURE' || b.business !== 'FUTURE' || a.base !== b.base ||
    underlyingOf(a.base).multiplier !== 1 || !stable(a.quote) || !stable(b.quote) ||
    maker.side === hedge.side || !estimate || estimate.source !== 'venue-orderbook' ||
    estimate.venue.toUpperCase() !== b.exchange || estimate.partialDepth ||
    !Number.isFinite(estimate.avgPrice) || estimate.avgPrice <= 0) return empty;
  const quantities = [maker.qty, hedge.qty, estimate.qty].map(exact);
  const qty = quantities[0];
  if (!qty || sign(qty) <= 0 || quantities.some((q) => !q || cmp(qty, q) !== 0)) return empty;
  const book = maker.restEstimate;
  if (pricing !== 'fixed' && (!book || !Number.isFinite(book.bestBid) || !Number.isFinite(book.bestAsk) ||
    book.bestBid <= 0 || book.bestAsk <= book.bestBid)) return empty;
  const priceA = pricing === 'fixed' ? maker.price : String(pricing === 'best'
    ? maker.side === 'BUY' ? book!.bestBid : book!.bestAsk
    : restOffsetPrice(book!, maker.side === 'BUY'));
  const hedgePrice = String(estimate.avgPrice);
  return {
    spread: entrySpreadBp(maker.side, priceA, hedgePrice),
    hedgeTick: hedge.rule?.tickSize ?? null,
    hedgePrice,
  };
}

interface Draft { stage: string; value: string; intentKey: string }

/** An untouched default belongs to this staged intent, not to the polling book.
 * Pending requests restore their exact confirmed floor alongside their dedup ID. */
export function usePairEntryFloor(enabled: boolean, intent: string, stage: string, actions: ActionInput[] | null, previews: PreviewResult[] | null | undefined, pricing: MakerPricing) {
  const { spread, hedgeTick, hedgePrice } = enabled
    ? reliableSpread(actions, previews, pricing)
    : { spread: null, hedgeTick: null, hedgePrice: null };
  // All new confirmations belong to this stage. A remount of an unresolved
  // request restores its complete persisted key instead of adopting this one.
  const keyPrefix = useMemo(() => `${intent}|entry-floor:${crypto.randomUUID()}`, [intent, stage]);
  const autoKey = `${keyPrefix}:auto`;
  const stageKey = `${intent}|${stage}`;
  const [draft, setDraft] = useState<Draft | null>(null);
  const current = draft?.stage === stageKey ? draft : null;
  const recovered = enabled && !current ? readPendingEntryFloor(intent) : null;
  const value = current?.value ?? (enabled ? recovered?.entryFloorBp ?? defaultEntryFloorBp(spread, null, { tick: hedgeTick, price: hedgePrice }) ?? '' : '');
  const intentKey = enabled ? current?.intentKey ?? recovered?.intentKey ?? autoKey : intent;
  useEffect(() => {
    if (enabled && !current && value !== '') setDraft({ stage: stageKey, value, intentKey });
  }, [enabled, current, stageKey, value, intentKey]);
  return {
    enabled, spread, value,
    floor: enabled ? normalizeEntryFloorBp(value) : null,
    intentKey,
    edit: (next: string) => setDraft({ stage: stageKey, value: next, intentKey: `${keyPrefix}:${next}` }),
  };
}

export function PairEntryFloor({ control }: { control: ReturnType<typeof usePairEntryFloor> }) {
  const { t } = useTranslation();
  if (!control.enabled) return null;
  const spread = control.spread === null ? null : exact(control.spread);
  const floor = control.floor === null ? null : exact(control.floor);
  return <div className="my-3 flex flex-col gap-2 text-xs">
    <p>{t('funding.entrySpreadLabel')} <span className="num">{control.spread === null ? 'UNKNOWN' : `${control.spread} bp`}</span></p>
    <label className="flex flex-col gap-1">
      {t('funding.entryFloorLabel')}
      <input className="num rounded border border-ink-600 bg-ink-900 px-2 py-1" inputMode="decimal" value={control.value} onChange={(e) => control.edit(e.target.value)} title={t('funding.entryFloorTip', { offset: ENTRY_FLOOR_OFFSET_BP })} />
    </label>
    {floor && (!spread || cmp(spread, floor) < 0) && <p role="status" className="text-amber-300">{t(spread ? 'funding.entryBelowFloor' : 'funding.entryUnknownFloor')}</p>}
  </div>;
}
