import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'react';
import { HISTORY_DAYS, type HistoryDays } from '../../../src/core/funding/history';
import { FINAL_MODES } from '../api/fundingIntents';
import { useFundingOpportunities, type BoardParams, type FundingBoard } from '../api/fundingOpportunities';
import { Chip } from '../components/Chip';
import { microLabelClass, TipLabel } from '../components/Th';
import { QueryError } from '../components/QueryError';
import { SegmentedToggle } from '../components/SegmentedToggle';
import { TableSkeleton } from '../components/Skeleton';
import { fmtTime, toDate } from '../lib/fmt';
import { CandidateDetail } from './funding/CandidateDetail';
import { CandidateTable } from './funding/CandidateTable';
import { HistoryDiagnostics, historyDiagnostics } from './funding/HistoryDiagnostics';
import { FundingFeedNotices } from './funding/FundingFeedNotices';
import { dealSummary } from './funding/FundingReceiptView';
import { FundingSubmissionsProvider, useFundingSubmissions } from './funding/FundingSubmissions';
import { micro, RANKING_TIP, UNPAIRED, windowLabel } from './funding/labels';
import { VenueSettlementHistory } from './funding/VenueSettlementHistory';


/** Why the page shows less than a full market, in the server's own terms. */
function Notices({ board }: { board: FundingBoard }) {
  const { history, contracts } = board;
  const { t } = useTranslation();
  const diagnostics = historyDiagnostics(board);
  const restoreOutcome = history.persistence.restore?.outcome;
  const hasDataStatus = contracts.state !== 'ready' || contracts.lastAttempt?.ok === false
    || history.state === 'cold' || !!history.restored || restoreOutcome === 'discarded' || restoreOutcome === 'unavailable'
    || history.persistence.lastSave?.outcome === 'failed' || history.cutoffBehind || history.lastRound?.outcome === 'failed'
    || diagnostics.observed > 0 || diagnostics.paused.length > 0 || diagnostics.conflicts > 0 || diagnostics.retriedGaps > 0
    || board.feeds.some((feed) => !feed.ok || feed.lastFailure);
  return (
    <div className="mb-3 flex items-center gap-2 empty:hidden">
      {!board.admission?.open && (
        <Chip sm tone="amber" title={`Reason: ${board.admission?.reason ?? 'engine not running'}. Enable with POST /api/admission {"open": true}; any upgrade closes it again.`}>
          Opening off
        </Chip>
      )}
      {hasDataStatus && (
        <details className="text-[11px] text-ink-400">
          <summary className="cursor-pointer select-none hover:text-ink-200">{t('funding.dataStatus')}</summary>
          <div className="mt-2 flex flex-wrap gap-2">
            {contracts.state === 'unwired' && <Chip sm tone="amber">No proven contract mapping is wired yet — no candidates can be formed.</Chip>}
            {contracts.state === 'cold' && (
              <Chip sm tone="amber">
                {contracts.lastAttempt ? 'The contract list could not be read — no candidates yet.' : 'The contract list has not been read yet.'}
              </Chip>
            )}
            {contracts.lastAttempt?.ok === false && contracts.at !== null && (
              <Chip sm tone="amber">Contract list refresh failed — using the list read {fmtTime(toDate(contracts.at))}.</Chip>
            )}
            {history.state === 'cold' && <Chip sm tone="amber">No funding history has been published yet (cold start) — every row is UNKNOWN.</Chip>}
            {history.restored && (
              <Chip sm tone="amber">
                重启前数据，待核验 — showing history saved {fmtTime(toDate(history.restored.savedAt))}; nothing ranks or opens from it until it is re-read.
              </Chip>
            )}
            {(restoreOutcome === 'discarded' || restoreOutcome === 'unavailable') && (
              <Chip sm tone="amber" title={history.persistence.restore?.reason}>
                {restoreOutcome === 'discarded' ? 'The saved history could not be used and was discarded' : 'The history cache file is unavailable'}
                {' '}— collecting from scratch.
              </Chip>
            )}
            {history.persistence.lastSave?.outcome === 'failed' && (
              <Chip sm tone="amber" title={history.persistence.lastSave.reason}>Saving history for the next restart failed — this page is unaffected.</Chip>
            )}
            {history.cutoffBehind && <Chip sm tone="amber">History is behind the current UTC hour — nothing ranks until it refreshes.</Chip>}
            {history.lastRound?.outcome === 'failed' && (
              <Chip sm tone="red">
                The last history refresh failed{history.publishedAt !== null ? ` — showing history published ${fmtTime(toDate(history.publishedAt))}` : ''}.
              </Chip>
            )}
            <HistoryDiagnostics board={board} />
            <FundingFeedNotices feeds={board.feeds} />
          </div>
        </details>
      )}
    </div>
  );
}

