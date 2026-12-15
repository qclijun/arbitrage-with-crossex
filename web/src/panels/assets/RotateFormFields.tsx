import { useTranslation } from 'react-i18next';
import { prettyVenue } from '../../lib/fmt';
import type { RotateDraft, RotateNewLegPick, RotateOrderStage } from './useRotateOrder';

const pctQty = (maxQty: string, pct: number): string => {
  const num = Number(maxQty);
  if (!(num > 0)) return '';
  const trimmed = ((num * pct) / 100).toFixed(8).replace(/\.?0+$/, '');
  return trimmed === '-0' || trimmed === '' ? '0' : trimmed;
};

interface Props {
  base: string;
  retainedContract: string;
  oldVenue: string;
  newVenueLabel: string;
  maxRotatable: string;
  symbolChoices: RotateNewLegPick[];
  loadingSymbols: boolean;
  draft: RotateDraft;
  locked: boolean;
  valid: boolean;
  stageKind: RotateOrderStage['kind'];
  edit: <K extends keyof RotateDraft>(field: K, value: RotateDraft[K]) => void;
  onPreview: () => void;
}

export function RotateFormFields({
  base,
  retainedContract,
  oldVenue,
  newVenueLabel,
  maxRotatable,
  symbolChoices,
  loadingSymbols,
  draft,
  locked,
  valid,
  stageKind,
  edit,
  onPreview,
}: Props) {
  const { t } = useTranslation();

  const execValue = draft.execution === 'both-taker'
    ? (draft.leadLeg === 'new' ? 'taker-new-first' : 'taker-old-first')
    : (draft.leadLeg === 'old' ? 'old-maker' : draft.leadLeg === 'new' ? 'new-maker' : 'auto');

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-ink-800 bg-ink-900/40 p-3 text-[12px]">
      <span className="text-[12px] font-semibold text-ink-200">{t('rotate.modal.manualTarget')}</span>
      <div className="flex flex-wrap items-center gap-3">
        {(['long', 'short'] as const).map((side) => (
          <label key={side} className="inline-flex cursor-pointer items-center gap-1.5 text-ink-200">
            <input
              type="radio"
              className="chk"
              name="rotate-retained-side"
              disabled={locked}
              checked={draft.retainedSide === side}
              onChange={() => edit('retainedSide', side)}
            />
            <span>{t(side === 'short' ? 'rotate.modal.retainedShort' : 'rotate.modal.retainedLong')}</span>
          </label>
        ))}
        <span className="text-[11px] text-ink-400">
          {t('rotate.modal.retainedUntouched', { symbol: retainedContract })}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <label className="flex flex-col gap-1 text-[11px] text-ink-400">
          {t('rotate.modal.newLegLabel')}
          <select
            aria-label={t('rotate.modal.newLegLabel')}
            className="input h-8 !py-0 text-[11.5px]"
            disabled={locked}
            value={draft.newLeg?.symbol ?? ''}
            onChange={(e) => {
              const pick = symbolChoices.find((s) => s.symbol === e.target.value) ?? null;
              edit('newLeg', pick);
            }}
          >
            <option value="">{t('rotate.modal.chooseContract')}</option>
            {symbolChoices.map((s) => (
              <option key={s.symbol} value={s.symbol}>
                {prettyVenue(s.venue)} · {s.contractId ?? s.symbol}
              </option>
            ))}
          </select>
          {symbolChoices.length === 0 && !loadingSymbols && (
            <span className="text-[10.5px] text-ink-500">{t('rotate.modal.noEligibleSymbols', { base })}</span>
          )}
        </label>

        <label className="flex flex-col gap-1 text-[11px] text-ink-400">
          <div className="flex items-center justify-between">
            <span>{t('rotate.form.quantity', { base })}</span>
            <span className="num">{t('rotate.form.maxQty', { max: maxRotatable })}</span>
          </div>
          <input
            type="text"
            inputMode="decimal"
            aria-label={t('rotate.form.quantity', { base })}
            className="input num h-8 !px-2 !py-0 text-[11.5px]"
            disabled={locked}
            value={draft.quantity}
            onChange={(e) => edit('quantity', e.target.value)}
          />
          <div className="flex gap-1.5">
            {[25, 50, 100].map((pct) => (
              <button
                key={pct}
                type="button"
                disabled={locked}
                className="btn-ghost-xs !px-1.5 !py-0.5 text-[10px]"
                onClick={() => edit('quantity', pct === 100 ? maxRotatable : pctQty(maxRotatable, pct))}
              >
                {t('rotate.form.percentPreset', { pct })}
              </button>
            ))}
          </div>
        </label>

        <label className="flex flex-col gap-1 text-[11px] text-ink-400">
          {t('rotate.form.execution')}
          <select
            aria-label={t('rotate.form.execution')}
            className="input h-8 !py-0 text-[11.5px]"
            disabled={locked}
            value={execValue}
            onChange={(e) => {
              const v = e.target.value;
              if (v === 'auto') {
                edit('execution', 'maker');
                edit('leadLeg', null);
              } else if (v === 'old-maker') {
                edit('execution', 'maker');
                edit('leadLeg', 'old');
              } else if (v === 'new-maker') {
                edit('execution', 'maker');
                edit('leadLeg', 'new');
              } else if (v === 'taker-old-first') {
                edit('execution', 'both-taker');
                edit('leadLeg', 'old');
              } else {
                edit('execution', 'both-taker');
                edit('leadLeg', 'new');
              }
            }}
          >
            <option value="auto">{t('rotate.form.execAuto')}</option>
            <option value="old-maker">{t('rotate.form.execOldMaker', { venue: oldVenue })}</option>
            <option value="new-maker">{t('rotate.form.execNewMaker', { venue: newVenueLabel })}</option>
            <option value="taker-old-first">{t('rotate.form.execTakerOldFirst')}</option>
            <option value="taker-new-first">{t('rotate.form.execTakerNewFirst')}</option>
          </select>
        </label>

        <label className="flex flex-col gap-1 text-[11px] text-ink-400">
          {t('rotate.form.newLegLeverage')}
          <input
            type="text"
            inputMode="numeric"
            aria-label={t('rotate.form.newLegLeverage')}
            placeholder={t('rotate.form.leveragePlaceholder')}
            className="input num h-8 !px-2 !py-0 text-[11.5px]"
            disabled={locked}
            value={draft.newLegLeverage}
            onChange={(e) => edit('newLegLeverage', e.target.value)}
          />
          <span className="text-[10.5px] text-ink-500">{t('rotate.form.leverageNote')}</span>
        </label>

        {draft.execution === 'maker' && (
          <label className="flex flex-col gap-1 text-[11px] text-ink-400">
            {t('rotate.form.makerPrice')}
            <input
              type="text"
              inputMode="decimal"
              aria-label={t('rotate.form.makerPrice')}
              placeholder={t('rotate.form.makerPriceAuto')}
              className="input num h-8 !px-2 !py-0 text-[11.5px]"
              disabled={locked}
              value={draft.makerPrice}
              onChange={(e) => edit('makerPrice', e.target.value)}
            />
          </label>
        )}

        <label className="flex flex-col gap-1 text-[11px] text-ink-400">
          {t('rotate.form.timeoutSec')}
          <input
            type="text"
            inputMode="numeric"
            aria-label={t('rotate.form.timeoutSec')}
            className="input num h-8 !px-2 !py-0 text-[11.5px]"
            disabled={locked}
            value={draft.timeoutSec}
            onChange={(e) => edit('timeoutSec', e.target.value)}
          />
        </label>

        <label className="flex flex-col gap-1 text-[11px] text-ink-400">
          {t('rotate.form.entryFloorBp')}
          <input
            type="text"
            inputMode="decimal"
            aria-label={t('rotate.form.entryFloorBp')}
            placeholder={t('rotate.form.entryFloorPlaceholder')}
            className="input num h-8 !px-2 !py-0 text-[11.5px]"
            disabled={locked}
            value={draft.entryFloorBp}
            onChange={(e) => edit('entryFloorBp', e.target.value)}
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          className="btn !h-8 !px-3 !text-[12px]"
          disabled={locked || !valid || stageKind === 'previewing'}
          onClick={onPreview}
        >
          {stageKind === 'previewing' ? t('rotate.form.previewing') : t('rotate.form.previewBtn')}
        </button>
        <span className="text-[11px] text-ink-400">
          {!valid ? t('rotate.form.needsInput') : t('rotate.form.admissionClosed')}
        </span>
      </div>
    </div>
  );
}
