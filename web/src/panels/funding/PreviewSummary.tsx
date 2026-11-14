import { useTranslation } from 'react-i18next';
import { cmp, decimal, exact } from '../../../../src/core/funding/exact';
import type { FundingPreview } from '../../api/fundingIntents';
import { TipLabel } from '../../components/Th';
import { micro } from './labels';
import { MIN_MINUTES } from '../../../../src/server/funding/book-samples/median';

const WARNINGS: Record<string, string> = {
  // 20 is the engine's TUNING.MAX_POST_ONLY_REJECTS; that conversion applies only while quoting at the best.
  'maker-expiry-converts-remainder-to-taker': 'At the maker deadline, or after 20 consecutive post-only rejects while quoting at the best, the unfilled maker remainder converts to taker.',
  'taker-ioc-has-no-price-or-cost-cap': 'Taker orders are MARKET IOC: no price or total-cost cap.',
  'one-leg-exposure-until-hedged': 'One leg is exposed until the other is hedged; a residual can remain.',
  'trading-permission-inferred-from-signed-reads': 'Trading permission is inferred from signed reads; a key without it fails only at the first order.',
  'risk-exempts-only-reconciled-floating-quantity': 'Risk exempts only the reconciled floating quantity from Boros cover; other risks stay.',
  'scenario-not-positive': 'This scenario is not positive: the daily income or the hold result is zero or negative.',
  'scenario-borrow-not-positive': 'Borrowing costs make this scenario zero or negative.',
  'borrow-cost-unknown': 'Borrowing cost is UNKNOWN; net funding, hold results and payback remain UNKNOWN. Opening is still allowed.',
};

export function warningText(code: string): string {
  const lev = /^leverage-change:(.+):(\d+)->(\d+)$/.exec(code);
  if (lev) return `Leverage on ${lev[1]} changes from ${lev[2]}x to ${lev[3]}x before any order.`;
  return WARNINGS[code] ?? code;
}

const money = (v: string | null, currency: string) => (v === null ? 'UNKNOWN' : `${v} ${currency}`);
const paybackText = (v: string) => (/^-?\d/.test(v) ? `${v} d` : v === 'unknown' ? 'UNKNOWN' : v);
const fills = (n: number) => `${n} fill${n === 1 ? '' : 's'}`;
const execText = (t: FundingPreview['executionTime']['short']) => (t ? `${t.medianMs} / ${t.maxMs} ms · ${fills(t.samples)}` : 'UNKNOWN');

const SLOW_HEDGE_MS = 300;

/** A non-blocking nudge when the hedge venue fills ≥SLOW_HEDGE_MS slower (median) than the maker venue; it never changes the legs. */
function slowHedgeHint(preview: FundingPreview): string | null {
  const { legs } = preview.content;
  const [h, m] = legs.short.role === 'hedge' ? (['short', 'long'] as const) : (['long', 'short'] as const);
  const hedge = preview.executionTime[h];
  const maker = preview.executionTime[m];
  if (!hedge || !maker || hedge.medianMs - maker.medianMs < SLOW_HEDGE_MS) return null;
  return `Hedge leg ${legs[h].venue} fills slower than ${legs[m].venue} (median ${hedge.medianMs} ms over ${fills(hedge.samples)}`
    + ` vs ${maker.medianMs} ms over ${fills(maker.samples)}); consider making ${legs[h].venue} the maker leg.`;
}

/** Everything the user confirms, exactly as the server bound it. The scenarios' fixed assumptions
 * sit in the Scenario header's tip, not as small print under every preview. */
