import { ArrowRight } from 'lucide-react';
import { useState } from 'react';
import type { HistoryDays } from '../../../../src/core/funding/history';
import { useCandidateIntents } from '../../api/fundingIntents';
import type { BoardLeg, BoardLegHistory, BoardRow, BoardWindow } from '../../api/fundingOpportunities';
import { Modal } from '../../components/Modal';
import { TipLabel } from '../../components/Th';
import { fmtTime, toDate } from '../../lib/fmt';
import { FundingOrderForm } from './FundingOrderForm';
import { dealSummary } from './FundingReceiptView';
import { useFundingSubmissions } from './FundingSubmissions';
import { count, coverageLabel, ESTIMATE_TIP, MANUAL_OFF_TEXT, micro, pct, pctExact, reasonText, windowLabel, windowStatus, windowValue } from './labels';

const section = 'mt-4 border-t border-ink-800 pt-3';
const link = 'text-link underline decoration-link/40 underline-offset-2';

const goTo = (tab: string) => window.dispatchEvent(new CustomEvent('crossex:open-tab', { detail: tab }));

type OpenPairProps = { row: BoardRow; days: HistoryDays; snapshotId: string; admissionOpen: boolean };

/** Open this pair, as Open this strategy: a primary button opens the two-column form in a modal. A
 * pair without proven symbols, or with an intent already sent, shows the form inline — its message or
 * its submission cards. The modal cannot close while the accept is on the wire, so its answer (a
 * refusal's message or replacement preview) always lands on a mounted form. */
function OpenPair(props: OpenPairProps) {
  const { row } = props;
  const [open, setOpen] = useState(false);
  const submissions = useFundingSubmissions();
  const sent = submissions.forCandidate(row.id);
  const form = <FundingOrderForm {...props} />;
  if (!open && (sent.length > 0 || !row.short.symbol || !row.long.symbol)) return form;
  return (
    <>
      <button type="button" className="btn btn-primary mt-1 px-4 font-semibold" disabled={!!submissions.blocked} onClick={() => setOpen(true)}>
        Open this pair <ArrowRight size={14} aria-hidden className="inline" />
      </button>
      {/* Said before the modal opens, so a closed page never reads as a form that cannot be filled. */}
      {!open && !props.admissionOpen && <p className={`mt-1 ${micro}`}>{MANUAL_OFF_TEXT}</p>}
      {/* The open form shows these itself. */}
      {!open && submissions.blocked && <p role="alert" className="mt-2 text-guava">{submissions.blocked}</p>}
      {!open && submissions.notices.filter((n) => n.candidateId === row.id).map((n) => <p key={n.text} role="status" className="mt-2 text-warning">{n.text}</p>)}
      {open && (
        <Modal widthClass="w-[960px] max-w-[calc(100vw-32px)]" locked={sent.some((s) => s.state.kind === 'sending')} onClose={() => setOpen(false)} title={(
          <span className="flex items-baseline gap-2">
            <span>Open this pair</span>
            <span className="num text-[12px] font-normal text-ink-400">
              {row.underlying} · short {row.short.venue} {row.short.contractId} / long {row.long.venue} {row.long.contractId}
            </span>
          </span>
        )}>
          {form}
        </Modal>
      )}
    </>
  );
}

function legTip(d: BoardLeg['diagnostics']): string {
  return [
    d.coveredThrough !== null ? `Records through\t${fmtTime(toDate(d.coveredThrough))}` : 'No records yet',
    `Gaps\t${count(d.gaps, 'gap')}${d.retriedGaps ? ` (${d.retriedGaps} after a refill)` : ''}`,
    `Conflicts\t${count(d.conflicts, 'conflict')}`,
    `Last review\t${d.reviewedAt !== null ? fmtTime(toDate(d.reviewedAt)) : 'not yet'}`,
  ].join('\n');
}

function Leg({ leg, diagnostics }: { leg: BoardLegHistory | undefined; diagnostics: BoardLeg['diagnostics'] }) {
  const tip = legTip(diagnostics);
  if (!leg) return <span title={tip} className="text-warning">UNKNOWN</span>;
  if (leg.annualized === null && leg.observed) return <span title={tip} className="num text-ink-400">{pct(leg.observed.total)} · {pct(leg.observed.annualized)}
    <span className="block text-[10px] text-warning">Observed · {leg.observed.events} settlements{leg.fresh ? '' : ' · stale'}</span></span>;
  if (leg.annualized === null) return <span title={tip} className="text-warning">{coverageLabel(leg.coverage)}</span>;
  return <span title={tip} className="num"><span className="whitespace-nowrap">{pct(leg.total!)} ·</span> <span className="whitespace-nowrap">{pct(leg.annualized)}</span></span>;
}

