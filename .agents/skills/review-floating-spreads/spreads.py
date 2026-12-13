#!/usr/bin/env python3
"""Read-only: the spread of every open two-leg pair — locked where Boros covers it,
floating (now / 24 h / 7 d / 30 d) where nothing does.

An economic pair is one perp short and one perp long. Ledger ownership and Boros coverage
are separate: `funding-two-leg` is intentionally floating, while `boros-hedge` and
unattributed quantities can be covered by a live Boros leg. The report has two sections:

  locked    a live Boros leg covers the fixed/residual book: its ENTRY rate, net of
            settlement fees, on notional. Each maturity is a separate tranche.
  floating  the funding-two-leg book and anything without cover: settled funding over the
            requested windows, plus the venues' current quotes.

Unattributed ownership is only a note; it is not missing hedge evidence or a claim prompt.

This file is the reader and the report: the terminal and venue IO, the assembly, the two
tables. The book logic lives in `pairbook.py`, the settled windows in `funding_windows.py`.

    python3 .agents/skills/review-floating-spreads/spreads.py
    python3 .agents/skills/review-floating-spreads/spreads.py --coin ETH --coin DOGE
    python3 .agents/skills/review-floating-spreads/spreads.py --address 0x… --hours 24,168 --json

Exit codes: 0 = every pair fully covered, 2 = at least one coverage gap, 1 = the pair book
could not be read. Gaps are printed, never filled with 0.
"""
import argparse
import json
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
CARRY = ROOT / '.agents/skills/review-two-leg-carry'
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(CARRY))

import pairbook  # noqa: E402
import funding_windows  # noqa: E402
from funding_sources import HOUR_MS, PROXY, Gap, api, current_apr, rates  # noqa: E402
import funding_venues  # noqa: E402

DEFAULT_HOURS = (24, 168, 720)
# Reading the spread page refetches nine venue feeds (a cold read took 28 s here), so the
# terminal timeout is generous: a short one turns a slow venue into a phantom gap.
TERMINAL_TIMEOUT = 120


def value(row, key):
    """One row's spread for one column: `locked` is the entry rate, `now` the live quote,
    everything else a settled window keyed by its hours."""
    if key == 'locked':
        return row['rate']
    return row['now'] if key == 'now' else row['windows'][key]


def weighted_average(rows, key):
    """Notional-weighted spread across the priced rows; unpriced rows drop out, they do
    not drag it toward zero."""
    priced = [(r['notional'], value(r, key)) for r in rows
              if r['notional'] and value(r, key) is not None]
    total = sum(n for n, _ in priced)
    return sum(n * v for n, v in priced) / total if total else None


def daily_usd(rows, key):
    """What the spread pays per day on today's notional — before fees and notional drift."""
    return sum(r['notional'] * value(r, key) / 100 / 365 for r in rows
               if r['notional'] and value(r, key) is not None)


def form(value, unit='%'):
    return 'n/a' if value is None else f'{value:+.2f}{unit}'


def window_label(hours):
    """The window as a human reads it: 24 h, 7 d, 30 d — never 168 h."""
    return f'{hours}h' if hours == 24 or hours % 24 else f'{hours // 24}d'


def current_notes(row, short, long_):
    if not row or 'DERIBIT' not in (short, long_):
        return []
    deribit = next((v for v in row['venues'] if v['venue'] == 'DERIBIT'), None)
    if deribit and deribit.get('apr') == 0:
        return ['DERIBIT 处于 ±0.025% 阻尼区，瞬时费率为 0（有效值，非数据缺失）；'
                'now 按 0 计算，已结算窗口不受影响']
    return []


def risk_root():
    """The wallet the server-side monitors run on. The Position page can track a DIFFERENT
    wallet (it lives in the browser), so a run against another one must pass --address."""
    try:
        return (json.loads((ROOT / 'data/risk-monitor/config.json').read_text()) or {}).get('root')
    except (OSError, ValueError):
        return None


