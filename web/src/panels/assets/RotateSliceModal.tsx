import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isVenueDisabled } from '../../../../src/core/venues';
import { FINAL_MODES } from '../../api/fundingIntents';
import { useRotateRecommendations, useSliceRotateIntents } from '../../api/fundingRotate';
import { useSymbolsByBase } from '../../api/queries';
import { HoldToConfirmButton } from '../../components/HoldToConfirmButton';
import { Modal } from '../../components/Modal';
import { parseSymbol, prettyVenue, sig } from '../../lib/fmt';
import { FundingSubmissionsProvider, useFundingSubmissions } from '../funding/FundingSubmissions';
import type { PerpOnlyPair } from './assetModel';
import { RotateFormFields } from './RotateFormFields';
import { RotatePreviewView } from './RotatePreviewView';
import { RotateReceiptView, RotateSubmissionCard } from './RotateReceiptView';
import { RotateRecommendations } from './RotateRecommendations';
import { useRotateOrder, type RotateNewLegPick } from './useRotateOrder';

interface ModalProps {
  pair: PerpOnlyPair & { slices: NonNullable<PerpOnlyPair['slices']> };
  base: string;
  onClose: () => void;
  holdMs?: number;
  now?: () => number;
  acceptTimeoutMs?: number;
}

function RotateSliceModalBody({ pair, base, onClose, holdMs, now, acceptTimeoutMs }: ModalProps) {
  const { t } = useTranslation();
  const [pickedSliceId, setPickedSliceId] = useState<string | null>(
    pair.slices.length === 1 ? pair.slices[0]!.id : null,
  );
  const slice = pair.slices.find((s) => s.id === pickedSliceId) ?? null;
  const recQuery = useRotateRecommendations(slice ? slice.id : null);
  const intentsQuery = useSliceRotateIntents(slice ? slice.id : null);
  const symbolsQuery = useSymbolsByBase(slice ? base : null);

  const fallbackCap = slice ? String(Math.min(slice.reducible, pair.long.sizeBase, pair.short.sizeBase)) : '0';
  const maxRotatable = recQuery.data?.maxRotatableQty ?? fallbackCap;
  const didMutate = useRef(false);

  const order = useRotateOrder({
    sliceId: slice?.id ?? null,
    defaultQty: maxRotatable,
    now,
    acceptTimeoutMs,
    onSubmitted: () => { didMutate.current = true; },
  });

  const submissions = useFundingSubmissions();
  const sliceSubmissions = slice ? submissions.forRotateSlice(slice.id) : [];

  // Invalidate Positions / slices queries once any accepted rotate submission settles to DONE.
  const doneKey = sliceSubmissions
    .map((s) => (s.state.kind === 'accepted' && FINAL_MODES.has(s.state.receipt.deal.mode) ? s.record.body.intentId : ''))
    .filter(Boolean)
    .join(',');
  useEffect(() => {
    if (doneKey && slice) order.invalidateAll(slice.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only fire when a tracked submission completes
  }, [doneKey]);

  const handleClose = () => {
    if (didMutate.current || sliceSubmissions.length > 0) {
      order.invalidateAll(slice?.id ?? null);
    }
    onClose();
  };

  const source = recQuery.data?.sourceSlice;
  const shortContract = (source?.shortContract ?? pair.short.symbol).toUpperCase();
  const longContract = (source?.longContract ?? pair.long.symbol).toUpperCase();
  const oldVenue = order.draft.retainedSide === 'short'
    ? prettyVenue(parseSymbol(longContract).exchange)
    : prettyVenue(parseSymbol(shortContract).exchange);
  const retainedContract = order.draft.retainedSide === 'short' ? shortContract : longContract;
  const newVenueLabel = order.draft.newLeg ? prettyVenue(order.draft.newLeg.venue) : '-';

  const symbolChoices = useMemo(() => {
    const map = new Map<string, RotateNewLegPick>();
    for (const row of recQuery.data?.rows ?? []) {
      const sym = row.newLeg.symbol.toUpperCase();
      if (!isVenueDisabled(row.newLeg.venue) && !map.has(sym)) {
        map.set(sym, row.newLeg);
      }
    }
    for (const rule of symbolsQuery.data ?? []) {
      const sym = rule.symbol.toUpperCase();
      const venue = (rule.exchange || parseSymbol(sym).exchange).toUpperCase();
      if (rule.state !== 'live' || isVenueDisabled(venue)) continue;
      if (sym === shortContract || sym === longContract) continue;
      if (!map.has(sym)) {
        map.set(sym, { venue, contractId: null, symbol: sym });
      }
    }
    return [...map.values()];
  }, [longContract, recQuery.data?.rows, shortContract, symbolsQuery.data]);

  const knownSubIds = new Set(sliceSubmissions.map((s) => s.record.body.intentId));
  const priorReceipts = (intentsQuery.data ?? []).filter((r) => !knownSubIds.has(r.intentId));

  const selectedRecKey = order.draft.newLeg ? `${order.draft.retainedSide}:${order.draft.newLeg.symbol.toUpperCase()}` : null;

  const preview = order.stage.kind === 'preview' || order.stage.kind === 'sending' ? order.stage.preview : null;
  const canConfirm = order.stage.kind === 'preview'
    && !order.stale
    && !!order.stage.preview.previewId
    && !order.expired
    && submissions.blocked === null;

  return (
    <Modal
      widthClass="w-[920px]"
      onClose={handleClose}
      title={
        <span>
          {t('rotate.modal.title')}
          <span className="ml-2 text-[12px] font-normal text-ink-400">
            {base} · {prettyVenue(pair.longVenue)} ⇄ {prettyVenue(pair.shortVenue)}
          </span>
        </span>
      }
    >
      <div className="flex flex-col gap-4">
        {pair.slices.length > 1 && (
          <label className="flex flex-col gap-1 text-[12px] text-ink-300">
            {t('rotate.modal.pickSlice')}
            <select
              aria-label={t('rotate.modal.pickSlice')}
              className="input h-9 !py-0 text-[12px]"
              value={pickedSliceId ?? ''}
              onChange={(e) => setPickedSliceId(e.target.value || null)}
            >
              <option value="">{t('rotate.modal.chooseSlice')}</option>
              {pair.slices.map((s) => (
                <option key={s.id} value={s.id}>
                  {t('rotate.modal.sliceOption', { id: s.id, size: sig(s.reducible), base })}
                </option>
              ))}
            </select>
          </label>
        )}

        {slice && sliceSubmissions.length > 0 && (
          <div className="flex flex-col gap-2">
            {sliceSubmissions.map((s) => (
              <RotateSubmissionCard key={s.record.body.intentId} submission={s} onDismiss={submissions.dismiss} />
            ))}
          </div>
        )}

        {slice && priorReceipts.length > 0 && (
          <div className="flex flex-col gap-2">
            <span className="text-[11px] text-ink-400">{t('rotate.receipt.priorIntents')}</span>
            {priorReceipts.map((r) => (
              <RotateReceiptView key={r.intentId} receipt={r} />
            ))}
          </div>
        )}

        {slice && Number(maxRotatable) <= 0 && !recQuery.isLoading && sliceSubmissions.length === 0 && priorReceipts.length === 0 && (
          <p className="text-[12px] text-ink-400">{t('rotate.modal.nothingToRotate')}</p>
        )}

        {slice && Number(maxRotatable) > 0 && (
          <>
            {source && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-ink-300">
                <span>
                  {t('rotate.modal.sourceSummary', {
                    shortContract: source.shortContract,
                    shortQty: source.shortQty,
                    shortRed: source.shortReducible,
                    longContract: source.longContract,
                    longQty: source.longQty,
                    longRed: source.longReducible,
                  })}
                </span>
                <span className="num text-ink-200">
                  {t('rotate.modal.asymmetricCap', {
                    max: maxRotatable,
                    base,
                    short: source.shortReducible,
                    long: source.longReducible,
                  })}
                </span>
              </div>
            )}

            <RotateRecommendations
              data={recQuery.data}
              isLoading={recQuery.isLoading}
              error={recQuery.error as Error | null}
              selectedKey={selectedRecKey}
              onSelect={(row) => order.applyRecommendation(row, maxRotatable)}
            />

            <RotateFormFields
              base={base}
              retainedContract={retainedContract}
              oldVenue={oldVenue}
              newVenueLabel={newVenueLabel}
              maxRotatable={maxRotatable}
              symbolChoices={symbolChoices}
              loadingSymbols={recQuery.isLoading || symbolsQuery.isLoading}
              draft={order.draft}
              locked={order.locked}
              valid={order.valid}
              stageKind={order.stage.kind}
              edit={order.edit}
              onPreview={() => void order.requestPreview()}
            />

            {order.stage.kind === 'draft' && order.stage.message && (
              <p role="alert" className="text-[12px] text-guava">{order.stage.message}</p>
            )}

            {preview && (order.stage.kind === 'preview' || order.stage.kind === 'sending') && (
              <RotatePreviewView
                preview={preview}
                deadline={order.stage.deadline}
                clock={order.clock}
                stale={order.stale}
                expired={order.expired}
                onSelectTargetSlice={order.setTargetSelection}
              />
            )}

            {order.stage.kind === 'preview' && order.stage.notice && (
              <p role="status" className="text-[12px] text-warning">{order.stage.notice}</p>
            )}
            {order.stage.kind === 'preview' && order.stage.error && (
              <p role="alert" className="text-[12px] text-guava">{order.stage.error}</p>
            )}
            {submissions.blocked && (
              <p role="alert" className="text-[12px] text-warning">
                {t('rotate.preview.blockedBySubmission', { reason: submissions.blocked })}
              </p>
            )}

            {preview && (
              <div className="flex items-center justify-end gap-3">
                <HoldToConfirmButton
                  tone="cyan"
                  holdMs={holdMs}
                  disabled={!canConfirm || order.stage.kind === 'sending'}
                  confirmKey={`${preview.previewId ?? ''}:${preview.contentHash}`}
                  onHoldChange={order.setHolding}
                  onConfirm={() => void order.confirm()}
                >
                  {order.stage.kind === 'sending' ? t('rotate.preview.confirming') : t('rotate.preview.holdToConfirm')}
                </HoldToConfirmButton>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

export function RotateSliceModal(props: ModalProps) {
  return (
    <FundingSubmissionsProvider>
      <RotateSliceModalBody {...props} />
    </FundingSubmissionsProvider>
  );
}
