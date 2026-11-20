#!/usr/bin/env python3
"""Read-only carry review of funding-two-leg positions, per base coin.

Reconstructs what a two-leg floating-spread position actually earned: entry
fees and entry spread from the terminal's own deal record, realized funding on
both legs from public settled-funding history, borrow interest from the local
ledger, and what is left after exit costs. It prints facts and its own coverage
gaps; it does not decide for the user.

    python3 collect.py --coin ETH
    python3 collect.py --deal fi-70510414-c754-4da9-88ab-fb71c03832de
    python3 collect.py --coin ETH --json

Why reconstruction instead of the account book: the CrossEx account book is the
better source, but it needs Gate API auth, which fails whenever the proxy egress
IP is not whitelisted. Public settled funding is always readable; compare the
result against the last account-book review before trusting it (see SKILL.md).

Venue quirks that are easy to get wrong, all handled here:
  * HYPERLIQUID / LIGHTER / DERIBIT settle hourly; BINANCE / BYBIT / OKX /
    GATE / ASTER settle every 8 h, KRAKEN every 1 h.
  * LIGHTER's `rate` is an unsigned percent per hour and `direction: short`
    means shorts pay; DERIBIT's additive series is `interest_1h`.
  * A short leg receives a positive rate, a long leg pays it.
  * Funding is charged on each venue's own notional, so a 29% price drop shrinks
    U-denominated funding even when the spread holds.

Timestamps printed here are UTC. Exit codes: 0 = every leg covered, 2 = at least
one leg/source is a coverage gap (those numbers are missing, never zero),
1 = could not read a deal record at all.
"""
import argparse
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'scripts'))

import funding_venues  # noqa: E402  public settled funding for 7 venues

HOUR_MS = 3_600_000
DAY_MS = 86_400_000


class Gap(Exception):
    """A leg or source that cannot be measured; reported, never filled with 0."""


def read_env_proxy():
    env = ROOT / '.env'
    if not env.exists():
        return None
    for line in env.read_text().splitlines():
        name, _, value = line.partition('=')
        if name.strip() == 'GATE_PROXY' and value.strip():
            return value.strip()
    return None


PROXY = read_env_proxy()
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({'https': PROXY} if PROXY else {}))


def get_json(url, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data,
                                 headers={'Accept': 'application/json', 'Content-Type': 'application/json'})
    with OPENER.open(req, timeout=25) as reply:
        return json.loads(reply.read())


def api(path):
    """Terminal read-only endpoint on 127.0.0.1, never through the proxy."""
    port = os.environ.get('PORT') or '6688'
    token = (ROOT / 'api-token').read_text().strip()
    req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', headers={'x-arb-token': token})
    with urllib.request.urlopen(req, timeout=20) as reply:
        body = json.loads(reply.read())
    if not body.get('ok'):
        raise Gap(f'GET {path}: {(body.get("error") or {}).get("message")}')
    return body['data']