export function PreviewSummary({ preview }: { preview: FundingPreview }) {
  const { t } = useTranslation();
  const c = preview.content;
  const spread = c.entrySpreadBp == null ? null : exact(c.entrySpreadBp);
  const floor = c.entryFloorBp == null ? null : exact(c.entryFloorBp);
  const belowFloor = spread !== null && floor !== null && cmp(spread, floor) < 0;
  const median = c.entryMedian.status === 'known' ? exact(c.entryMedian.medianBp) : null;
  // Green at or above the pair's typical entry, red below it, grey with nothing to compare.
  const spreadTone = spread === null || median === null ? 'text-ink-400' : cmp(spread, median) >= 0 ? 'text-positive' : 'text-negative';
  const slowHedge = slowHedgeHint(preview);
  const estimate = c.makerPricing === 'best' && <span className={micro}> · estimate; fills at the same-side best when it fills</span>;
  const assumptions = `Scenarios use the current book and fees; they are not a cost cap or a promise. The conversion row assumes the whole maker leg converts.\nFX ${c.fx} · borrow ${c.borrow} · amounts in ${c.currency}`;
  return (
    <section aria-label="Preview" className="flex flex-col gap-4 rounded border border-ink-700 p-4 [&_td]:py-1 [&_th]:pb-1 [&_th]:font-normal">
      <p className="flex flex-wrap gap-x-5 gap-y-1">
        <span>
          Quantity <span className="num font-semibold text-ink-50">{c.quantity ?? 'UNKNOWN'} {c.underlying}</span>
          {c.quantity !== c.quantityInput && <span className={micro}> · you typed {c.quantityInput} {c.underlying}{c.rounding && ` (${c.rounding})`}</span>}
        </span>
        <span>Maker price <span className="num font-semibold text-ink-50">{c.makerPrice ?? 'UNKNOWN'}</span>{estimate}</span>
        <span>{t('funding.entrySpreadLabel')} <span className={`num font-semibold ${spreadTone}`}>{spread === null ? 'UNKNOWN' : `${decimal(spread, 2)} bp`}</span></span>
        <span title={t('funding.entryMedianTip', { minutes: MIN_MINUTES })}>{t('funding.entryMedianLabel')} <span className="num font-semibold text-ink-50">{median === null
          ? <span className="text-ink-400">{t('funding.entryMedianNone')}</span> : `${decimal(median, 2)} bp`}</span></span>
        <span>{t('funding.entryFloorLabel')} <span className="num font-semibold text-ink-50">{floor === null ? 'UNKNOWN' : `${decimal(floor, 2)} bp`}</span></span>
        <span>Daily net funding <span className="num font-semibold text-ink-50">{money(c.amounts.daily, c.currency)}</span></span>
      </p>
      {belowFloor && <p role="status" className="text-warning">{t('funding.entryBelowFloor')}</p>}
      <table aria-label="Legs" className="w-full">
        <thead className={`text-left ${micro}`}><tr><th>Leg</th><th>Role</th><th>Leverage</th><th>Margin</th><th>Fees maker / taker</th>
          <th><TipLabel title="This venue's past CrossEx market IOC orders, exchange create to fill">Taker fill median / max</TipLabel></th></tr></thead>
        <tbody>
          {(['short', 'long'] as const).map((side) => {
            const leg = c.legs[side];
            const fee = c.fees[side];
            return (
              <tr key={side} className="border-t border-ink-800">
                <td>{side}</td><td>{leg.role}</td><td>{leg.leverage}x</td><td className="num">{money(leg.margin ?? null, c.currency)}</td>
                <td className="num">{fee ? `${fee.maker} / ${fee.taker}` : 'UNKNOWN'}</td>
                <td className="num">{execText(preview.executionTime[side])}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {slowHedge && <p role="status" className="text-amber-300">{slowHedge}</p>}
      <table aria-label="Cost scenarios" className="w-full">
        <thead className={`text-left ${micro}`}>
          <tr><th><TipLabel title={assumptions}>Scenario</TipLabel></th><th>One-time costs{estimate}</th><th>Hold {c.holdDays} d result</th><th>Payback</th></tr>
        </thead>
        <tbody>
          <tr className="border-t border-ink-800">
            <td>Maker fills, hedge taker</td><td className="num">{money(c.amounts.normalOneTime, c.currency)}</td>
            <td className="num">{money(c.amounts.normalHold, c.currency)}</td><td className="num">{paybackText(c.payback.normal)}</td>
          </tr>
          <tr className="border-t border-ink-800">
            <td>Maker remainder converts to taker</td><td className="num">{money(c.amounts.conversionOneTime, c.currency)}</td>
            <td className="num">{money(c.amounts.conversionHold, c.currency)}</td><td className="num">{paybackText(c.payback.conversion)}</td>
          </tr>
        </tbody>
      </table>
      {preview.blockers.length > 0 && (
        <div role="alert" className="text-guava">
          <p className="font-semibold">Cannot be accepted:</p>
          <ul className="list-disc pl-4">{preview.blockers.map((b) => <li key={b.code}>{b.message}</li>)}</ul>
        </div>
      )}
    </section>
  );
}