def main():
    ap = argparse.ArgumentParser(description='Locked and floating spreads of every open two-leg pair.')
    ap.add_argument('--coin', action='append', metavar='BASE',
                    help='limit to these base coins (repeatable), e.g. --coin ETH --coin DOGE')
    ap.add_argument('--hours', default=','.join(str(h) for h in DEFAULT_HOURS),
                    help=f'comma-separated windows in hours (default {",".join(str(h) for h in DEFAULT_HOURS)})')
    ap.add_argument('--address', metavar='0x…',
                    help='Boros wallet to read coverage from (default: the risk monitor config root)')
    ap.add_argument('--json', action='store_true', help='print the structured result instead of the tables')
    args = ap.parse_args()
    try:
        hours = sorted({int(h) for h in args.hours.split(',') if h.strip()})
    except ValueError:
        ap.error('--hours takes comma-separated integers, e.g. 24,168,720')
    if not hours or min(hours) <= 0:
        ap.error('--hours needs at least one positive window')

    now = int(time.time() * 1000) // HOUR_MS * HOUR_MS
    gaps, warnings = [], []
    coins = {c.upper() for c in args.coin} if args.coin else None

    try:
        slices = api('/api/slices', timeout=TERMINAL_TIMEOUT)['slices']
    except (Gap, OSError, ValueError) as exc:
        print(f'error: cannot read the slice book: {exc}', file=sys.stderr)
        return 1
    pairs, booked, pair_gaps, pair_quotes = pairbook.sliced_pairs(slices)
    gaps += pair_gaps

    # Coverage also disambiguates residual venue pairs, so read it before pairing them.
    address = args.address or risk_root()
    boros = {}
    if not address:
        gaps.append('no wallet address (--address or data/risk-monitor/config.json): '
                    'Boros coverage unknown, every pair reads as floating')
    else:
        try:
            for asset in api(f'/api/asset-view/{address}', timeout=TERMINAL_TIMEOUT).get('assets') or []:
                boros[asset['base'].upper()] = asset.get('borosOpen') or []
        except (Gap, OSError, ValueError) as exc:
            gaps.append(f'asset-view unreadable for {address} ({exc}): every pair reads as floating')

    live, unit = {}, {}
    try:
        for p in api('/api/positions', timeout=TERMINAL_TIMEOUT)['positions']:
            qty = float(p['positionQty'])
            if abs(qty) <= pairbook.EPS:
                continue
            live[p['symbol']] = qty
            unit[p['symbol']] = float(p['positionValue']) / abs(qty)
        extra, extra_gaps, extra_quotes = pairbook.unbooked_pairs(live, booked, boros, now // 1000)
        for key, qty in extra.items():
            pairs.setdefault(key, pairbook.empty_ownership())['unattributed'] += qty
        for key, venues in extra_quotes.items():
            leg_quotes = pair_quotes.setdefault(key, {})
            for venue, qs in venues.items():
                leg_quotes.setdefault(venue, set()).update(qs)
        gaps += extra_gaps
    except (Gap, OSError, ValueError) as exc:
        gaps.append(f'live positions unreadable ({exc}): sizes are the slices\' own, not the venue\'s')

    # Which contract each leg of each pair is quoted in decides its funding
    # series: the quotes live per pair (pair_quotes), because two pairs may
    # share one venue in different quotes — a global (coin, venue) set would
    # brand both UNKNOWN. `unit` (contract -> one unit's price) supplies the
    # pair's own contract price by reconstructing its contract id.

    page, page_ok = {}, True
    try:
        for row in api('/api/funding-spreads', timeout=TERMINAL_TIMEOUT)['rows']:
            page.setdefault(row['underlying'], row)
    except (Gap, OSError, ValueError) as exc:
        page_ok = False
        gaps.append(f'spread page unreadable ({exc}): "now" is blank, the settled windows still stand')

    http = funding_venues.Http(proxy=PROXY)

    def cached(cache, key, load):
        # One read per key for the whole run; a Gap is cached too, so a broken
        # source is named once per leg instead of being re-asked per pair.
        if key not in cache:
            try:
                cache[key] = load()
            except Gap as exc:
                cache[key] = exc
        return cache[key]

    series, currents = {}, {}

    def history(venue, base, quote):
        # Settled windows must price the contract we actually hold: a Binance
        # USDC leg measures BTCUSDC settlements, not the USDT contract the
        # venue mapping defaults to. `quote` is in the cache key for the same
        # reason — two held quotes on one leg of one pair are two different
        # series, but another pair's quote at the same venue is not this leg's.
        return cached(series, (venue, base, quote),
                      lambda: rates(http, venue, base,
                                    now - max(hours) * HOUR_MS, now, quote=quote))

    def current_leg(venue, base, quote):
        # The held contract's own current rate for a leg the page prices in
        # another quote (or not at all).
        return cached(currents, (venue, base, quote),
                      lambda: current_apr(http, venue, base, quote))

    locked, floating = [], []
    for key, ownership in sorted(pairs.items()):
        base, short, long_ = key
        if coins and base not in coins:
            continue
        qty = sum(ownership.values())
        note = pairbook.ownership_note(key, ownership)
        if note:
            warnings.append(note)
        def contract_price(venue):
            for quote in sorted(pair_quotes.get(key, {}).get(venue, ())):
                got_unit = unit.get(f'{venue}_FUTURE_{base}_{quote}')
                if got_unit is not None:
                    return got_unit
            return None

        price = contract_price(short)
        if price is None:
            price = contract_price(long_)
        if price is None:
            gaps.append(f'{base} {short}/{long_}: no usable position price; notional is unknown')
        covers, rest = pairbook.split_coverage(ownership, boros.get(base, []), short, long_, now // 1000)
        for cover in covers:
            locked.append({'base': base, 'short': short, 'long': long_, 'qty': cover['qty'],
                           'notional': cover['qty'] * price if price else None,
                           'rate': cover['rate'] * 100, 'maturity': cover['maturity'],
                           'markets': cover['markets'], 'kind': cover['kind'], 'pairQty': qty,
                           'pairOwnership': ownership})
        if rest <= pairbook.EPS * max(1.0, qty):
            continue
        row = page.get(base)
        accepted = {venue: pair_quotes.get(key, {}).get(venue, set()) for venue in (short, long_)}
        legs, current = {}, None
        if page_ok:
            # Page first; a leg the page prices in another quote (or not at all)
            # is read direct on the held contract — never by borrowing that
            # quote. Several held quotes stay ambiguous, exactly like the
            # settled windows below.
            whys = []
            for venue in (short, long_):
                apr, why = pairbook.page_leg(row, venue, accepted[venue])
                if apr is not None:
                    legs[venue] = apr
                elif len(accepted[venue]) == 1:
                    got = current_leg(venue, base, next(iter(accepted[venue])))
                    if isinstance(got, Gap):
                        whys.append(f'{why}; direct read failed: {got}')
                    else:
                        legs[venue] = got
                else:
                    whys.append(why)
            if len(legs) == 2:
                current = (legs[short] - legs[long_]) * 100
            gaps += [f'{base} {short}/{long_}: {w}' for w in dict.fromkeys(whys)]
        notes = current_notes(row, short, long_) if current is not None else []
        row_out = {'base': base, 'short': short, 'long': long_, 'qty': rest, 'price': price,
                   'notional': rest * price if price else None, 'now': current,
                   'windows': {}, 'gaps': [], 'notes': notes, 'pairOwnership': ownership}
        rows = {}
        for venue in (short, long_):
            held = accepted[venue]
            if len(held) > 1:
                # Both quotes held at one venue: the pair aggregates them by
                # venue, but their settled series differ — never guess one.
                row_out['gaps'].append(
                    f'{venue} history: multiple held quotes {" or ".join(sorted(held))} for {base}; '
                    'settled series is ambiguous')
                continue
            got = history(venue, base, next(iter(held), None))
            if isinstance(got, Gap):
                row_out['gaps'].append(f'{venue} history: {got}')
            else:
                rows[venue] = got
                age = funding_windows.staleness(got, now)
                if age is not None:
                    row_out['gaps'].append(f'{venue} history is stale (newest settlement {age:.1f} h old)')
        for h in hours:
            if len(rows) == 2:
                row_out['windows'][str(h)] = funding_windows.window_apr(rows[short], rows[long_], h, now)
                if row_out['windows'][str(h)] is None:
                    row_out['gaps'].append(f'{h}h: no settlement on one leg inside the window')
                else:
                    row_out['windows'][f'{h}h_coverage'] = {
                        'short': funding_windows.coverage(rows[short], h, now),
                        'long': funding_windows.coverage(rows[long_], h, now)}
            else:
                row_out['windows'][str(h)] = None
        gaps += [f'{base} {short}/{long_}: {g}' for g in row_out['gaps']]
        floating.append(row_out)

    if not locked and not floating and not gaps:
        print('error: no open two-leg pair in the book', file=sys.stderr)
        return 1

    if address:
        # Only the coins this run read: a --coin filter must not turn another coin's
        # matched Boros legs into a phantom "no perp" warning.
        warnings += pairbook.unmatched_boros(
            {b: legs for b, legs in boros.items() if not coins or b in coins}, locked, now // 1000)

    keys = ('now',) + tuple(str(h) for h in hours)
    all_rows = {'locked': locked, 'floating': floating}
    priced = {name: [r for r in rows if r['notional']] for name, rows in all_rows.items()}
    totals = {}
    for name, rows in all_rows.items():
        columns = ('locked',) if name == 'locked' else keys
        totals[name] = {'notional': sum(r['notional'] for r in priced[name]),
                        **{k: weighted_average(rows, k) for k in columns}, 'coverage': {}}
        for k in columns:
            covered = [r for r in rows if r['notional'] and value(r, k) is not None]
            totals[name]['coverage'][k] = {
                'pricedRows': len(covered), 'rows': len(rows),
                'pricedNotional': sum(r['notional'] for r in covered),
                'totalNotional': sum(r['notional'] for r in rows if r['notional']),
            }

    if args.json:
        print(json.dumps({'asOf': now, 'address': address, 'hours': hours, 'locked': locked,
                          'floating': floating, 'totals': totals, 'gaps': gaps, 'warnings': warnings},
                         indent=1, ensure_ascii=False))
    else:
        tpe = timezone(timedelta(hours=8))
        stamp = datetime.fromtimestamp(now / 1000, tz=timezone.utc)
        print(f'as-of {stamp:%Y-%m-%d %H:%M} UTC / {stamp.astimezone(tpe):%H:%M} 台北'
              + (f'   boros wallet {address}' if address else ''))
        if locked:
            print('\n锁定（有 Boros 覆盖）：按入场锁定的利差算；永续那条腿的浮动资金费是这个锁的代价，不当收益')
            print(f'{"pair (空/多)":34s} {"名义 USDT":>10s} {"锁定量":>11s} {"锁定利差":>9s} '
                  f'{"到期 UTC":>10s} {"剩余":>5s}  市场')
            for r in locked:
                name = f'{r["base"]} {r["short"]}/{r["long"]}'
                money = f'{r["notional"]:,.0f}' if r['notional'] else 'n/a'
                mat = datetime.fromtimestamp(r['maturity'], tz=timezone.utc)
                days = (r['maturity'] - now / 1000) / 86400
                part = '' if abs(r['qty'] - r['pairQty']) <= pairbook.EPS * max(1.0, r['pairQty']) \
                    else f'  只覆盖 {r["qty"]:g}/{r["pairQty"]:g}'
                print(f'{name:34s} {money:>10s} {r["qty"]:>11.6g} {form(r["rate"]):>9s} '
                      f'{mat:%Y-%m-%d} {days:>4.0f}d  {r["kind"]} {"+".join(str(m) for m in r["markets"])}{part}')
            print(f'{"合计 / 名义加权":34s} {totals["locked"]["notional"]:>10,.0f} {"":>11s} '
                  f'{form(totals["locked"]["locked"]):>9s}')
        if floating:
            print('\n浮动（无 Boros 覆盖）：已结算资金费年化')
            print(f'{"pair (空/多)":34s} {"名义 USDT":>10s} {"now":>9s}'
                  + ''.join(f'{window_label(h):>9s}' for h in hours))
            for r in floating:
                name = f'{r["base"]} {r["short"]}/{r["long"]}'
                money = f'{r["notional"]:,.0f}' if r['notional'] else 'n/a'
                current = form(r['now']) + ('*' if r['notes'] else '')
                print(f'{name:34s} {money:>10s} {current:>9s}'
                      + ''.join(f'{form(r["windows"][str(h)]):>9s}' for h in hours))
            for r in floating:
                name = f'{r["base"]} {r["short"]}/{r["long"]}'
                for note in r['notes']:
                    print(f'* {name}: {note}')
            print(f'{"合计 / 名义加权":34s} {totals["floating"]["notional"]:>10,.0f} '
                  f'{form(totals["floating"]["now"]):>9s}'
                  + ''.join(f'{form(totals["floating"][str(h)]):>9s}' for h in hours))
            names = {'now': 'now'} | {k: window_label(int(k)) for k in keys if k != 'now'}
            print('≈ USD/天  ' + '  '.join(f'{names[k]} {daily_usd(priced["floating"], k):.2f}' for k in keys))
        for name, columns in (('locked', ('locked',)), ('floating', keys)):
            for k in columns:
                c = totals[name]['coverage'][k]
                if c['pricedRows'] != c['rows']:
                    label = k if k in ('now', 'locked') else window_label(int(k))
                    print(f'! 合计覆盖: {name} {label} 仅 {c["pricedRows"]}/{c["rows"]} 行、'
                          f'{c["pricedNotional"]:,.0f}/{c["totalNotional"]:,.0f} USDT；'
                          '加权利差与 USD/天只含已定价行')
        for w in warnings:
            print(f'! {w}')
        for g in gaps:
            print(f'! gap: {g}')

    return 2 if gaps else 0


if __name__ == '__main__':
    sys.exit(main())