def utc(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime('%Y-%m-%d %H:%M')


def base_coin(contract):
    return contract.split('_')[2] if contract.count('_') >= 3 else None


def leg_venue(contract):
    return contract.split('_')[0]


def pick(coin, deal_id):
    deals = [d for d in api('/api/deals') if d['pair'].get('purpose') == 'funding-two-leg']
    if deal_id:
        wanted = deal_id if deal_id.startswith('fi-') else f'fi-{deal_id}'
        chosen = [d for d in deals if d['pair']['id'] == wanted]
    else:
        chosen = [d for d in deals if base_coin(d['pair']['a']['contract']) == coin.upper()]
    if not chosen:
        raise Gap(f'no funding-two-leg deal for {deal_id or coin}')
    # A deal whose maker leg never filled opened no position; keep only real ones.
    filled = []
    for d in chosen:
        report = json.loads(d['pair'].get('reportJson') or '{}')
        if float(report.get('aFilled') or 0) or float(report.get('bFilled') or 0):
            filled.append(d)
    if not filled:
        raise Gap(f'no filled funding-two-leg deal for {deal_id or coin}')
    return filled


def expectation(deal):
    """Intent preview: the numbers the user was shown at open."""
    ctx = deal['pair'].get('purposeContext') or {}
    if isinstance(ctx, str):
        try:
            ctx = json.loads(ctx)
        except ValueError:
            ctx = {}
    if not ctx.get('intentId') or not ctx.get('candidateId'):
        return {}
    query = urllib.parse.quote(ctx['candidateId'], safe='')
    try:
        return api(f"/api/funding/intents/{ctx['intentId']}?candidateId={query}")['content']
    except Gap:
        return {}


def price_series(coin, since_ms, now_ms):
    """Hourly close of Binance's <coin>USDT perp, one series for both legs:
    cross-venue basis is a few bp and cannot move a funding total by a percent."""
    out, start = {}, since_ms - 4 * HOUR_MS
    while start < now_ms:
        rows = get_json(f'https://fapi.binance.com/fapi/v1/klines?symbol={coin}USDT'
                        f'&interval=1h&startTime={start}&limit=1000')
        if not rows:
            break
        for row in rows:
            out[int(row[0])] = float(row[4])
        start = int(rows[-1][0]) + HOUR_MS
        if len(rows) < 1000:
            break
    if not out:
        raise Gap(f'no price series for {coin}USDT')
    return out


def hour_floor(ts):
    return ts - (ts % HOUR_MS)


def price_at(series, ts):
    key = hour_floor(ts)
    for _ in range(4):
        if key in series:
            return series[key]
        key -= HOUR_MS
    raise Gap(f'no price within 4h of {utc(ts)}')


def rates_public(http, venue, coin, since, now):
    try:
        rows = funding_venues.history(http, venue, coin, since, now)
    except Exception as exc:  # noqa: BLE001 - any venue breakage is a coverage gap
        raise Gap(f'{venue} history: {exc}') from exc
    if not rows:
        raise Gap(f'{venue} history: empty for {coin}')
    return [(int(t), float(r), None) for t, r in rows]


_LIGHTER = {}


def lighter_rate(raw, direction):
    """Lighter writes an unsigned percent per hour; `direction: short` means
    shorts pay, so the signed hourly fraction is negative."""
    value = float(raw or 0) / 100
    return -value if direction == 'short' else value


def lighter_page(since_ms, end_ms):
    """Whole-hour (start, end) in milliseconds. Lighter refuses a range that is
    not on hour boundaries, and caps a page at 30 days."""
    end = hour_floor(end_ms)
    return max(hour_floor(since_ms), end - 30 * DAY_MS), end


def funding_cash(side, qty, price, rate):
    """A short leg receives a positive rate; a long leg pays it."""
    return (1 if side == 'sell' else -1) * qty * price * rate


def entry_spread(fills, sides, qty):
    """Positive when the short leg sold above the long leg bought. Leg A may be
    either side, so the roles are read from the pair, never assumed."""
    if fills.get('A') is None or fills.get('B') is None:
        return None
    short, long = ((fills['A'], fills['B']) if sides['A']['side'] == 'SELL'
                   else (fills['B'], fills['A']))
    return (short - long) * qty


def is_pending(since, now):
    """True while the position is younger than the shortest settlement interval
    any venue uses, so nothing can have settled yet and an empty read is not a
    gap. Past one hour an empty read is a gap even for an 8 h venue: a false gap
    costs one extra look, while a false pending hides a dead source."""
    return since > now - HOUR_MS


def rates_lighter(coin, since, now):
    if 'books' not in _LIGHTER:  # one market list per process
        _LIGHTER['books'] = get_json('https://mainnet.zklighter.elliot.ai/api/v1/orderBooks')
    market = next((b for b in _LIGHTER['books'].get('order_books') or []
                   if b.get('symbol') == coin and b.get('market_type') == 'perp'), None)
    if market is None:
        raise Gap(f'LIGHTER: no perp market for {coin}')
    rows, end = {}, hour_floor(now)
    while end > since:
        start, end = lighter_page(since, end)
        query = urllib.parse.urlencode({'market_id': market['market_id'], 'resolution': '1h',
                                        'start_timestamp': start // 1000,
                                        'end_timestamp': end // 1000, 'count_back': 0})
        data = get_json(f'https://mainnet.zklighter.elliot.ai/api/v1/fundings?{query}')
        if data.get('code') != 200 or data.get('resolution') != '1h':
            raise Gap(f'LIGHTER fundings: {data.get("message")}')
        batch = data.get('fundings') or []
        for row in batch:
            rows[int(row['timestamp']) * 1000] = lighter_rate(row.get('rate'), row.get('direction'))
        if not batch:
            break
        end = min(int(r['timestamp']) for r in batch) * 1000
    if not rows:
        raise Gap('LIGHTER: no funding rows')
    return [(t, r, None) for t, r in sorted(rows.items()) if t >= since]


def rates_deribit(coin, since, now):
    rows, end = {}, now
    while end > since:
        start = max(since, end - 30 * DAY_MS)
        url = ('https://www.deribit.com/api/v2/public/get_funding_rate_history'
               f'?instrument_name={coin}_USDC-PERPETUAL&start_timestamp={start}&end_timestamp={end}')
        data = get_json(url)
        if data.get('error'):
            raise Gap(f'DERIBIT: {data["error"].get("message")}')
        batch = data.get('result') or []
        for row in batch:
            rows[int(row['timestamp'])] = (float(row['interest_1h']), float(row.get('index_price') or 0))
        if not batch:
            break
        end = min(int(r['timestamp']) for r in batch) - HOUR_MS
    if not rows:
        raise Gap('DERIBIT: no funding rows')
    return [(t, r, p or None) for t, (r, p) in sorted(rows.items()) if t >= since]


def rates(http, venue, coin, since, now):
    """[(ms, rate, own price or None)]. Any transport/format failure is a Gap."""
    try:
        if venue == 'LIGHTER':
            return rates_lighter(coin, since, now)
        if venue == 'DERIBIT':
            return rates_deribit(coin, since, now)
        return rates_public(http, venue, coin, since, now)
    except Gap:
        raise
    except Exception as exc:  # noqa: BLE001 - 503, maintenance, schema drift
        raise Gap(f'{venue}: {exc}') from exc


def cadence_gap(rows):
    """Largest gap between settlements as a multiple of the series' own cadence."""
    times = [t for t, _, _ in rows]
    if len(times) < 2:
        return None
    diffs = [b - a for a, b in zip(times, times[1:])]
    step = sorted(diffs)[len(diffs) // 2]
    return max(diffs) / step if step else None


def interest_paid():
    path = ROOT / 'data/interest.json'
    if not path.exists():
        return None
    ledger = json.loads(path.read_text())
    return {'through': ledger.get('through'), 'paid': ledger.get('paid') or {}}


def spread_apr(short_rows, long_rows, hours, now):
    """Annualised short-minus-long settled rate over the last `hours`."""
    cut = now - hours * HOUR_MS
    short = sum(r for t, r, _ in short_rows if t > cut)
    long = sum(r for t, r, _ in long_rows if t > cut)
    return (short - long) * 365 / (hours / 24) * 100


def review(deal, http, series, now):
    pair = deal['pair']
    report = json.loads(pair.get('reportJson') or '{}')
    coin = base_coin(pair['a']['contract'])
    since = int(pair['createdAt'])
    days = (now - since) / DAY_MS
    spec = expectation(deal)
    sides = {'A': pair['a'], 'B': pair['b']}
    fills = {'A': float(report['aAvgFill']) if report.get('aAvgFill') else None,
             'B': float(report['bAvgFill']) if report.get('bAvgFill') else None}
    qty = float(pair['targetQty'])
    kinds = {o['leg']: o['kind'] for o in deal.get('orders') or []}

    legs, gaps = [], []
    for leg, meta in sides.items():
        venue, side, entry = leg_venue(meta['contract']), meta['side'].lower(), fills[leg]
        fee_rate = ((spec.get('fees') or {}).get('short' if side == 'sell' else 'long') or {}).get(
            kinds.get(leg, 'taker'))
        out = {'leg': leg, 'venue': venue, 'side': side, 'contract': meta['contract'], 'qty': qty,
               'entry': entry, 'kind': kinds.get(leg),
               'entry_fee': qty * entry * float(fee_rate) if entry and fee_rate else None}
        try:
            rows = rates(http, venue, coin, since, now)
            flows = [(ts, funding_cash(side, qty, own or price_at(series, ts), rate)) for ts, rate, own in rows]
            out.update({'settlements': len(rows), 'first': utc(rows[0][0]), 'last': utc(rows[-1][0]),
                        'max_gap_steps': cadence_gap(rows), 'funding': sum(f for _, f in flows),
                        'rows': rows, 'cashflows': flows})
        except Gap as exc:
            if is_pending(since, now):
                out.update({'settlements': 0, 'funding': 0.0, 'cashflows': [],
                            'pending': f'{venue}: no settlement yet ({exc})'})
            else:
                gaps.append(f'{leg}/{venue}: {exc}')
                out['gap'] = str(exc)
        legs.append(out)

    mark = price_at(series, now)
    price_pnl = sum((l['entry'] - mark) * qty if l['side'] == 'sell' else (mark - l['entry']) * qty
                    for l in legs if l.get('entry') is not None)
    entry_fee = sum(l['entry_fee'] or 0 for l in legs)
    exit_fee = sum(qty * mark * float(((spec.get('fees') or {}).get('short' if l['side'] == 'sell' else 'long')
                                      or {}).get('taker') or 0) for l in legs)
    funding = sum(l.get('funding') or 0 for l in legs)
    expected_daily = None
    try:
        expected_daily = float(spec['amounts']['daily'])
    except (KeyError, TypeError, ValueError):
        gaps.append('intent preview: no amounts.daily')

    short_rows = next((l['rows'] for l in legs if l['side'] == 'sell' and l.get('rows')), None)
    long_rows = next((l['rows'] for l in legs if l['side'] == 'buy' and l.get('rows')), None)
    windows = {f'{h}h': spread_apr(short_rows, long_rows, h, now)
               for h in (24, 72, 168)} if short_rows and long_rows else {}

    daily = {}
    for leg in legs:
        for ts, amount in leg.get('cashflows') or []:
            key = utc(ts)[:10]
            daily[key] = daily.get(key, 0.0) + amount

    spread = entry_spread(fills, sides, qty)

    return {
        'deal': pair['id'], 'coin': coin, 'opened': utc(since), 'days': days,
        'entry_spread': spread, 'mark': mark, 'price_pnl': price_pnl, 'funding': funding,
        'expected_daily': expected_daily,
        'funding_per_day': funding / days if days else None,
        'entry_fee': entry_fee, 'exit_fee': exit_fee,
        'net_now': funding + price_pnl - entry_fee - exit_fee,
        'notional_now': qty * mark,
        'hold_days': spec.get('holdDays'), 'payback': spec.get('payback'),
        'amounts': spec.get('amounts'), 'legs': legs, 'daily': daily,
        'spread_apr': windows, 'gaps': gaps,
    }


def print_human(results, interest):
    for r in results:
        print(f"\n=== {r['deal']}  {r['coin']}  opened {r['opened']} UTC  ({max(r['days'], 0):.1f} d)")
        for leg in r['legs']:
            if 'gap' in leg:
                print(f"  ! leg {leg['leg']} {leg['venue']:12s} {leg['side']:5s} {leg['qty']} @ {leg['entry']}: {leg['gap']}")
                continue
            if 'pending' in leg:
                print(f"  leg {leg['leg']} {leg['venue']:12s} {leg['side']:5s} {leg['qty']} @ {leg['entry']}: "
                      f"{leg['pending']}")
                continue
            flag = f"  MAX GAP {leg['max_gap_steps']:.1f}x cadence" if (leg['max_gap_steps'] or 0) > 1.5 else ''
            print(f"  leg {leg['leg']} {leg['venue']:12s} {leg['side']:5s} {leg['qty']} @ {leg['entry']} "
                  f"funding {leg['funding']:+.3f} over {leg['settlements']} settlements"
                  f" ({leg['first']} -> {leg['last']}){flag}")
        if r.get('mark') is None:
            for g in r['gaps']:
                print(f'  coverage gap: {g}')
            continue
        spread = f"{r['entry_spread']:+.3f}" if r.get('entry_spread') is not None else 'n/a (part-filled)'
        print(f"  entry spread {spread} | mark {r['mark']:.2f} | price pnl {r['price_pnl']:+.3f}")
        share = (f" -> {r['funding_per_day'] / r['expected_daily'] * 100:.0f}%" if r['expected_daily'] else '')
        print(f"  funding {r['funding']:+.3f} ({r['funding_per_day']:+.3f}/d) vs preview "
              f"{r['expected_daily'] if r['expected_daily'] is not None else '?'}/d{share}")
        print(f"  fees {r['entry_fee']:.3f} in + {r['exit_fee']:.3f} out | notional now {r['notional_now']:.0f}")
        print(f"  NET if closed now {r['net_now']:+.3f}"
              + ("  (PARTIAL: a leg is missing, see the gaps below)" if any('gap' in l for l in r['legs']) else ''))
        if r['spread_apr']:
            print('  spread APR now: ' + '  '.join(f'{k} {v:+.2f}%' for k, v in r['spread_apr'].items()))
        if r['daily']:
            print('  net funding per day: ' + '  '.join(f'{k[5:]} {v:+.2f}' for k, v in sorted(r['daily'].items())))
        for g in r['gaps']:
            print(f'  coverage gap: {g}')
    if interest:
        print('\naccount interest paid (all time, NOT attributable to one position): '
              + ', '.join(f'{k} {v:.2f}' for k, v in interest['paid'].items())
              + f"  through {utc(interest['through'])}")


def main():
    ap = argparse.ArgumentParser(description='Read-only carry review of funding-two-leg positions.')
    ap.add_argument('--coin', help='base coin, e.g. ETH')
    ap.add_argument('--deal', help='deal id (fi-… or bare uuid)')
    ap.add_argument('--json', action='store_true')
    args = ap.parse_args()
    if not args.coin and not args.deal:
        ap.error('need --coin or --deal')

    http = funding_venues.Http(proxy=PROXY)
    now = int(time.time() * 1000) // HOUR_MS * HOUR_MS
    try:
        deals = pick(args.coin, args.deal)
    except Gap as exc:
        print(f'error: {exc}', file=sys.stderr)
        return 1

    results, series = [], {}
    for deal in deals:
        coin = base_coin(deal['pair']['a']['contract'])
        try:
            if coin not in series:
                earliest = min(int(d['pair']['createdAt']) for d in deals
                               if base_coin(d['pair']['a']['contract']) == coin)
                series[coin] = price_series(coin, earliest, now)
            results.append(review(deal, http, series[coin], now))
        except Gap as exc:
            results.append({'deal': deal['pair']['id'], 'coin': coin, 'legs': [], 'gaps': [str(exc)]})

    interest = interest_paid()
    if args.json:
        thin = [{k: v for k, v in r.items() if k not in ('legs',)} | {
            'legs': [{k: v for k, v in l.items() if k not in ('rows', 'cashflows')} for l in r['legs']]}
            for r in results]
        print(json.dumps({'observedAt': utc(now), 'results': thin, 'interest': interest}, indent=1))
    else:
        print_human(results, interest)
    return 2 if any(r.get('gaps') for r in results) else 0


if __name__ == '__main__':
    sys.exit(main())
