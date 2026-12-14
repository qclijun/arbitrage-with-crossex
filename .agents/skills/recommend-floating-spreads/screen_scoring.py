"""Payback scoring and deterministic bucketing for floating spread candidates."""

from collections import defaultdict
from decimal import Decimal

from screen_cash import dec


def pair_key(obj):
    """Canonical 5-tuple identity keeping dual-leg quotes distinct."""
    return (obj['coin'], obj['shortVenue'], obj['shortQuote'], obj['longVenue'], obj['longQuote'])


def _payback(cost_bp, apr_pct):
    if cost_bp is None or apr_pct is None or apr_pct <= 0.0:
        return None
    return max(Decimal(0), dec(cost_bp)) * 365 / (dec(apr_pct) * 100)


def score_and_classify(candidates, account_ctx, notional_usd=2000.0):
    """Score candidate pairs for costs, payback, traps, and account-aware flags."""
    conc = (account_ctx or {}).get('concentration') or {}
    coin_pcts = {c['coin']: c for c in conc.get('byCoin') or []}
    venue_pcts = {v['venue']: v for v in conc.get('byVenue') or []}
    high_borrow = {(b['venue'], b['coin']): b for b in (account_ctx or {}).get('highBorrowThinBuckets') or []}
    buckets_map = {(b['venue'], b['coin']): b for b in (account_ctx or {}).get('interestBuckets') or []}
    usdt_liab = (account_ctx or {}).get('usdtLiabilityUsd')
    rates_missing = (account_ctx or {}).get('interestRatesAvailable') is False

    held_by_pair = defaultdict(Decimal)
    for h in (account_ctx or {}).get('heldPairs') or []:
        held_by_pair[pair_key(h)] += Decimal(str(h['notionalUsd']))

    scored = []
    for cand in candidates:
        role = cand['role']
        book = cand.get('book') or {}
        stab = cand.get('stability') or {}
        apr90, apr30, apr7, apr24, apr_now = (
            cand.get('apr90d'), cand.get('apr30d'), cand.get('apr7d'), cand.get('apr24h'), cand.get('aprNow'),
        )

        s_ba, l_ba = book.get('shortBidAskBp'), book.get('longBidAskBp')
        est_cross = None
        if s_ba is not None and l_ba is not None:
            est_cross = (dec(s_ba) + dec(l_ba)) / 2 + 2 * dec(book.get('hedgeWalkSlipBp') or 0)
        mk_fee, tt_fee = dec(role['rtMakerExitFeeBp']), dec(role['rtBothTakerFeeBp'])
        rt_neutral_mk = mk_fee + est_cross if est_cross is not None else None

        entry_ref = book.get('liveEntrySpreadBp')
        if entry_ref is None:
            entry_ref = book.get('entrySpread24hMedBp')
        close_mk, close_tt = book.get('closeMakerExit7dMedBp'), book.get('closeBothTaker7dMedBp')
        rt_basis_mk = mk_fee - dec(entry_ref) - dec(close_mk) if None not in (entry_ref, close_mk) else None
        rt_basis_tt = tt_fee - dec(entry_ref) - dec(close_tt) if None not in (entry_ref, close_tt) else None

        cost_mk = rt_basis_mk if rt_basis_mk is not None else rt_neutral_mk
        cost_tt = rt_basis_tt if rt_basis_tt is not None else (tt_fee + est_cross if est_cross is not None else None)
        cons_apr = min(apr30, apr7) if (apr30 is not None and apr7 is not None) else (apr30 if apr30 is not None else apr7)
        pb_cons = _payback(cost_mk, cons_apr)

        disq, warns, advs = [], [], []
        sv, lv, coin = cand['shortVenue'], cand['longVenue'], cand['coin']
        sq, lq = cand['shortQuote'], cand['longQuote']

        if cand.get('executionBlockers'):
            disq.append('execution-blocked')
        # Instantaneous reversal is a timing warning, not a hard trap:
        # longer windows may still be strong, so it never disqualifies alone.
        min_depth, walk_ratio = book.get('minTop5DepthUsd24h'), book.get('canWalkRatio24h')
        if min_depth is not None and dec(min_depth) < max(dec(notional_usd), 2500) and (walk_ratio is not None and walk_ratio < 0.5):
            disq.append('thin-book')
        med24_bp, live_bp = book.get('entrySpread24hMedBp'), book.get('liveEntrySpreadBp')
        if med24_bp is not None and med24_bp < -3.0 and (live_bp is None or dec(live_bp) < -2):
            disq.append('adverse-entry-basis')
        if apr24 is not None and apr24 < -2.0:
            disq.append('recent-24h-severe-neg')
        t30, p30, min30 = stab.get('totalDays30'), stab.get('posDays30'), stab.get('minDaily30')
        if (t30 and p30 is not None and (p30 / t30) < 0.70) or (min30 is not None and min30 < -15.0):
            disq.append('unstable-30d')

        if book.get('bookStatus') in ('missing', 'insufficient') or cost_mk is None or min_depth is None:
            warns.append('book-unverified')
        if cand.get('currentReversed') or (apr_now is not None and apr_now <= 0.0):
            warns.append('current-reversed')
        if apr24 is not None and -2.0 <= apr24 < 0.0:
            warns.append('recent-24h-negative')
        edge24 = book.get('basisEdgeVs24hBp')
        if edge24 is not None and dec(edge24) < dec('-1.2'):
            warns.append('below-24h-basis')
        if (lv, lq) in high_borrow or (sv, sq) in high_borrow:
            warns.append('high-borrow-venue')
        if lq == 'USDT' and usdt_liab is not None and dec(usdt_liab) > 0:
            warns.append('adds-usdt-liability')
        if rates_missing:
            warns.append('borrow-unverified')
        held_usd = held_by_pair.get(pair_key(cand), Decimal(0))
        if held_usd > 0.0:
            warns.append('already-held')
        s_share = (venue_pcts.get(sv) or {}).get('shortPct') or 0.0
        if s_share >= 50.0:
            warns.append('concentrated-short-venue')
        c_info = coin_pcts.get(coin) or {}
        if (c_info.get('notionalPct') or 0.0) >= 35.0 or (c_info.get('imPct') or 0.0) >= 35.0:
            warns.append('concentrated-coin')
        if apr90 is None:
            warns.append('no-90d-history')
        elif apr90 < 1.0:
            warns.append('weak-90d')
        if cand.get('rateEstimate'):
            warns.append('rate-estimate')
        if role.get('slowHedgeMs') is not None:
            warns.append('slow-hedge')

        if role.get('hasSpecialFee'):
            advs.append('low-fee-usdc')
        if not cand.get('rateEstimate'):
            advs.append('exact-basis')
        if t30 and t30 >= 25 and p30 is not None and (p30 / t30) >= 0.90:
            advs.append('high-stability-30d')
        l_bucket = buckets_map.get((lv, lq))
        if lq == 'USDC' and l_bucket and dec(l_bucket['rateAprPct']) <= 4:
            advs.append('low-borrow-venue')
        if s_share < 40.0:
            advs.append('diversifies-short-venue')

        scored.append({
            **cand,
            'costs': {
                'rtNeutralMakerExitBp': rt_neutral_mk,
                'rtBasisAwareMakerExitBp': rt_basis_mk,
                'rtBasisAwareBothTakerBp': rt_basis_tt,
                'effectiveMakerExitBp': cost_mk,
                'effectiveBothTakerBp': cost_tt,
                'paybackMakerExit30d': _payback(cost_mk, apr30),
                'paybackMakerExit7d': _payback(cost_mk, apr7),
                'paybackBothTaker30d': _payback(cost_tt, apr30),
                'paybackBothTaker7d': _payback(cost_tt, apr7),
                'paybackConservativeDays': pb_cons,
            },
            'heldNotionalUsd': held_usd,
            'disqualifiers': disq,
            'warnings': warns,
            'advantages': advs,
        })

    recommended, watch_or_rotate, avoid_traps = [], [], []
    for e in scored:
        apr30, apr7, apr24 = e.get('apr30d'), e.get('apr7d'), e.get('apr24h')
        reversed_now = 'current-reversed' in e['warnings']
        if e['disqualifiers']:
            e['bucket'] = 'avoid_traps'
            avoid_traps.append(e)
        elif reversed_now:
            # Timing warning only: watch, never recommend at a negative
            # instant, and never drop out of every bucket for weak windows.
            e['bucket'] = 'watch_or_rotate'
            watch_or_rotate.append(e)
        elif (
            ('already-held' in e['warnings'] and 'concentrated-coin' in e['warnings'])
            or 'recent-24h-negative' in e['warnings']
            or 'book-unverified' in e['warnings']
            or apr30 is None or apr30 < 3.0
            or apr7 is None or apr7 < 3.0
            or apr24 is None
        ):
            if (apr30 is not None and apr30 >= 4.0) or (apr7 is not None and apr7 >= 4.0):
                e['bucket'] = 'watch_or_rotate'
                watch_or_rotate.append(e)
        elif apr24 >= 0.0:
            e['bucket'] = 'recommended'
            recommended.append(e)

    recommended.sort(key=lambda x: (
        x['costs']['paybackConservativeDays'] if x['costs']['paybackConservativeDays'] is not None else 9999.0,
        -(min(x['apr30d'], x['apr7d'])),
        -(x.get('rank30d') is not None),
    ))
    watch_or_rotate.sort(key=lambda x: -(x.get('apr30d') or x.get('apr7d') or 0.0))
    avoid_traps.sort(key=lambda x: min(x.get('rank30d') or 999, x.get('rank7d') or 999))
    return {'recommended': recommended, 'watch_or_rotate': watch_or_rotate, 'avoid_traps': avoid_traps, 'all': scored}
