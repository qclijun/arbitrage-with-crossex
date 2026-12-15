import { useTranslation } from 'react-i18next';
import { FINAL_MODES } from '../../api/fundingIntents';
import type { RotateReceipt } from '../../api/fundingRotate';
import { fmtTime, toDate } from '../../lib/fmt';
import { useTradeFlowOptional } from '../../trade/TradeFlow';
import type { Submission } from '../funding/FundingSubmissions';
import { decimalSign } from '../funding/labels';

export function RotateReceiptView({ receipt, onDismiss }: { receipt: RotateReceipt; onDismiss?: () => void }) {
  const { t } = useTranslation();
  const flow = useTradeFlowOptional();
  const { deal, content } = receipt;
  const done = FINAL_MODES.has(deal.mode);
  const oldAvg = content.legs.old.role === 'maker' ? deal.aAvgFill : deal.bAvgFill;
  const newAvg = content.legs.new.role === 'maker' ? deal.aAvgFill : deal.bAvgFill;
  const oldText = oldAvg ? `${deal.oldFilled} (${t('rotate.receipt.avgPrice', { price: oldAvg })})` : deal.oldFilled;
  const newText = newAvg ? `${deal.newFilled} (${t('rotate.receipt.avgPrice', { price: newAvg })})` : deal.newFilled;

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-ink-700 bg-ink-900/60 p-3 text-[12px]">
      <p role="status" className="font-medium text-grass">
        {t('rotate.receipt.accepted', { intentId: receipt.intentId, dealId: receipt.dealId })}
      </p>
      <p className="text-[11.5px] text-ink-300">
        {t(receipt.toAction === 'add' ? 'rotate.receipt.sliceTransferAdd' : 'rotate.receipt.sliceTransfer', {
          from: receipt.fromSliceId,
          to: receipt.toSliceId,
        })}
      </p>
      <table aria-label={t('rotate.receipt.accepted', { intentId: receipt.intentId, dealId: receipt.dealId })} className="w-full text-[11.5px]">
        <tbody>
          <tr><td className="pr-3 text-ink-400">{t('rotate.receipt.mode')}</td><td className="num text-ink-100">{deal.mode}</td></tr>
          <tr><td className="pr-3 text-ink-400">{t('rotate.receipt.targetQty')}</td><td className="num text-ink-100">{deal.targetQty}</td></tr>
          <tr><td className="pr-3 text-ink-400">{t('rotate.receipt.oldLegProgress')}</td><td className="num text-ink-100">{oldText}</td></tr>
          <tr><td className="pr-3 text-ink-400">{t('rotate.receipt.newLegProgress')}</td><td className="num text-ink-100">{newText}</td></tr>
          <tr><td className="pr-3 text-ink-400">{t('rotate.receipt.migratedQty')}</td><td className="num text-ink-100">{deal.migratedQty}</td></tr>
          {deal.entryFloorBp != null && deal.entrySpread?.pauseReason && (
            <tr>
              <td className="pr-3 text-ink-400">{t('rotate.receipt.entrySpreadLabel')}</td>
              <td role="status" className="text-warning">
                {t(deal.mode === 'CONVERTING' ? 'rotate.receipt.entryFloorConvertPaused' : 'rotate.receipt.entryFloorPaused')}
              </td>
            </tr>
          )}
          {deal.haltReason && (
            <tr><td className="pr-3 text-ink-400">{t('rotate.receipt.haltReason')}</td><td className="text-guava">{deal.haltReason}</td></tr>
          )}
        </tbody>
      </table>

      {deal.orders.length > 0 && (
        <table aria-label={t('rotate.receipt.ordersTitle')} className="w-full text-[11px] text-ink-300">
          <tbody>
            {deal.orders.map((o) => (
              <tr key={o.clientId} className={o.quarantinedStatus !== null ? 'text-guava' : 'border-t border-ink-850'}>
                <td className="py-1 pr-2">
                  {t(o.leg === 'A' ? 'rotate.receipt.orderLegMaker' : 'rotate.receipt.orderLegHedge', { kind: o.kind })}
                </td>
                <td className="num py-1 pr-2">{o.cumQty}/{o.qty}</td>
                <td className="py-1 pr-2">{o.state}</td>
                <td className="py-1">
                  {o.quarantinedStatus !== null ? t('rotate.receipt.quarantined', { status: o.quarantinedStatus }) : (o.closeReason ?? o.venueReason ?? '')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {done && decimalSign(deal.filledGap) !== 0 && (
        <p role="alert" className="text-[11.5px] text-warning">{t('rotate.receipt.filledGapWarning', { gap: deal.filledGap })}</p>
      )}
      {done && decimalSign(deal.aUnfilled) === 1 && (
        <p className="text-[11.5px] text-warning">{t('rotate.receipt.unfilledWarning', { unfilled: deal.aUnfilled })}</p>
      )}
      {!done && (
        <p className="text-[11px] text-ink-400">
          {t(deal.mode === 'STOPPING' || deal.mode === 'HALTED' ? 'rotate.receipt.stoppingNote' : 'rotate.receipt.runningNote')}
        </p>
      )}

      <div className="flex gap-3 text-[11.5px]">
        {flow && (
          <button type="button" className="text-info underline" onClick={() => flow.openDeal(receipt.dealId)}>
            {t('rotate.receipt.openDeal')}
          </button>
        )}
        {done && onDismiss && (
          <button type="button" className="text-ink-300 underline" onClick={onDismiss}>
            {t('rotate.receipt.dismiss')}
          </button>
        )}
      </div>
    </div>
  );
}

export function RotateSubmissionCard({ submission, onDismiss }: { submission: Submission; onDismiss: (intentId: string) => void }) {
  const { t } = useTranslation();
  const { record, state } = submission;
  const id = record.body.intentId;
  if (state.kind === 'accepted' && 'fromSliceId' in state.receipt) {
    return <RotateReceiptView receipt={state.receipt} onDismiss={() => onDismiss(id)} />;
  }
  const msg = state.kind === 'sending'
    ? t('rotate.receipt.sending', { id })
    : state.kind === 'checking'
      ? t('rotate.receipt.checking', { id })
      : state.kind === 'pending'
        ? (state.until !== null
            ? t('rotate.receipt.pendingUntil', { id, time: fmtTime(toDate(state.until)) })
            : t('rotate.receipt.pending', { id }))
        : state.kind === 'lookup-failed'
          ? t('rotate.receipt.lookupFailed', { id, error: state.error })
          : '';
  return <p role="alert" className="rounded border border-warning/40 bg-warning/10 p-2 text-[12px] text-warning">{msg}</p>;
}
