import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { normalizeEntryFloorBp } from '../../../src/core/funding/entry-floor';
import { useDealCommand } from '../api/queries';
import type { DealPair, DealReport, DealView } from '../api/types';

export function DealEntrySpread({ pair, snapshot, report }: {
  pair: DealPair; snapshot: DealView['entrySpread']; report: DealReport | null;
}) {
  const { t } = useTranslation();
  const edit = useDealCommand('entry-floor');
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  if (pair.entryFloorBp == null) return null;
  const floor = draft ?? pair.entryFloorBp;
  return <section aria-label={t('trade.deal.entrySpread')} className="mt-3 border border-line p-3 text-xs">
    <dl className="grid grid-cols-2 gap-2">
      <dt>{t('trade.deal.currentEntrySpread')}</dt><dd>{snapshot?.spreadBp == null ? 'UNKNOWN' : `${snapshot.spreadBp} bp`}</dd>
      {snapshot && <><dt>{t('trade.deal.entrySpreadObserved')}</dt><dd>{new Date(snapshot.observedAt).toLocaleTimeString()} · {snapshot.quantity}</dd></>}
      {report && <><dt>{t('trade.deal.actualEntrySpread')}</dt><dd>{report.actualEntrySpreadBp == null ? 'UNKNOWN' : `${report.actualEntrySpreadBp} bp`}</dd></>}
    </dl>
    {snapshot?.quoteFailure && <p role="status" className="mt-2 text-amber-300">
      {t('trade.deal.entryQuoteFailure', { category: snapshot.quoteFailure.category, stage: snapshot.quoteFailure.stage })}
      {snapshot.quoteFailure.httpStatus === null ? '' : ` · HTTP ${snapshot.quoteFailure.httpStatus}`}
    </p>}
    {snapshot?.pauseReason && <p role="status" className="mt-2 text-amber-300">{t(pair.mode === 'CONVERTING' ? 'trade.deal.entrySpreadConvertPaused' : 'trade.deal.entrySpreadPaused')}</p>}
    <form className="mt-2 flex flex-wrap items-center gap-2" onSubmit={event => {
      event.preventDefault();
      const value = normalizeEntryFloorBp(floor.trim());
      if (value === null) { setInvalid(true); return; }
      setInvalid(false);
      edit.mutate({ id: pair.id, body: { entryFloorBp: value } }, { onSuccess: () => setDraft(null) });
    }}>
      <label>{t('trade.deal.entrySpreadFloor')}<input aria-label={t('trade.deal.entrySpreadFloor')} className="ml-2 w-24 border border-line bg-transparent px-2 py-1 num" value={floor} onChange={event => { setDraft(event.target.value); setInvalid(false); }} /></label>
      <button type="submit" disabled={edit.isPending} className="border border-line px-2 py-1">{t('trade.deal.saveEntryFloor')}</button>
    </form>
    {invalid && <p role="alert">{t('trade.deal.invalidEntryFloor')}</p>}
    {edit.error && <p role="alert">{edit.error.message}</p>}
  </section>;
}
