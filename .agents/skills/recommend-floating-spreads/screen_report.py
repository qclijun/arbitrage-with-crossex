"""Text rendering for read-only spread reports."""

from screen_economics import HORIZONS


def _fmt_pct(v, w=6):
    return f'{v:+{w}.2f}%' if v is not None else f"{'N/A':>{w + 1}}"


def _fmt_bp(v, w=5):
    return f'{v:+{w}.1f}' if v is not None else f"{'N/A':>{w}}"


def _fmt_row_table(rows, limit, include_disq=False):
    lines = []
    hdr = (
        f"{'PAIR':32} | {'rk30/7':>6} | {'90d':>7} {'30d':>7} {'7d':>7} {'24h':>7} {'now':>7} "
        f"| {'+d/30':>5} {'minD':>6} | {'MKR(ms)':>10} {'RTmk/tt':>10} | {'Lv/24h(bp)':>11} {'Dep5($)':>7} "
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
        mk_s = f"{c['effectiveMakerExitBp']:.1f}" if c.get('effectiveMakerExitBp') is not None else 'N/A'
        tt_s = f"{c['effectiveBothTakerBp']:.1f}" if c.get('effectiveBothTakerBp') is not None else 'N/A'
        rt_s = f'{mk_s}/{tt_s}'
        sp_s = f"{_fmt_bp(bk.get('liveEntrySpreadBp'))}/{_fmt_bp(bk.get('entrySpread24hMedBp'))}"
        dep = f"{bk['minTop5DepthUsd24h']/1000:5.1f}k" if bk.get('minTop5DepthUsd24h') is not None else '   N/A'
        pb = f"{c['paybackMakerExit30d'] or '-'}/{c['paybackMakerExit7d'] or '-'}"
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
        f"as-of {data['asOfTaipei']} ({data['asOfUtc']}) | ref=${data['notionalUsd']:.0f} | "
        f"evaluated={bm['evaluatedCount']}/{bm['ranked30d']} | admission={'OPEN' if bm['admissionOpen'] else 'OFF'}",
    ]
    rk = ac.get('risk') or {}
    rk_s = f"risk={rk['status']}({rk.get('counts')})" if rk else 'risk=SKIPPED'
    lines.append(
        f"Account: eq=${ac['marginBalance']} im=${ac['initialMargin']} avail=${ac['availableMargin']} "
        f"IMcov={ac['imCoverage']}x (buf1.15=${ac['bufferToWarn115Usd']}) MM={ac['mmHealthRatio']}x | {rk_s}"
    )
    if ac.get('interestRatesAvailable') is False:
        lines.append(f"Borrow: UNKNOWN ({ac.get('interestRatesError')})")
    elif (ac.get('usdtLiabilityUsd') or 0.0) > 0 or ac['highBorrowThinBuckets']:
        hb = ', '.join(f"{b['venue']}/{b['coin']} eq=${b['equity']}@{b['rateAprPct']}%" for b in ac['highBorrowThinBuckets'])
        lines.append(
            f"Borrow: USDT liab=${ac['usdtLiabilityUsd']}@{ac['usdtBorrowAprPct']}% (${ac['usdtDailyInterestUsd']}/d)"
            + (f" | HighBorrowThin: {hb}" if hb else '')
        )
    conc = ac['concentration']
    c_top = ', '.join(f"{c['coin']}:{c['notionalPct']:.0f}%(IM{c['imPct']:.0f}%)" for c in conc['byCoin'][:4])
    v_top = ', '.join(f"{v['venue']}:S{v['shortPct']:.0f}%/IM{v['imPct']:.0f}%" for v in conc['byVenue'][:4])
    lines.append(f"Concentration (1-side=${conc['totalSingleSideNotional']:.0f}): coins=[{c_top}] | venues=[{v_top}]")

    if data['executionTimes']:
        lat = ', '.join(f"{ex}:{d['medianMs']:.0f}ms(n={d['samples']})" for ex, d in data['executionTimes'].items())
        lines.append(f"TakerLatency(IOC): {lat}")

    stress = data.get('venueStress')
    if stress and stress['total']:
        vals = ', '.join(f'{v}={delta:+.3f}' for v, delta in stress['dailyDeltaUsd'].items())
        lines.append(f"Venue funding zero (7d gross $/day change, covered {stress['covered']}/{stress['total']}): "
                     f"{vals or 'UNKNOWN'}")

    if data['rotationSources']:
        rot = '; '.join(
            f"{r['coin']} {r['shortVenue']}/{r['longVenue']}(${r['notionalUsd']:.0f}: now={r['aprNow']}%, 30d={r['apr30d']}%)"
            for r in data['rotationSources']
        )
        lines.append(f"RotationSources (review): {rot}")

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
    return 'UNKNOWN' if v is None else f'{v:.3f}'


def _economics(data):
    h = str(data['horizonDays'])
    targets = {r['id']: r for r in data['recommended']}
    lines = [
        f"\n--- {h}d efficiency scenario | flat prices, fees funded by bucket, max leverage IM ---",
        "Rank | short -> long | max lev S/L | min IM / buffer $ | net $ 7/14/30d | IM return % | "
        "debt change $ flat/-10%/+10% | net PB days | half carry / worse exit 5bp $",
    ]
    ordered = sorted(targets.values(), key=lambda x: x['economics']['efficiencyRank'] or float('inf'))
    if not data['accountComparison']:
        lines.append('Account ranking UNKNOWN (risk or data gaps). Conditional estimates only.')
    for r in ordered[:data['top']]:
        e = r['economics']
        net = '/'.join(_value(e['periods'].get(str(k), {}).get('netUsd')) for k in HORIZONS)
        debt = '/'.join(_value((v or {}).get('debtDeltaUsd')) for v in e['borrow'].values())
        roi = _value(e['periods'].get(h, {}).get('returnOnImPct'))
        stress = e['stressNetUsd']
        before = _value(e['beforeInterestUsd'].get(h))
        lines.append(
            f"{e['efficiencyRank'] or '-'} | {_pair(r)} | {r['shortMaxLeverage'] or '?'}/{r['longMaxLeverage'] or '?'} "
            f"| {_value(e['minimumImUsd'])}/{_value(e['bufferAfterEntryUsd'])} | {net} | {roi} | {debt} "
            f"| {_value(e['netPaybackDays'])} | {_value(stress.get('halfCarry'))}/{_value(stress.get('exitWorse5bp'))} "
            f"| pre-interest ${before} | {','.join(e['missing'] + r['warnings'])}"
        )
    if data['rotationSources'] and targets:
        lines.append(f'--- {h}d switch vs hold, best modeled delta per source (independent, full replacement) ---')
    for old in data['rotationSources']:
        if not old['comparisons']:
            continue
        best = old['comparisons'][0]
        if not best['periods'] or not data['accountComparison']:
            lines.append(f"{_pair(old)} | UNKNOWN ({best.get('missing', 'account')})")
            continue
        p = best['periods'][h]
        new = targets[best['targetId']]
        lines.append(
            f"{_pair(old)} => {_pair(new)} | ${best['notionalUsd']} | hold ${p['holdUsd']} "
            f"switch ${p['switchUsd']} delta ${p['deltaUsd']} | min IM delta ${_value(best['minimumImDeltaUsd'])} "
            f"| {','.join(new['warnings'])}"
        )
    return lines
