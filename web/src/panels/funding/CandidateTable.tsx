import { RECENT_DAYS } from '../../../../src/core/funding/history';
import type { BoardRow, BoardWindow, FundingBoard } from '../../api/fundingOpportunities';
import { TipLabel } from '../../components/Th';
import { VenueChip } from '../../components/VenueChip';
import { decimalSign, ESTIMATE_TIP, inferredWindow, RANKING_TIP, reasonText, RECENT_TIP, STATUS_TIP, windowLabel, windowStatus, windowValue } from './labels';

/** The ranked window of a row by length; the trailing day is `row.recent`, not a ranked window. */
const windowOf = (row: BoardRow, days: number): BoardWindow | undefined => row.windows.find((w) => w.days === days);

/** The reasons a window is not eligible, as one tooltip line. */
const reasonsTip = (w: BoardWindow | undefined, underlying: string) => w?.reasons.map((code) => reasonText(code, underlying)).join('; ') || undefined;

/** A window's figure; only an eligible one is coloured, so stale evidence never reads as a live ranking. */
function Rate({ w, underlying }: { w: BoardWindow | undefined; underlying: string }) {
  const { text, known, observed } = windowValue(w);
  const sign = decimalSign(w?.netAnnualized);
  const tone = !known ? 'text-warning' : !w?.eligible ? 'text-ink-500' : sign === 1 ? 'text-grass' : sign === -1 ? 'text-guava' : 'text-ink-300';
  return <span title={reasonsTip(w, underlying)} className={`num ${tone}`}>{text}{observed && <span className="block text-[10px] text-warning">Observed{w?.observed?.fresh ? '' : ' · stale'}</span>}</span>;
}

function Status({ row, days }: { row: BoardRow; days: number }) {
  const selected = windowOf(row, days);
  const label = row.rank !== null ? `Ranked${inferredWindow(selected) ? ' · inferred' : ''}` : windowStatus(selected);
  return (
    <span className="flex flex-col gap-0.5 text-[11px]">
      <span title={reasonsTip(selected, row.underlying)} className={row.rank !== null ? 'text-ink-300' : 'text-warning'}>{label}</span>
      {row.executionBlockers.length > 0 && <span className="text-ink-400">Observe only</span>}
      {row.current?.reversed && <span className="text-warning">Current reversed</span>}
    </span>
  );
}

/**
 * Every directed pair of the page, in the server's global order; a row picks the detail, never an order.
 * `pinned` is the selected pair when the ranking moved it off this page: it heads the table, marked.
 */
export function CandidateTable({ board, pinned, selectedId, onSelect }: { board: FundingBoard; pinned?: BoardRow;
  selectedId: string | null; onSelect: (id: string) => void }) {
  const compare = board.compareDays !== board.days;
  return (
    <table aria-label="Directed funding pairs" className="w-full text-[12px]">
      <thead>
        <tr>
          <th className="th text-left"># / Coin</th>
          <th className="th text-left">Short → Long</th>
          <th className="th text-right"><TipLabel title={RANKING_TIP}>{windowLabel(board.days)} APR</TipLabel></th>
          {compare && <th className="th text-right"><TipLabel title={RANKING_TIP}>{windowLabel(board.compareDays)} APR</TipLabel></th>}
          <th className="th text-right"><TipLabel title={RECENT_TIP}>{windowLabel(RECENT_DAYS)} APR</TipLabel></th>
          <th className="th text-left"><TipLabel title={STATUS_TIP}>Status</TipLabel></th>
        </tr>
      </thead>
      <tbody>
        {(pinned ? [pinned, ...board.rows] : board.rows).map((row) => (
          // The whole row selects; the leg button is its keyboard target, and its click bubbles here.
          <tr key={row.id} onClick={() => onSelect(row.id)}
            className={`cursor-pointer border-t border-ink-850 ${row.id === selectedId ? 'bg-ink-800' : 'hover:bg-ink-800/50'}`}>
            <td className="px-2.5 py-1.5">
              <span className="num mr-2 text-ink-400">{row.rank ?? '—'}</span>
              <span className="num text-ink-50">{row.underlying}</span>
              {row === pinned && <span className="block text-[10px] text-ink-400">Selected · not on this page</span>}
            </td>
            <td className="px-2.5 py-1.5">
              <button type="button" className="flex flex-col items-start text-left" aria-pressed={row.id === selectedId}>
                <span className="inline-flex items-center gap-1.5">
                  <VenueChip exchange={row.short.venue} /> <span className="text-ink-500">→</span> <VenueChip exchange={row.long.venue} />
                </span>
                <span className="text-[11px] text-ink-400">
                  <span className="num">{row.short.contractId} / {row.long.contractId}</span>
                  {row.rateEstimate && <> · <TipLabel title={ESTIMATE_TIP}>费率差估算</TipLabel></>}
                </span>
              </button>
            </td>
            <td className="px-2.5 py-1.5 text-right"><Rate w={windowOf(row, board.days)} underlying={row.underlying} /></td>
            {compare && <td className="px-2.5 py-1.5 text-right"><Rate w={windowOf(row, board.compareDays)} underlying={row.underlying} /></td>}
            <td className="px-2.5 py-1.5 text-right"><Rate w={row.recent} underlying={row.underlying} /></td>
            <td className="px-2.5 py-1.5"><Status row={row} days={board.days} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
