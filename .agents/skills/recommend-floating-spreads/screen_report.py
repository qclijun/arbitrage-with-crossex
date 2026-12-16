"""Text rendering for read-only spread reports."""

from screen_cash import HORIZONS, SHOCKS, dec


def _fmt_pct(v, w=6):
    return f'{dec(v):+{w}.2f}%' if v is not None else f"{'N/A':>{w + 1}}"


def _fmt_bp(v, w=5):
    return f'{dec(v):+{w}.1f}' if v is not None else f"{'N/A':>{w}}"


def _fmt_row_table(rows, limit, include_disq=False):
    lines = []
    hdr = (
        f"{'PAIR':32} | {'rk30/7':>6} | {'90d':>7} {'30d':>7} {'7d':>7} {'24h':>7} {'now':>7} "
        f"| {'+d/30':>5} {'minD':>6} | {'MKR(ms)':>10} {'RTmk/tt':>10} | {'24hMed(bp)':>11} {'Dep5($)':>7} "
        f"| {'PB30/7':>8} {'Lv':>3} | TAGS"
    )
    lines.append(hdr)
    for r in rows[:limit]:
        pair = f"{r['coin']:4} {r['shortVenue'][:5]}({r['shortQuote'][:4]})->{r['longVenue'][:5]}({r['longQuote'][:4]})"
        rk = f"{r.get('rank30d') or '-'}/{r.get('rank7d') or '-'}"
        st = r.get('stability') or {}
        pos_s = f"{st['posDays30']}/{st['totalDays30']}" if st.get('totalDays30') else '-/-'
        min_d = f"{st['minDaily30']:+5.1f}%" if st.get('minDaily30') is not None else '  N/A'
        role, c, bk = r['role'], r['costs'], r.get('book') or {}
        mkr = f"{role['makerSide'][0].upper()}:{role['makerVenue'][:4]}({int(role['hedgeLatencyMs']) if role['hedgeLatencyMs'] is not None else '-'})"
        mk_s = f"{dec(c['effectiveMakerExitBp']):.1f}" if c.get('effectiveMakerExitBp') is not None else 'N/A'
        tt_s = f"{dec(c['effectiveBothTakerBp']):.1f}" if c.get('effectiveBothTakerBp') is not None else 'N/A'
        rt_s = f'{mk_s}/{tt_s}'
        sp_s = _fmt_bp(bk.get('entrySpread24hMedBp'))
        dep = f"{dec(bk['minTop5DepthUsd24h'])/1000:5.1f}k" if bk.get('minTop5DepthUsd24h') is not None else '   N/A'
        pb = '/'.join(f'{dec(v):.1f}' if v is not None else '-'
                      for v in (c['paybackMakerExit30d'], c['paybackMakerExit7d']))
        lev = str(r.get('pairMaxLeverage') or '-')
        tags = (r['disqualifiers'] if include_disq else []) + r['warnings'] + r['advantages']
        lines.append(
            f"{pair:32} | {rk:>6} | {_fmt_pct(r.get('apr90d'))} {_fmt_pct(r.get('apr30d'))} {_fmt_pct(r.get('apr7d'))} "
            f"{_fmt_pct(r.get('apr24h'))} {_fmt_pct(r.get('aprNow'))} | {pos_s:>5} {min_d:>6} | {mkr:>10} {rt_s:>10} "
            f"| {sp_s:>11} {dep:>7} | {pb:>8} {lev:>3} | {','.join(tags)}"
        )
    return lines


