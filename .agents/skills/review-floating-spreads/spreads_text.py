"""Text tables for spreads.py: the locked and floating sections, totals and gap lines.

Kept apart from spreads.py so the reader stays one-pass readable; this module
only formats a payload spreads.py already assembled.
"""
from datetime import datetime, timedelta, timezone

import pairbook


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

def print_tables(payload, hours):
    now, address = payload['asOf'], payload['address']
    locked, floating, totals = payload['locked'], payload['floating'], payload['totals']
    gaps, warnings = payload['gaps'], payload['warnings']
    keys = ('now',) + tuple(str(h) for h in hours)
    priced_floating = [r for r in floating if r['notional']]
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
        print('≈ USD/天  ' + '  '.join(f'{names[k]} {daily_usd(priced_floating, k):.2f}' for k in keys))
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