/** One card of controls, as on Opportunities: a 12px label over each control, the clock on the right. */
function Filters({ board, params, set }: { board: FundingBoard | undefined; params: BoardParams; set: (p: Partial<BoardParams>) => void }) {
  return (
    <div className="mb-4 flex flex-wrap items-end gap-x-8 gap-y-4 rounded border border-wash/[0.14] bg-wash/[0.07] px-5 py-4">
      <div className="flex flex-col items-start gap-1.5">
        <TipLabel className={microLabelClass} title={RANKING_TIP}>History window</TipLabel>
        <SegmentedToggle className="seg-info seg-lg" ariaLabel="History window" value={String(params.days)}
          options={HISTORY_DAYS.map((d) => ({ value: String(d), label: windowLabel(d) }))}
          onChange={(v) => set({ days: Number(v) as HistoryDays })} />
      </div>
      <label className="flex flex-col items-start gap-1.5">
        <span className={microLabelClass}>Coin</span>
        <select className="input h-9 !py-0 text-[12px]" value={params.underlying ?? ''} onChange={(e) => set({ underlying: e.target.value || null })}>
          <option value="">All coins</option>
          {board?.options.underlyings.map((u) => <option key={u}>{u}</option>)}
        </select>
      </label>
      <label className="flex flex-col items-start gap-1.5">
        <span className={microLabelClass}>Venue</span>
        <select className="input h-9 !py-0 text-[12px]" value={params.venue ?? ''} onChange={(e) => set({ venue: e.target.value || null })}>
          <option value="">Any venue</option>
          {board?.options.venues.map((v) => <option key={v}>{v}</option>)}
        </select>
      </label>
      <label className="flex h-9 cursor-pointer items-center gap-2 text-[12px] text-ink-200">
        <input type="checkbox" className="chk" checked={params.positive} onChange={(e) => set({ positive: e.target.checked })} />
        Positive spread only
      </label>
      {board && <span className="num ml-auto flex h-9 items-center text-[12px] text-ink-400">As of {fmtTime(toDate(board.evaluatedAt))}</span>}
    </div>
  );
}

/** Keep unresolved intents and running deals visible until they reach DONE. */
function SentIntents() {
  const { all } = useFundingSubmissions();
  const current = all.filter(({ state }) => state.kind !== 'accepted' || !FINAL_MODES.has(state.receipt.deal.mode));
  if (!current.length) return null;
  return (
    <ul aria-label="Sent intents" className={`mb-3 ${micro}`}>
      {current.map(({ record, state }) => (
        <li key={record.body.intentId} className="num">
          {record.body.intentId} · {candidateLabel(record.candidateId)} ·{' '}
          {state.kind === 'accepted' ? dealSummary(state.receipt) : 'result not known yet'}
        </li>
      ))}
    </ul>
  );
}

/** "BTC short BINANCE BTCUSDT → long BYBIT BTCUSDT" from a candidate id, or the id itself. */
function candidateLabel(id: string): string {
  try {
    const [u, sv, sc, lv, lc] = JSON.parse(id) as string[];
    return `${u} short ${sv} ${sc} → long ${lv} ${lc}`;
  } catch {
    return id;
  }
}

/**
 * Funding Spreads tab (ticket 18): every directed perp-vs-perp pair ranked by
 * settled funding history, with the selected pair's evidence alongside.
 * Opening goes only through the selected pair's preview and the server's
 * admission (tickets 12/13); sent intents are restored and resolved by id (ticket 14).
 */
export function FundingOpportunitiesPanel() {
  return (
    <FundingSubmissionsProvider>
      <Board />
    </FundingSubmissionsProvider>
  );
}

