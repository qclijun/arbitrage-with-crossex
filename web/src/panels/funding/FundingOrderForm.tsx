import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { ACKNOWLEDGED } from '../../../../src/server/funding/acknowledged';
import { ENTRY_FLOOR_OFFSET_BP } from '../../../../src/server/funding/entry-floor';
import type { HistoryDays } from '../../../../src/core/funding/history';
import type { BoardRow } from '../../api/fundingOpportunities';
import { useSymbolDetail, useVenueTouch } from '../../api/queries';
import { HoldToConfirmButton } from '../../components/HoldToConfirmButton';
import { TipLabel } from '../../components/Th';
import { fmtUsd } from '../../lib/fmt';
import { SubmissionCard } from './FundingReceiptView';
import { useFundingSubmissions } from './FundingSubmissions';
import { decimalSign, MANUAL_OFF_TEXT, micro } from './labels';
import { DEFAULT_NOTIONAL_USD, leverageFor, quantityFor, TIMEOUT_RANGE, type OrderDraft } from './orderDraft';
import { PreviewSummary, warningText } from './PreviewSummary';
import { useFundingOrder, type OrderStage } from './useFundingOrder';

const input = 'input num h-[26px] w-full !px-2 !py-0 text-[11px]';

function Field({ label, value, error, disabled, onChange, placeholder, tip, hint }: {
  label: string; value: string; error?: string; disabled: boolean; onChange: (v: string) => void; placeholder?: string; tip?: string; hint?: string;
}) {
  const noteId = useId();
  const shown = value !== '' && error ? error : hint;
  return (
    <label className={`flex flex-col gap-0.5 ${micro}`}>
      {tip ? <TipLabel className="self-start" title={tip}>{label}</TipLabel> : label}
      <input type="text" inputMode="decimal" autoComplete="off" aria-label={label} value={value} disabled={disabled} placeholder={placeholder}
        aria-invalid={value !== '' && !!error} aria-describedby={shown ? noteId : undefined} onChange={(e) => onChange(e.target.value)} className={input} />
      {shown && <span id={noteId} className={shown === hint ? 'whitespace-nowrap' : 'text-guava'}>{shown}</span>}
    </label>
  );
}

/** The venue's cap, shown only once the value moves off it (the default is the cap).
 * A leg whose read is still in flight says nothing: the default may yet land. A read
 * that settles without a positive cap leaves the field blank, so it says that instead. */
const maxHint = (max: number | undefined, value: string, pending: boolean) => {
  if (pending) return undefined;
  const cap = leverageFor(max);
  if (!cap) return value === '' ? 'CrossEx sent no leverage cap, type one' : undefined;
  return value !== cap ? `max ${cap}×` : undefined;
};

type TextField = Exclude<keyof OrderDraft, 'makerLeg'>;

/** The typed fields in form order; `makerLeg` is the radio pair below them. */
const fieldsFor = (underlying: string, floorLabel: string, floorTip: string): { key: TextField; label: string; placeholder?: string; tip?: string }[] => [
  { key: 'quantity', label: `Quantity (${underlying})` },
  { key: 'leverageShort', label: 'Short leverage' },
  { key: 'leverageLong', label: 'Long leverage' },
  { key: 'entryFloorBp', label: floorLabel, placeholder: 'preview', tip: floorTip },
  { key: 'makerPrice', label: 'Maker price', placeholder: 'best' },
  { key: 'timeoutSec', label: 'Maker timeout (s)', tip: `${TIMEOUT_RANGE.min}–${TIMEOUT_RANGE.max} s, ${TIMEOUT_RANGE.default} by default.` },
  { key: 'holdDays', label: 'Hold days', tip: 'Only shapes the cost scenarios below.' },
];

type FormProps = {
  row: BoardRow; days: HistoryDays; snapshotId: string; admissionOpen: boolean; holdMs?: number; acceptTimeoutMs?: number; now?: () => number;
};

