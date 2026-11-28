/**
 * Closing a unit the slice ledger owns: every close names ONE slice and is
 * capped at what that slice may still reduce, so the ledger books it and the
 * contract stays reconciled. A card on several slices asks which one first.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CrossexPosition } from '../../api/types';
import { sig } from '../../lib/fmt';
import { ClosePairForm } from '../PerpOnlyBox';
import type { PerpOnlyPair } from './assetModel';

export function SliceCloseForm({ pair, base, livePositions }: {
  pair: PerpOnlyPair & { slices: NonNullable<PerpOnlyPair['slices']> };
  base: string;
  livePositions?: Map<string, CrossexPosition>;
}) {
  const { t } = useTranslation();
  const [picked, setPicked] = useState<string | null>(pair.slices.length === 1 ? pair.slices[0].id : null);
  const slice = pair.slices.find((s) => s.id === picked);
  return (
    <div className="flex flex-col gap-3">
      {pair.slices.length > 1 && (
        <label className="flex flex-col gap-1 text-[12px] text-ink-300">
          {t('assetCard.ownership.pickSlice')}
          <select className="input h-9 !py-0 text-[12px]" value={picked ?? ''} onChange={(e) => setPicked(e.target.value || null)}>
            <option value="">{t('assetCard.ownership.chooseSlice')}</option>
            {pair.slices.map((s) => (
              <option key={s.id} value={s.id}>{t('assetCard.ownership.sliceOption', { id: s.id, size: sig(s.reducible), base })}</option>
            ))}
          </select>
        </label>
      )}
      {slice && (slice.reducible > 0 ? (
        <ClosePairForm
          key={slice.id}
          base={base}
          slice={{ id: slice.id }}
          // Never past what the card holds: an over-claimed leg holds less than the slice says.
          legs={[pair.long, pair.short].map((l) => ({ symbol: l.symbol, venue: l.venue, qty: Math.min(slice.reducible, pair.long.sizeBase, pair.short.sizeBase), partial: true }))}
          livePositions={livePositions}
        />
      ) : (
        <p className="text-[12px] text-ink-400">{t('assetCard.ownership.nothingToReduce')}</p>
      ))}
    </div>
  );
}