function WindowRow({ w, legs }: { w: BoardWindow; legs: { short: BoardLeg['diagnostics']; long: BoardLeg['diagnostics'] } }) {
  const value = windowValue(w);
  return (
    <tr className="border-t border-ink-800 align-top">
      <td className="py-1 pr-2">{windowLabel(w.days)}</td>
      <td className="num whitespace-nowrap py-1 pr-2">{w.netTotal !== null ? pct(w.netTotal) : w.observed ? pct(w.observed.netTotal) : value.text}</td>
      <td className={`num whitespace-nowrap py-1 pr-2 ${value.known ? '' : 'text-warning'}`}>{value.text}
        {value.observed && <span className="block text-[10px] text-warning">Observed{w.observed?.fresh ? '' : ' · stale'}</span>}</td>
      <td className="py-1 pr-2"><Leg leg={w.legs?.short} diagnostics={legs.short} /></td>
      <td className="py-1 pr-2"><Leg leg={w.legs?.long} diagnostics={legs.long} /></td>
      <td className="py-1">{windowStatus(w)}</td>
    </tr>
  );
}

/**
 * The ledger's accepted intents for this pair that this browser has no record
 * of (another browser, cleared storage): shown by exact id, claimed by nothing,
 * and no reason to open or refuse a new one (ticket 14).
 */