def format_report(data):
    """Render concise human-readable screening summary."""
    bm, ac = data['boardMeta'], data['account']
    lines = [
        f"as-of {data['asOfTaipei']} ({data['asOfUtc']}) | ref=${dec(data['notionalUsd']):.2f} | "
        f"evaluated={bm['evaluatedCount']}/{bm['ranked30d']} | admission={'OPEN' if bm['admissionOpen'] else 'OFF'}",
    ]
    if data.get('offlineReplay'):
        lines.insert(0, 'OFFLINE REPLAY | historical data only, including admission and risk')
    rk = ac.get('risk') or {}
    rk_s = f"risk={rk['status']}({rk.get('counts')})" if rk else 'risk=SKIPPED'
    liq = ac.get('liquidationDistancePct')
    liq_s = f" liq={liq * 100:.1f}%" if liq is not None else ''
    lines.append(
        f"Account: eq=${ac['marginBalance']} im=${ac['initialMargin']} avail=${ac['availableMargin']} "
        f"IMcov={ac['imCoverage']}x (buf1.15=${ac['bufferToWarn115Usd']}) MM={ac['mmHealthRatio']}x{liq_s} | {rk_s}"
    )
    if ac.get('interestRatesAvailable') is False:
        lines.append(f"Borrow: UNKNOWN ({ac.get('interestRatesError')})")
    elif dec(ac.get('usdtLiabilityUsd') or 0) > 0 or ac['highBorrowThinBuckets']:
        hb = ', '.join(f"{b['venue']}/{b['coin']} eq=${b['equity']}@{b['rateAprPct']}%" for b in ac['highBorrowThinBuckets'])
        lines.append(
            f"Borrow: USDT liab=${ac['usdtLiabilityUsd']}@{ac['usdtBorrowAprPct']}% (${ac['usdtDailyInterestUsd']}/d)"
            + (f" | HighBorrowThin: {hb}" if hb else '')
        )
    conc = ac['concentration']
    c_top = ', '.join(f"{c['coin']}:{c['notionalPct']:.0f}%(IM{c['imPct']:.0f}%)" for c in conc['byCoin'][:4])
    v_top = ', '.join(f"{v['venue']}:S{v['shortPct']:.0f}%/IM{v['imPct']:.0f}%" for v in conc['byVenue'][:4])
    lines.append(f"Concentration (1-side=${dec(conc['totalSingleSideNotional']):.0f}): coins=[{c_top}] | venues=[{v_top}]")

    if data['executionTimes']:
        lat = ', '.join(f"{ex}:{d['medianMs']:.0f}ms(n={d['samples']})" for ex, d in data['executionTimes'].items())
        lines.append(f"TakerLatency(IOC): {lat}")

    stress = data.get('venueStress')
    if stress and stress['total']:
        vals = ', '.join(f'{v}={dec(delta):+.3f}' for v, delta in stress['dailyDeltaUsd'].items())
        lines.append(f"Venue funding zero (7d gross $/day change, covered {stress['covered']}/{stress['total']}): "
                     f"{vals or 'UNKNOWN'}")

    if data['rotationSources']:
        rot_items = []
        for r in data['rotationSources']:
            extra = []
            if r.get('winningLegUpnlPct') is not None and r.get('winningLegSide'):
                extra.append(f"win({r['winningLegSide']})={r['winningLegUpnlPct']}%")
            if r.get('reasons'):
                extra.append('[' + ','.join(r['reasons']) + ']')
            tail = (' ' + ' '.join(extra)) if extra else ''
            rot_items.append(
                f"{r['coin']} {r['shortVenue']}/{r['longVenue']}(${dec(r['notionalUsd']):.2f}: "
                f"now={_fmt_pct(r['aprNow'])}, 30d={_fmt_pct(r['apr30d'])}{tail})"
            )
        lines.append(f"RotationSources (review): {'; '.join(rot_items)}")

    lines.append(f"\n--- Recommended ({len(data['recommended'])}) ---")
    lines.extend(_fmt_row_table(data['recommended'], data['top']))
    if data['recommended']:
        lines.extend(_economics(data))
    if data['watchOrRotate']:
        lines.append(f"\n--- Watch / Rotate ({len(data['watchOrRotate'])}) ---")
        lines.extend(_fmt_row_table(data['watchOrRotate'], 6))
    if data['avoidTraps']:
        lines.append(f"\n--- Avoid / Traps ({len(data['avoidTraps'])}) ---")
        lines.extend(_fmt_row_table(data['avoidTraps'], 8, include_disq=True))
    if data['gaps']:
        lines.append(f"\nGAPS: {'; '.join(data['gaps'])}")
    return '\n'.join(lines)