function Board() {
  const [params, setParams] = useState<BoardParams>({ days: 30, underlying: null, venue: null, positive: false, offset: 0 });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const { data, isPending, isError, error, isPlaceholderData } = useFundingOpportunities(params, selectedId);

  // Pin the pair shown by default too, so a re-rank never swaps the detail (and its order form) to another pair.
  useEffect(() => {
    if (!selectedId && !isPlaceholderData && data?.rows[0]) setSelectedId(data.rows[0].id);
  }, [data, selectedId, isPlaceholderData]);

  // The server answered page one of a new ranking: follow it, and say so.
  useEffect(() => {
    if (!data?.rankingChanged) return;
    setChanged(true);
    setParams((p) => ({ ...p, offset: 0, rankingId: undefined }));
  }, [data]);

  const filter = (next: Partial<BoardParams>) => {
    setChanged(false);
    setSelectedId(null);
    setParams((p) => ({ ...p, ...next, offset: 0, rankingId: undefined }));
  };
  const page = (offset: number) => {
    setChanged(false);
    setParams((p) => ({ ...p, offset, rankingId: data?.rankingId }));
  };

  // The selected pair stays selected wherever the ranking moves it; the server returns it when it is off this page.
  const onPage = data?.rows.find((r) => r.id === selectedId);
  const pinned = !onPage && selectedId && data?.selected?.id === selectedId ? data.selected : undefined;
  const selected = onPage ?? pinned ?? (selectedId ? undefined : data?.rows[0]);
  const gone = !!selectedId && !selected && data?.selected === null && !isPlaceholderData;
  const pages = data ? Math.max(1, Math.ceil(data.matched / data.limit)) : 1;
  const current = data ? Math.floor(data.offset / data.limit) + 1 : 1;

  return (
    <section aria-label="Funding opportunities">
      <SentIntents />
      <Filters board={data} params={params} set={filter} />
      {isPending && <TableSkeleton rows={8} cols={5} />}
      {isError && !data && <QueryError title="Couldn't load funding opportunities" error={error} />}
      {data && (
        <>
          <Notices board={data} />
          {changed && <p role="status" className="mb-2 text-[12px] text-warning">The ranking changed while you were paging — showing page 1 of the new ranking.</p>}
          <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <div className="min-w-0">
              {data.rows.length ? (
                <div className="overflow-x-auto"><CandidateTable board={data} pinned={pinned} selectedId={selected?.id ?? null} onSelect={setSelectedId} /></div>
              ) : (
                <p className="py-6 text-center text-[12px] text-ink-400">No candidates match — missing data is not counted as zero.</p>
              )}
              <div className={`mt-2 flex items-center gap-3 ${micro}`}>
                <span className="num">{data.matched} of {data.candidateCount} pairs · {data.rankedCount} ranked</span>
                <span className="ml-auto" />
                <button type="button" className="btn-ghost-xs" aria-label="Previous page" disabled={data.offset === 0}
                  onClick={() => page(Math.max(0, data.offset - data.limit))}>
                  <ChevronLeft size={14} aria-hidden />
                </button>
                <span>Page {current} of {pages}</span>
                <button type="button" className="btn-ghost-xs" aria-label="Next page" disabled={current >= pages} onClick={() => page(data.offset + data.limit)}>
                  <ChevronRight size={14} aria-hidden />
                </button>
              </div>
              {!!data.contracts.rejected?.length && (
                <details className="mt-2 text-warning">
                  <summary>{data.contracts.rejected.length} CrossEx contracts could not be mapped</summary>
                  <ul className="mt-1">
                    {data.contracts.rejected.map((r, i) => <li key={`${r.symbol}/${i}`}>{r.symbol}: {r.reason}</li>)}
                  </ul>
                </details>
              )}
              {data.contracts.unpaired.length > 0 && (
                <details className={`mt-3 ${micro}`}>
                  <summary>{data.contracts.unpaired.length} contracts not paired</summary>
                  <ul className="mt-1">
                    {data.contracts.unpaired.map((u) => <li key={`${u.venue}/${u.contractId}`}>{u.venue} {u.contractId}: {UNPAIRED[u.reason] ?? u.reason}</li>)}
                  </ul>
                </details>
              )}
            </div>
            {selected && (
              <CandidateDetail row={selected} days={data.days} snapshotId={data.snapshotId} admissionOpen={!!data.admission?.open} />
            )}
            {gone && <p role="status" className="py-6 text-center text-[12px] text-warning">The selected pair is no longer listed — pick another pair.</p>}
          </div>
        </>
      )}
      <VenueSettlementHistory />
    </section>
  );
}