/**
 * Open this exact pair (ticket 13): the draft starts previewable — $10k per
 * leg at the short leg's mid, each leg's max leverage, short as maker, 30 hold
 * days — and the user edits any of it, previews through ticket 12, confirms
 * what the server bound, and holds to accept. The server re-checks everything;
 * this form never decides admission. An intent sent for this pair is shown, by
 * its id, in place of a new draft (ticket 14).
 */
/** The line beside Hold to open: why the preview cannot be held, or how long it can. */
function holdStatus(stage: OrderStage, o: { invalid: boolean; blocked: boolean; expired: boolean; clock: number }): string {
  if (stage.kind === 'preview' && stage.stale) {
    if (o.invalid) return 'Fix the inputs to preview again.';
    if (o.blocked) return 'Previews resume once unblocked.';
    return stage.error ? 'Retrying shortly.' : 'Inputs changed — recalculating…';
  }
  if (o.expired) return 'Preview expired — preview again.';
  return stage.kind === 'preview' ? `Valid for ${Math.max(0, Math.ceil((stage.deadline - o.clock) / 1000))} s.` : '';
}

export function FundingOrderForm({ row, days, snapshotId, admissionOpen, holdMs, acceptTimeoutMs, now = Date.now }: FormProps) {
  const { t } = useTranslation();
  const submissions = useFundingSubmissions();
  const sent = submissions.forCandidate(row.id);
  // The draft's state outlives a sent intent (a refusal returns to it), but its
  // default reads run only while the draft is on screen.
  const drafting = sent.length === 0 && !!row.short.symbol && !!row.long.symbol;
  // Opportunities defaults: $10k per leg priced off the short leg's touch, each leg at its max leverage.
  const book = useVenueTouch(drafting ? row.short.symbol : null);
  const shortDetail = useSymbolDetail(drafting ? row.short.symbol : null);
  const longDetail = useSymbolDetail(drafting ? row.long.symbol : null);
  const shortMax = shortDetail.data?.leverageMax;
  const longMax = longDetail.data?.leverageMax;
  const mid = book.data?.mid;
  const order = useFundingOrder({ row, days, snapshotId, now, acceptTimeoutMs, suggested: {
    quantity: quantityFor(DEFAULT_NOTIONAL_USD, mid), leverageShort: leverageFor(shortMax), leverageLong: leverageFor(longMax) } });
  const { draft, errors, stage } = order;
  const blocked = submissions.blocked;
  if (sent.length) {
    return <div>{sent.map((s) => <SubmissionCard key={s.record.body.intentId} submission={s} onDismiss={submissions.dismiss} />)}</div>;
  }
  if (!row.short.symbol || !row.long.symbol) {
    return <p className={micro}>This pair cannot be opened: a leg has no proven CrossEx symbol.</p>;
  }
  const frozen = order.locked;
  const fields = fieldsFor(row.underlying, t('funding.entryFloorLabel'), t('funding.entryFloorMedianTip', { offset: ENTRY_FLOOR_OFFSET_BP }));
  const needs = fields.filter((f) => errors[f.key]).map((f) => `${f.label} — ${errors[f.key]}`);
  const qty = Number(draft.quantity);
  const hints: Partial<Record<keyof OrderDraft, string>> = {
    quantity: mid ? (errors.quantity ? `short mid ${fmtUsd(mid)}` : `≈ ${fmtUsd(qty * mid, 0)} at short mid`) : book.isError ? 'no price read' : undefined,
    leverageShort: maxHint(shortMax, draft.leverageShort, shortDetail.isPending),
    leverageLong: maxHint(longMax, draft.leverageLong, longDetail.isPending),
  };
  const preview = stage.kind === 'preview' || stage.kind === 'sending' ? stage.preview : null;
  const historySign = decimalSign(row.windows.find((w) => w.days === days)?.netTotal);
  const negativeHistory = historySign === 0 || historySign === -1;
  const { stale } = order;
  const canHold = stage.kind === 'preview' && !stale && !!stage.preview.previewId && !order.expired && admissionOpen && !blocked;

  // Two columns, as in Open this strategy: the draft on the left, and on the right everything the
  // hold confirms, so the bound preview and its confirm button are read together without scrolling.
  return (
    <div aria-label="Open this pair" role="group" className="grid grid-cols-[264px_minmax(0,1fr)] items-start gap-x-6 gap-y-3 text-[12px]">
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-x-3 gap-y-3">
          {fields.map((f) => (
            <Field key={f.key} label={f.label} value={draft[f.key]} error={errors[f.key]} disabled={frozen} placeholder={f.placeholder}
              tip={f.tip} hint={hints[f.key]} onChange={(v) => order.edit(f.key, v)} />
          ))}
        </div>
        <fieldset className="flex flex-col gap-1" disabled={frozen}>
          <legend className={micro}>Maker leg</legend>
          {(['short', 'long'] as const).map((side) => (
            <label key={side} className="flex items-center gap-1.5">
              <input type="radio" className="chk" name={`maker-${row.id}`} checked={draft.makerLeg === side} onChange={() => order.edit('makerLeg', side)}
                aria-label={`Maker: ${side} ${row[side].venue}`} />
              {side} {row[side].venue} {row[side].contractId}
            </label>
          ))}
        </fieldset>
        <div>
          {/* An incomplete draft is aria-disabled, not disabled: the button stays focusable, so its
              hover/focus tip (also its accessible description) says why. Nothing is printed on the page. */}
          <button type="button" className="btn aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent"
            disabled={frozen || stage.kind === 'previewing'} aria-disabled={needs.length > 0 || undefined}
            title={needs.length > 0 && !frozen ? ['Preview needs', ...needs].join('\n') : undefined}
            onClick={() => void order.requestPreview()}>
            Preview
          </button>
        </div>
        {/* Admission is a page state, not a preview state: it is said here, before the
            preview, so a closed page never looks like a draft that cannot be filled. */}
        {!admissionOpen && <p className={micro}>{MANUAL_OFF_TEXT}</p>}
        {stage.kind === 'draft' && stage.message && <p role="alert" className="text-guava">{stage.message}</p>}
      </div>
      <div className="flex min-w-0 flex-col gap-4">
        {!preview && (
          <p className={`rounded border border-ink-700 bg-wash/[0.05] p-4 ${micro}`}>Preview to see the legs and costs you confirm.</p>
        )}
        {preview && (
          <>
            {stage.kind === 'preview' && stage.notice && <p role="alert" className="text-warning">{stage.notice}</p>}
            {stage.kind === 'preview' && stage.error && <p role="alert" className="text-guava">{stage.error}</p>}
            <div className={stale ? 'opacity-50' : undefined}><PreviewSummary preview={preview} /></div>
            {(negativeHistory || preview.content.warnings.includes('scenario-not-positive')) && (
              <p role="alert" className="font-semibold text-warning">
                {negativeHistory ? `The ${days}d historical spread is zero or negative. ` : ''}You may still confirm, at your own risk.
              </p>
            )}
            <ul className="list-disc space-y-0.5 pl-4 text-ink-300">
              {preview.content.warnings.filter((w) => !ACKNOWLEDGED.includes(w)).map((w) => <li key={w}>{warningText(w)}</li>)}
            </ul>
            {preview.content.warnings.some((w) => ACKNOWLEDGED.includes(w)) && (
              <TipLabel className={`self-start ${micro}`} title={preview.content.warnings.filter((w) => ACKNOWLEDGED.includes(w)).map(warningText).join('\n')}>
                Execution risks
              </TipLabel>
            )}
            <div className="flex items-center gap-3">
              <HoldToConfirmButton onConfirm={() => void order.confirm()} onHoldChange={order.setHolding} disabled={!canHold} holdMs={holdMs}
                confirmKey={preview.previewId ?? undefined}>
                Hold to open
              </HoldToConfirmButton>
              <p className={micro}>
                {holdStatus(stage, { invalid: needs.length > 0, blocked: !!blocked, expired: order.expired, clock: order.clock })}
              </p>
            </div>
          </>
        )}
        {blocked && <p role="alert" className="text-guava">{blocked}</p>}
        {submissions.notices.filter((n) => n.candidateId === row.id).map((n) => <p key={n.text} role="status" className="text-warning">{n.text}</p>)}
      </div>
    </div>
  );
}