def _pair(r):
    return f"{r['coin']} {r['shortVenue']}({r['shortQuote']})->{r['longVenue']}({r['longQuote']})"


def _value(v):
    return 'UNKNOWN' if v is None else f'{dec(v):.3f}'


def _economics(data):
    h = str(data['horizonDays'])
    horizons = '/'.join(map(str, HORIZONS))
    shocks = '/'.join(label for _, label, _ in SHOCKS)
    targets = {r['id']: r for r in data['recommended']}
    lines = [
        f"\n--- {h}d efficiency scenario | flat prices, fees funded by bucket, max leverage IM ---",
        f"Rank | short -> long | max lev S/L | IM / MM / buffer $ | net $ {horizons}d | IM return % | "
        f"debt change $ {shocks} | net PB days | half carry / worse exit 5bp $",
    ]
    ordered = sorted(targets.values(), key=lambda x: x['economics']['efficiencyRank'] or float('inf'))
    if not data['accountComparison']:
        lines.append('Account ranking UNKNOWN (risk or data gaps). Conditional estimates only.')
    for r in ordered[:data['top']]:
        e = r['economics']
        net = '/'.join(_value(e['periods'].get(str(k), {}).get('netUsd')) for k in HORIZONS)
        debt = '/'.join(_value((e['borrow'].get(k) or {}).get('debtDeltaUsd')) for k, _, _ in SHOCKS)
        tiers = e.get('entryTiers', {})
        lev = '/'.join(tiers.get(side, {}).get('leverage_max', '?') for side in ('short', 'long'))
        roi = _value(e['periods'].get(h, {}).get('returnOnImPct'))
        stress = e['stressNetUsd']
        before = _value(e['beforeInterestUsd'].get(h))
        lines.append(
            f"{e['efficiencyRank'] or '-'} | {_pair(r)} | {lev} "
            f"| {_value(e['minimumImUsd'])}/{_value(e['requiredMmUsd'])}/{_value(e['bufferAfterEntryUsd'])} | {net} | {roi} | {debt} "
            f"| {_value(e['netPaybackDays'])} | {_value(stress.get('halfCarry'))}/{_value(stress.get('exitWorse5bp'))} "
            f"| pre-interest ${before} | {','.join(e['missing'] + r['warnings'])}"
        )
    if data['rotationSources'] and targets:
        lines.append(f'--- {h}d rotation estimates | independent scenarios, execution unverified ---')
    for old in data['rotationSources']:
        top_target = old['comparisons'][0]['targetId'] if old['comparisons'] else None
        seen = set()
        for idx, x in enumerate(old['comparisons']):
            category = x['category']
            is_parallel_top = x['targetId'] == top_target and (
                idx == 0 or x.get('fullToRealize') or x.get('retainedSymbol')
            )
            if not is_parallel_top and category in seen:
                continue
            seen.add(category)
            new = targets[x['targetId']]
            path = f"keep {x['retainedSide']} {x['retainedSymbol']}" if x.get('retainedSymbol') else 'replace both'
            prefix = f"{category} | {_pair(old)} => {_pair(new)}"
            if not x['periods']:
                lines.append(f"{prefix} | {x['missing']}")
                continue
            if x.get('missing'):
                prefix += f" | missing {x['missing']}"
            period = x['periods'][h]
            pb = _value(x['paybackDays']) if x['paybackDays'] is not None else x['paybackStatus']
            dr = x.get('debtRepay') or {}
            pref_s = ' [preferRealizeOnly]' if x.get('preferRealizeOnly') else ''
            repay_s = (
                f" | repay ${_value(dr.get('repaidUsd'))} fee ${_value(dr.get('transferFeeUsd'))} "
                f"save/yr ${_value(dr.get('annualInterestSavedUsd'))}"
            ) if dr else ''
            lines.append(
                f"{prefix}{pref_s} | {path} ${_value(x['notionalUsd'])} qty={x['sourceQty']} targetQty={x['targetQty']} targetUSD={_value(x['targetNotionalUsd'])} | hold ${_value(period['holdUsd'])} "
                f"switch ${_value(period['switchUsd'])} delta ${_value(period['deltaUsd'])} vsRealize ${_value(period.get('deltaVsRealizeUsd'))} "
                f"| cost ${_value(x['incrementalCostUsd'])} gain/day ${_value(x['dailyDeltaUsd'])} PB(d) {pb}{repay_s} "
                f"| released/new {_value(x.get('releasedImUsd'))}/{_value(x.get('requiredImUsd'))} "
                f"| available after reserve {_value(x.get('availableAfterReserveUsd'))} "
                f"| IM before/peak/after {_triple(x, 'imBeforeUsd', 'peakImUsd', 'imAfterUsd')} "
                f"| coverage {_triple(x, 'coverageBefore', 'peakCoverage', 'coverageAfter')} "
                f"| spotFloor1.12 {_triple(x, 'spotFloorBeforeUsd', 'spotFloorPeakUsd', 'spotFloorAfterUsd')} "
                f"| MM before/peak/after {_triple(x, 'mmBeforeUsd', 'peakMmUsd', 'mmAfterUsd')} "
                f"| MMhealth {_triple(x, 'mmHealthBefore', 'peakMmHealth', 'mmHealthAfter')} "
                f"| {','.join(new['warnings'])}"
            )
    return lines


