#!/usr/bin/env python3
"""Read-only open review collector for funding-two-leg positions.

Gathers deal/intent/trades, salted-hash engine observation trace, local
funding-history and book-samples analytics, opportunities ranking, positions
concentration, and risk_report IM buffer into one compact output.
"""

import argparse
import json
import subprocess
import sys
import urllib.error
from pathlib import Path

OPEN_DIR = Path(__file__).resolve().parent
CARRY_DIR = OPEN_DIR.parent / 'review-two-leg-carry'
for _d in (str(OPEN_DIR), str(CARRY_DIR)):
    if _d not in sys.path:
        sys.path.insert(0, _d)

from funding_sources import Gap, ROOT, api, local_contract_id, utc  # noqa: E402
from open_sources import (  # noqa: E402
    analyze_book_samples, analyze_funding_history, compute_cost_and_payback,
    parse_obs_deal, summarize_portfolio_concentration,
)

DEAL_LIST_CAP = 100


def _base_coin(contract):
    return contract.split('_')[2] if contract.count('_') >= 3 else None


def _venue(contract):
    return contract.split('_')[0]


def _quote(contract):
    return contract.split('_')[3] if contract.count('_') >= 3 else None


def _pick_deal(deals, deal_id, coin):
    two_leg = [d for d in deals if d.get('pair', {}).get('purpose') == 'funding-two-leg']
    if deal_id:
        wanted = deal_id if deal_id.startswith('fi-') else f'fi-{deal_id}'
        matches = [d for d in two_leg if d['pair']['id'] == wanted]
        if not matches:
            raise Gap(f'deal not found: {wanted}')
        return matches[0], two_leg
    if coin:
        two_leg = [d for d in two_leg if _base_coin(d['pair']['a']['contract']) == coin.upper()]
    if not two_leg:
        raise Gap(f'no funding-two-leg deal for {coin or "any coin"}')
    filled = [d for d in two_leg if float(json.loads(d['pair'].get('reportJson') or '{}').get('aFilled') or 0) > 0]
    chosen = sorted(filled or two_leg, key=lambda d: int(d['pair']['createdAt']), reverse=True)[0]
    return chosen, [d for d in deals if d.get('pair', {}).get('purpose') == 'funding-two-leg']


def _safe_intent(intent_id, gaps):
    if not intent_id:
        gaps.append('intentId missing from purposeContext')
        return None
    try:
        return api(f'/api/funding/intents/{intent_id}')
    except (Gap, urllib.error.URLError, OSError, ValueError) as exc:
        gaps.append(f'intent {intent_id}: {exc}')
        return None