function LedgerIntents({ candidateId }: { candidateId: string }) {
  const { data, isError } = useCandidateIntents(candidateId);
  const known = new Set(useFundingSubmissions().forCandidate(candidateId).map((s) => s.record.body.intentId));
  const others = (data ?? []).filter((r) => !known.has(r.intentId));
  if (isError) return <p className={`mt-2 ${micro}`}>The ledger's earlier opens of this pair could not be read.</p>;
  if (!others.length) return null;
  return (
    <div className="mt-2">
      <p className={micro}>Opens of this pair recorded in the ledger:</p>
      <ul aria-label="Recorded opens" className={micro}>
        {others.map((r) => (
          <li key={r.intentId} className="num">
            {r.intentId} · {dealSummary(r)} of {r.deal.targetQty} · {fmtTime(toDate(r.acceptedAt))}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The selected pair, both legs fixed as listed: its history and current-rate
 * evidence, and the form that opens exactly this pair through a preview.
 */
export function CandidateDetail({ row, days, snapshotId, admissionOpen }: {
  row: BoardRow; days: HistoryDays; snapshotId: string | null; admissionOpen: boolean;
}) {
  const selectedLegs = row.windows.find((w) => w.days === days)?.legs;
  const unranked = row.windows.filter((w) => w.reasons.length > 0);
  // The venue read behind a window that cannot rank, when it is failing now (e.g. a history read it keeps refusing).
  const failedReads = (['short', 'long'] as const).flatMap((side) => {
    const attempt = unranked.at(-1)?.legs?.[side].lastAttempt;
    return attempt?.outcome === 'error' ? [`${side}: last history read failed (${attempt.detail ?? attempt.reason ?? 'unknown'})`] : [];
  });
  // Which settlement disagrees, and between which values: one line per leg and settlement.
  const conflicts = [...new Map(unranked.flatMap((w) => (['short', 'long'] as const).flatMap((side) =>
    (w.legs?.[side].conflicts ?? []).map((conflict) =>
      [`${side}/${conflict.settledAt}/${conflict.kind}`, { ...conflict, side }] as const)))).values()];
  return (
    <aside aria-label="Candidate detail" className="min-w-0 rounded border border-ink-800 p-3 text-[12px]">
      <div className="flex items-baseline gap-2">
        <h3 className="text-[14px] font-semibold text-ink-50">{row.underlying}</h3>
        <TipLabel className={`ml-auto ${micro}`} title={`Direction is fixed: the short leg receives a positive spread.\nSnapshot\t${snapshotId ?? 'none'}`}>
          Snapshot
        </TipLabel>
      </div>
      <p className="mt-1">
        <span className="text-guava">Short {row.short.venue} {row.short.contractId}</span>
        <span className="mx-1 text-ink-500">→</span>
        <span className="text-grass">Long {row.long.venue} {row.long.contractId}</span>
      </p>
      {row.rateEstimate && <p role="note" aria-label="Funding rate estimate" className="mt-1 text-warning">
        <TipLabel title={ESTIMATE_TIP}>费率差估算</TipLabel>
        {' '}· 空腿 {row.rateEstimate.short.price} · {row.rateEstimate.short.settlement}；多腿 {row.rateEstimate.long.price} · {row.rateEstimate.long.settlement}
      </p>}
      {selectedLegs && (selectedLegs.short.cadence || selectedLegs.long.cadence) && <p className={`mt-1 ${micro}`}
        title="Inferred cadences come from settled timestamps.">
        Cadence {(['short', 'long'] as const).map((side) => {
          const cadence = selectedLegs[side].cadence;
          return `${side} ${cadence?.intervals.map((hours) => `${hours}h`).join(' / ') || 'unknown'}${cadence?.basis === 'inferred' ? ' (inferred)' : ''}`;
        }).join(' · ')}
      </p>}

      <div className="mt-3 overflow-x-auto">
        <table aria-label="History windows" className="w-full">
          <thead className={`text-left ${micro}`}>
            <tr className="[&>th]:pb-1 [&>th]:pr-2 [&>th]:font-normal">
              <th>Window</th><th>{row.rateEstimate ? 'Spread total' : 'Net total'}</th><th>{row.rateEstimate ? 'Spread APR' : 'Net APR'}</th><th>Short total · APR</th><th>Long total · APR</th><th>Coverage</th>
            </tr>
          </thead>
          <tbody>{[row.recent, ...row.windows].map((w) => <WindowRow key={w.days} w={w}
            legs={{ short: row.short.diagnostics, long: row.long.diagnostics }} />)}</tbody>
        </table>
      </div>
      {unranked.length > 0 && (
        <ul aria-label="Why not ranked" className={`mt-1 ${micro}`}>
          {unranked.map((w) => (
            <li key={w.days}>{windowLabel(w.days)} not ranked: {w.reasons.map((r) => reasonText(r, row.underlying)).join('; ')}</li>
          ))}
          {failedReads.map((text) => <li key={text}>{text}</li>)}
          {conflicts.map((c) => <li key={`${c.side}/${c.settledAt}/${c.kind}`}>
            {c.side}: {c.kind === 'special' ? 'special ' : ''}settlement {fmtTime(toDate(c.settledAt))} has conflicting values{' '}
            {c.values.map((v) => (v.intervalHours === null ? v.rate : `${v.rate}/${v.intervalHours}h`)).join(' vs ')}
          </li>)}
        </ul>
      )}
      {selectedLegs && (
        <p className={`mt-1 ${micro}`}>
          Verified {fmtTime(toDate(selectedLegs.short.verifiedAt))} (short) / {fmtTime(toDate(selectedLegs.long.verifiedAt))} (long)
        </p>
      )}

      <div className={section}>
        <h4 className="font-semibold text-ink-100">Current period</h4>
        {row.current ? (
          <>
            {(['short', 'long'] as const).map((side) => {
              const q = row.current![side];
              return (
                <p key={side} className="num">
                  {side === 'short' ? 'Short' : 'Long'} {pctExact(q.rate)}% / {q.intervalHours}h <span className={micro}>read {fmtTime(toDate(q.at))}</span>
                </p>
              );
            })}
            <p className="num">{row.rateEstimate ? 'Rate spread estimate' : 'Net'} {pct(row.current.netAnnualized)} APR at each leg&apos;s own interval</p>
            {row.current.reversed && (
              <p className="text-warning">Current spread runs opposite to the {windowLabel(days)} history — a hint only; the pair is not swapped or re-ranked.</p>
            )}
          </>
        ) : (
          <p className={micro}>No current quote for both legs.</p>
        )}
      </div>

      {row.executionBlockers.length > 0 && <div className={section}>
        <h4 className="font-semibold text-ink-100">Execution limits</h4>
        <ul className="list-disc pl-4">{row.executionBlockers.map((b) => <li key={b}>{reasonText(b, row.underlying)}</li>)}</ul>
      </div>}

      <div className={section}>
        <h4 className="font-semibold text-ink-100">
          <TipLabel title={'Costs, sizing and admission are known only from a preview: every figure is read fresh and checked again on acceptance.\n* Fees, FX, margin and positions are checked only at preview; history-eligible is not permission to open.'}>
            Open this pair
          </TipLabel>
        </h4>
        {snapshotId ? (
          // A new pair or window is a new draft; nothing typed carries over.
          <OpenPair key={`${row.id}/${days}`} row={row} days={days} snapshotId={snapshotId} admissionOpen={admissionOpen} />
        ) : (
          <p className={micro}>No history snapshot is published: nothing can be previewed.</p>
        )}
        <LedgerIntents candidateId={row.id} />
      </div>

      <div className={section}>
        <p className={micro}>
          Held positions and their risk:{' '}
          <button type="button" className={link} onClick={() => goTo('positions')}>Go to Positions</button> ·{' '}
          <button type="button" className={link} onClick={() => goTo('risk')}>Go to Risk</button>
        </p>
      </div>
    </aside>
  );
}