def _triple(x, *keys):
    return '/'.join(_value(x.get(k)) for k in keys)


def format_summary(data):
    """Bounded triage view. Full evidence stays in the report."""
    from collections import Counter
    ac = data['account']
    h = str(data['horizonDays'])
    limit = min(3, max(0, data['top']))
    mode = 'OFFLINE REPLAY' if data.get('offlineReplay') else 'LIVE'
    ranked = sorted((r for r in data['recommended'] if r['economics']['efficiencyRank']),
                    key=lambda r: r['economics']['efficiencyRank'])
    lines = [
        f"{mode} | {data['asOfTaipei']} | {h}d | ref ${data['notionalUsd']} | GAPS {len(data['gaps'])}",
        f"Risk {(ac.get('risk') or {}).get('status', 'UNKNOWN')} | available ${_value(ac.get('availableMargin'))} "
        f"| buffer ${_value(ac.get('bufferToWarn115Usd'))} | accountComparison={data['accountComparison']}",
        f"Recommended {len(data['recommended'])} | watch {len(data['watchOrRotate'])} "
        f"| avoid {len(data['avoidTraps'])} | efficiency ranked {len(ranked)}",
    ]
    for r in ranked[:limit]:
        e = r['economics']
        lines.append(f"#{e['efficiencyRank']} {_pair(r)} | net ${_value(e['periods'][h]['netUsd'])} "
                     f"| PB {_value(e['netPaybackDays'])}d | {','.join(r['warnings'])}")
    comparisons = [c for s in data['rotationSources'] for c in s['comparisons']]
    counts = Counter(c['category'] for c in comparisons)
    lines.append('Rotations (model only) ' + str(dict(counts)))
    targets = {r['id']: r for r in data['recommended']}
    qualified = [(s, c) for s in data['rotationSources'] for c in s['comparisons']
                 if c['category'] in ('IMPROVING', 'PASS')]
    qualified.sort(key=lambda item: (-dec(item[1]['periods'][h]['deltaVsRealizeUsd']),
                                     item[1]['category'] != 'IMPROVING'))
    for source, c in qualified[:limit]:
        period = c['periods'][h]
        repay = (c.get('debtRepay') or {}).get('repaidUsd')
        path = 'keep ' + c['retainedSide'] if c.get('retainedSide') else 'replace both'
        lines.append(f"{c['category']} {_pair(source)} => {_pair(targets[c['targetId']])} ({path}) "
                     f"| delta ${_value(period['deltaUsd'])} (vsRealize ${_value(period['deltaVsRealizeUsd'])}) "
                     f"| repay ${_value(repay)} | PB {_value(c['paybackDays'])}d")
    if data['gaps']:
        lines.append('GAPS (first 3) ' + ' / '.join(str(g)[:100] for g in data['gaps'][:3]))
    return '\n'.join(lines)