def _read_risk(trade_im, gaps):
    try:
        proc = subprocess.run(
            [sys.executable, str(ROOT / 'scripts/risk_report.py'), '--json'],
            capture_output=True, text=True, timeout=30, check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        gaps.append(f'risk_report failed: {exc}')
        return None
    if proc.returncode not in (0, 2) or not proc.stdout.strip():
        gaps.append(f'risk_report exit={proc.returncode}')
        return None
    try:
        rj = json.loads(proc.stdout)
    except ValueError as exc:
        gaps.append(f'risk_report invalid json: {exc}')
        return None
    flat = {}
    for chk in rj.get('checks') or []:
        for mk, mv in (chk.get('metrics') or {}).items():
            if isinstance(mv, dict):
                flat[mk] = mv.get('value')
    im_cov = flat.get('gate.im_coverage')
    eq = flat.get('gate.equity_usd')
    cur_im = (eq / im_cov) if (eq and im_cov) else None
    pre_cov = (eq / (cur_im - trade_im)) if (cur_im and trade_im and cur_im > trade_im) else None
    buf_115 = (eq - 1.15 * cur_im) if (eq and cur_im) else None
    return {
        'status': rj.get('status'),
        'counts': rj.get('counts'),
        'imCoverage': im_cov,
        'mmHealthRatio': flat.get('gate.mm_health_ratio'),
        'equityUsd': eq,
        'upnlUsd': flat.get('gate.upnl_usd'),
        'liabUsdt': flat.get('gate.liability_usdt'),
        'liabUsdc': flat.get('gate.liability_usdc'),
        'dailyInterestUsd': flat.get('gate.interest_daily_usd'),
        'tradeImUsd': trade_im,
        'preTradeImCoverageEst': pre_cov,
        'bufferToWarn115Usd': buf_115,
    }


def _summarize_opp(opp_data, candidate_id, coin):
    rows = (opp_data or {}).get('rows') or []
    def fmt(r):
        wins = {w['days']: w for w in r.get('windows') or []}
        w30, w7 = wins.get(30) or {}, wins.get(7) or {}
        rec, cur = r.get('recent') or {}, r.get('current') or {}
        return {
            'rank': r.get('rank'), 'coin': r.get('underlying'),
            'short': r['short']['venue'], 'long': r['long']['venue'],
            'apr30d': float(w30['netAnnualized']) * 100.0 if w30.get('netAnnualized') else None,
            'apr7d': float(w7['netAnnualized']) * 100.0 if w7.get('netAnnualized') else None,
            'apr24h': float(rec['netAnnualized']) * 100.0 if rec.get('netAnnualized') else None,
            'aprNow': float(cur['netAnnualized']) * 100.0 if cur.get('netAnnualized') else None,
            'blockers': [b.get('code', b) if isinstance(b, dict) else b for b in r.get('executionBlockers') or []],
        }
    target = next((fmt(r) for r in rows if r.get('id') == candidate_id), None)
    top5 = [fmt(r) for r in rows[:5]]
    alt5 = [fmt(r) for r in rows if r.get('underlying') != coin.upper() and not r.get('executionBlockers')][:5]
    return {'snapshotId': opp_data.get('snapshotId'), 'rankedCount': opp_data.get('rankedCount'),
            'target': target, 'top5': top5, 'nonCoinTop5': alt5}


def collect_report(deal_id=None, coin=None, with_risk=True):
    gaps = []
    deals = api(f'/api/deals?limit={DEAL_LIST_CAP}')
    target, all_two_leg = _pick_deal(deals, deal_id, coin)
    pair = target['pair']
    orders = target.get('orders') or []
    ctx = json.loads(pair.get('purposeContext') or '{}')
    intent_data = _safe_intent(ctx.get('intentId'), gaps)
    intent_content = (intent_data or {}).get('content')

    base = _base_coin(pair['a']['contract'])
    va, vb = _venue(pair['a']['contract']), _venue(pair['b']['contract'])
    short_v = va if pair['a']['side'] == 'SELL' else vb
    long_v = vb if pair['a']['side'] == 'SELL' else va
    qa, qb = _quote(pair['a']['contract']), _quote(pair['b']['contract'])
    short_q, long_q = (qa, qb) if pair['a']['side'] == 'SELL' else (qb, qa)
    legs_meta = (intent_content or {}).get('legs') or {}
    short_cid = (legs_meta.get('short') or {}).get('contractId') or local_contract_id(short_v, base)
    long_cid = (legs_meta.get('long') or {}).get('contractId') or local_contract_id(long_v, base)

    oid_set = {str(o.get('venueOrderId')) for o in orders if o.get('venueOrderId')}
    cid_set = {str(o.get('clientId')) for o in orders if o.get('clientId')}
    matched_trades = []
    try:
        tdata = api('/api/trades')
        tlist = tdata if isinstance(tdata, list) else (tdata.get('trades') or tdata.get('items') or [])
        matched_trades = [t for t in tlist if str(t.get('orderId')) in oid_set or str(t.get('text')) in cid_set]
    except (Gap, urllib.error.URLError, OSError, ValueError) as exc:
        gaps.append(f'/api/trades: {exc}')
    report = json.loads(pair.get('reportJson') or '{}')
    if float(report.get('aFilled') or 0) > 0 and not matched_trades:
        gaps.append('trades: matched fills outside recent /api/trades window (fees estimated from intent)')

    obs = parse_obs_deal(ROOT / 'data/engine-observation/details', pair, orders, matched_trades)
    if obs.get('status') != 'ok':
        gaps.append(f"observation: {obs.get('reason')}")
    eng_cfg_path = ROOT / 'engine-config.json'
    eng_cfg = json.loads(eng_cfg_path.read_text()) if eng_cfg_path.exists() else None

    opp_summary = None
    try:
        opp_summary = _summarize_opp(api('/api/funding/opportunities?limit=50'), ctx.get('candidateId'), base)
    except (Gap, urllib.error.URLError, OSError, ValueError) as exc:
        gaps.append(f'/api/funding/opportunities: {exc}')

    fhist = analyze_funding_history(ROOT / 'data/funding-history.sqlite', short_v, short_cid, long_v, long_cid, None, base)
    if fhist.get('status') != 'ok':
        gaps.append(f"funding-history: {fhist.get('reason')}")

    filled_qty = float(report.get('aFilled') or 0)
    qty = filled_qty if filled_qty > 0 else float(pair.get('targetQty') or 0)
    books = analyze_book_samples(ROOT / 'data/book-samples.sqlite', short_v, long_v, base, qty, int(pair['createdAt']),
                                 short_quote=short_q, long_quote=long_q)
    if books.get('status') != 'ok':
        gaps.append(f"book-samples: {books.get('reason')}")

    portfolio = None
    try:
        portfolio = summarize_portfolio_concentration(api('/api/positions'))
    except (Gap, urllib.error.URLError, OSError, ValueError) as exc:
        gaps.append(f'/api/positions: {exc}')

    trade_im = sum(float((legs_meta.get(s) or {}).get('margin') or 0) for s in ('short', 'long')) or None
    risk = _read_risk(trade_im, gaps) if with_risk else None
    cost = compute_cost_and_payback(pair, orders, intent_content, matched_trades, books, fhist)

    prior = []
    target_key = (base, tuple(sorted((va, vb))))
    for d in all_two_leg:
        p2 = d['pair']
        if p2['id'] == pair['id']:
            continue
        k2 = (_base_coin(p2['a']['contract']), tuple(sorted((_venue(p2['a']['contract']), _venue(p2['b']['contract'])))))
        if k2 != target_key:
            continue
        rep2 = json.loads(p2.get('reportJson') or '{}')
        ctx2 = json.loads(p2.get('purposeContext') or '{}')
        ic2 = (_safe_intent(ctx2.get('intentId'), []) or {}).get('content') or {}
        prior.append({
            'deal': p2['id'], 'openedUtc': utc(int(p2['createdAt'])),
            'makerVenue': _venue(p2['a']['contract']), 'qty': p2.get('targetQty'),
            'previewSpBp': ic2.get('entrySpreadBp'), 'floorBp': p2.get('entryFloorBp'),
            'actualSpBp': rep2.get('actualEntrySpreadBp'), 'reason': rep2.get('reason'),
        })
        if len(prior) >= 5:
            break

    return {
        'deal': pair['id'], 'intentId': ctx.get('intentId'), 'sliceId': f"fs-{ctx.get('intentId')}" if ctx.get('intentId') else None,
        'coin': base, 'shortVenue': short_v, 'longVenue': long_v, 'makerLeg': 'A/' + va,
        'openedUtc': utc(int(pair['createdAt'])), 'qty': qty, 'mode': pair.get('mode'), 'reason': report.get('reason'),
        'unhedged': report.get('unhedged'), 'entryFloorBp': pair.get('entryFloorBp'),
        'aAvgFill': report.get('aAvgFill'), 'bAvgFill': report.get('bAvgFill'),
        'engineConfig': eng_cfg, 'observation': obs, 'cost': cost, 'opportunities': opp_summary,
        'fundingHistory': fhist, 'bookSamples': books, 'portfolio': portfolio, 'risk': risk,
        'priorSamePair': prior, 'gaps': gaps,
    }


def _f(v, fmt='.2f', na='-'):
    return na if v is None else format(v, fmt)


def _q(v, na='-'):
    return na if v is None else f'{float(v):.8f}'.rstrip('0').rstrip('.')


def print_human(d):
    obs_t, c, fh, bs = d['observation'].get('timings') or {}, d['cost'], d['fundingHistory'], d['bookSamples']
    print(f"=== {d['deal']} | {d['coin']} S:{d['shortVenue']} L:{d['longVenue']} | maker={d['makerLeg']} | opened={d['openedUtc']} UTC ===")
    print(f"Status: mode={d['mode']} qty={_q(d['qty'])} notional=${c['notional']:.2f} unhedged={d['unhedged']} reason={d['reason']}")
    print(f"Execution: total={_f(obs_t.get('totalSec'))}s setup={_f(obs_t.get('setupSec'))}s discovery={_f(obs_t.get('fillDiscoverySec'),'.3f')}s "
          f"exposure={_f(obs_t.get('oneLegExposureSec'),'.3f')}s cancel422={obs_t.get('cancel422Count')} cacheHits={obs_t.get('entryQuoteCacheHits')} "
          f"evidence={d['observation'].get('evidence')}")
    if (
        obs_t.get('makerBookPendingCount') or obs_t.get('hedgeBookPendingCount')
        or obs_t.get('asyncBookReceiptCount') or obs_t.get('interleavedMakerOrderPolls')
        or obs_t.get('concurrentBookWindows')
    ):
        print(
            f"  asyncBook: makerPending={obs_t.get('makerBookPendingCount', 0)} "
            f"hedgePending={obs_t.get('hedgeBookPendingCount', 0)} "
            f"asyncReceipts={obs_t.get('asyncBookReceiptCount', 0)}"
            f"(A={obs_t.get('asyncMakerBookReceiptCount', 0)},B={obs_t.get('asyncHedgeBookReceiptCount', 0)}) "
            f"concurrent={obs_t.get('concurrentBookWindows', 0)} "
            f"interleavedPolls={obs_t.get('interleavedMakerOrderPolls', 0)} "
            f"maxSyncTick={_f(obs_t.get('maxSyncTickWallMs'), '.0f')}ms "
            f"maxAsyncBook={_f(obs_t.get('maxAsyncBookDurMs'), '.0f')}ms"
        )
    fill_waves = obs_t.get('fillWaves') or []
    if len(fill_waves) > 1:
        for idx, w in enumerate(fill_waves, 1):
            print(f"  fill #{idx}: qty={_q(w.get('makerQty'))}->{_q(w.get('hedgeQty'))} "
                  f"discovery={_f(w.get('fillDiscoverySec'),'.3f')}s exposure={_f(w.get('oneLegExposureSec'),'.3f')}s")
    for t in d['observation'].get('ticks') or []:
        ops = ', '.join(f"{o['op']}:{o.get('venue') or ''}={_f(o.get('durMs'),'.0f')}ms"
                        + (f"[{o['httpStatus']}]" if 'httpStatus' in o else '') for o in t['ops'])
        async_ops = ', '.join(
            f"{o['op']}:{o.get('leg') or ''}/{o.get('venue') or ''}={_f(o.get('durMs'),'.0f')}ms@{o['tReceiptSec']:.3f}s"
            + (f"[{o['httpStatus']}]" if 'httpStatus' in o else '')
            for o in (t.get('asyncOps') or [])
        )
        wall = f", wall={t['wallMs']:.0f}ms" if t.get('wallMs') is not None else ''
        async_part = f" | async: {async_ops}" if async_ops else ''
        print(f"  tk {t['tick']} ({t['tStartSec']:.2f}-{t['tEndSec']:.2f}s{wall}) act={t['action']}/{t['reasonCode']} "
              f"sp={t['restingSpreadBp'] or t['entrySpreadBp'] or '-'} | {ops}{async_part}")
    print(f"Cost ({c['feeSource']}): openFee={c['openFeeTotal']:.4f} (A={c['openFeeA']:.4f} B={c['openFeeB']:.4f}) | "
          f"previewSp={_f(c['previewSpreadBp'],'+.2f')}bp floor={_f(c['entryFloorBp'],'+.2f')}bp actualSp={_f(c['actualSpreadBp'],'+.2f')}bp "
          f"(${_f(c['actualSpreadUsd'],'+.3f')})")
    print(f"RoundTrip: preview={_f(c['previewNormalOneTime'])} | fee+entry={_f(c['roundTripFeeAndEntryUsd'])} | "
          f"bothTaker={_f(c['roundTripBothTakerUsd'])} (closeMed={_f(c['closeSpreadMedBp'].get('bothTaker'),'+.2f')}bp) | "
          f"makerExit={_f(c['roundTripMakerExitUsd'])}")
    for s in c.get('scenarios') or []:
        print(f"  payback {s['label']:12s}: apr={_f(s['aprPct'])}% daily=${_f(s['dailyUsd'])} | "
              f"bothTaker={_f(s['paybackBothTakerDays'],'.1f')}d (${_f(s['netHoldBothTakerUsd'],'+.2f')}) | "
              f"makerExit={_f(s['paybackMakerExitDays'],'.1f')}d (${_f(s['netHoldMakerExitUsd'],'+.2f')})")
    if fh.get('status') == 'ok':
        w, st = fh['windows'], fh['stability90d']
        print(f"FundingHist: 24h={_f(w['1d'])}% 7d={_f(w['7d'])}% 30d={_f(w['30d'])}% 90d={_f(w['90d'])}% | "
              f"90d med={_f(st['medianDailyApr'])}% p10={_f(st['p10DailyApr'])}% pos={st['positiveDays']}/{st['totalDays']} maxNeg={st['maxNegStreak']}d")
        for p in fh.get('comparisons') or []:
            print(f"  peer {p['pair']:22s}: 24h={_f(p['1d'])}% 7d={_f(p['7d'])}% 30d={_f(p['30d'])}% 90d={_f(p['90d'])}% pos={p['positiveDays']}/{p['totalDays']}")
    if bs.get('status') == 'ok':
        print(f"Book7d ({bs['matchedMinutes']}m): midBasis={_f(bs['midBasisBp']['med'],'+.2f')}bp "
              f"longMakerOpen={_f(bs['openSpreadBp']['longMaker']['med'],'+.2f')}bp "
              f"shortMakerOpen={_f(bs['openSpreadBp']['shortMaker']['med'],'+.2f')}bp")
    if d.get('risk'):
        rk = d['risk']
        print(f"Risk ({rk['status']}): IMcov={_f(rk['imCoverage'],'.3f')}x (preEst={_f(rk['preTradeImCoverageEst'],'.3f')}x, buf1.15=${_f(rk['bufferToWarn115Usd'],'+.1f')}) | "
              f"equity=${_f(rk['equityUsd'],',.1f')} liabUSDT={_f(rk['liabUsdt'])} liabUSDC={_f(rk['liabUsdc'])}")
    if d.get('portfolio'):
        pf = d['portfolio']
        top_c = ', '.join(f"{x['coin']}:{x['imPct']:.1f}%" for x in pf['byCoin'][:4])
        top_v = ', '.join(f"{x['venue']}:short={x['shortPct']:.1f}%,IM={x['imPct']:.1f}%" for x in pf['byVenue'][:4])
        print(f"Concentration (notional=${pf['totalSingleSideNotional']:,.0f}, IM=${pf['totalIM']:,.0f}): coins=[{top_c}] | venues=[{top_v}]")
    if d['gaps']:
        print('GAPS:', '; '.join(d['gaps']))


def main():
    ap = argparse.ArgumentParser(description='Read-only open review collector for funding-two-leg deals.')
    ap.add_argument('--deal', help='deal id (fi-... or bare uuid)')
    ap.add_argument('--latest', action='store_true', help='pick newest funding-two-leg deal')
    ap.add_argument('--coin', help='filter --latest by base coin, e.g. DOGE')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--no-risk', action='store_true', help='skip scripts/risk_report.py')
    args = ap.parse_args()
    try:
        out = collect_report(deal_id=args.deal, coin=args.coin, with_risk=not args.no_risk)
    except Gap as exc:
        print(f'error: {exc}', file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps(out, indent=1, ensure_ascii=False))
    else:
        print_human(out)
    return 2 if out.get('gaps') else 0


if __name__ == '__main__':
    sys.exit(main())
