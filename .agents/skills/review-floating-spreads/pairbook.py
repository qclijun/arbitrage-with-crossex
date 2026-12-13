"""What the book holds and what of it is locked — pure, no IO.

Two jobs, both fed by callers that did the reading:

  * the pair book: slices give the sides, live venue positions give the size the slices do
    not book (an unbooked remainder is a real position, never dropped);
  * the Boros cover: which pair a live Boros leg still hedges, at what rate it locked, and
    what is left of a Boros book nobody covers.

A Boros leg past its maturity hedges nothing — that is the rule that turns a perp back into
a floating position when its rate side expires, so it lives here rather than in the reader.
"""
EPS = 1e-8
# A Boros leg under this notional is dust, not an unhedged rate position worth a warning.
DUST_USD = 50


def parts(contract):
    """`VENUE_FUTURE_BASE_QUOTE` -> (venue, base, quote). Anything else is not a leg we can price."""
    bits = contract.split('_')
    if len(bits) != 4 or bits[1] != 'FUTURE':
        raise ValueError(f'not a CrossEx futures contract: {contract}')
    return bits[0], bits[2], bits[3]


def contract_id(venue, base, quote):
    """Inverse of `parts`: the CrossEx futures contract id for a held leg."""
    return f'{venue}_FUTURE_{base}_{quote}'


def record_quotes(pair_quotes, key, venue, quotes):
    """Record the quotes one pair leg is held in, unioning with any already recorded
    for that leg (a sliced leg and its unattributed residual merge here). `quotes`
    is an iterable of quote strings."""
    pair_quotes.setdefault(key, {}).setdefault(venue, set()).update(quotes)


def empty_ownership():
    return {'funding-two-leg': 0.0, 'boros-hedge': 0.0, 'unattributed': 0.0}


def sliced_pairs(slices):
    """Economic pairs and their ledger ownership, plus each contract's booked quantity.

    Both slice kinds prove a pair. Only funding-two-leg proves an intentionally floating
    pair; boros-hedge keeps its perps with their Boros coverage instead of becoming an
    unattributed remainder. Also returns the quotes each pair's legs are held in, keyed
    by pair then venue: two pairs can share a venue in different quotes (one Binance
    leg ETHUSDT, another ETHUSDC), and their funding series differ, so the held quote
    is a property of the pair's leg — never of (coin, venue) across the whole book."""
    pairs, booked, gaps, pair_quotes = {}, {}, [], {}
    for s in slices:
        kind = s.get('kind')
        if kind not in ('funding-two-leg', 'boros-hedge'):
            continue
        legs = [l for l in s.get('legs') or [] if float(l.get('qty') or 0) > 0]
        if not legs:
            continue
        if len(legs) != 2:
            gaps.append(f"slice {s.get('id')}: {len(legs)} open legs, expected 2")
            continue
        short = [l for l in legs if l.get('side') == 'short']
        long_ = [l for l in legs if l.get('side') == 'long']
        if len(short) != 1 or len(long_) != 1:
            gaps.append(f"slice {s.get('id')}: legs are not one short and one long")
            continue
        sv, base, sq = parts(short[0]['contract'])
        lv, lbase, lq = parts(long_[0]['contract'])
        if base != lbase:
            gaps.append(f"slice {s.get('id')}: two different coins ({base}/{lbase}), not a spread")
            continue
        qs, ql = float(short[0]['qty']), float(long_[0]['qty'])
        if abs(qs - ql) > EPS * max(1.0, qs, ql):
            gaps.append(f"slice {s.get('id')}: legs differ in size ({qs} vs {ql}), counting the smaller")
        key = (base, sv, lv)
        pairs.setdefault(key, empty_ownership())[kind] += min(qs, ql)
        record_quotes(pair_quotes, key, sv, (sq,))
        record_quotes(pair_quotes, key, lv, (lq,))
        for l in legs:
            booked[l['contract']] = booked.get(l['contract'], 0.0) + float(l['qty'])
    return pairs, booked, gaps, pair_quotes


def live_boros(legs, now_sec):
    return [l for l in legs if l['maturity'] > now_sec and net_carry(l) is not None]


def boros_supports(legs, short, long_, now_sec):
    live = live_boros(legs, now_sec)
    if any(boros_pair(l) == (short, long_) for l in live):
        return True
    singles = [l for l in live if not l.get('spreadVenues')]
    return any(l['venue'].upper() == short and l['side'] == 'SHORT' for l in singles) and \
        any(l['venue'].upper() == long_ and l['side'] == 'LONG' for l in singles)


def unbooked_pairs(live, booked, boros=None, now_sec=0):
    """Pair unattributed quantities only when Boros or the remaining venues prove the
    pairing. Multiple possible pairs are UNKNOWN, never a largest-first guess.

    Returns (pairs, gaps, pair_quotes): pair_quotes records, per pair and venue, the
    quotes of the residual contracts that formed the pair, so a residual on
    BINANCE_FUTURE_ETH_USDT prices ETHUSDT settlements even when another pair is
    long ETHUSDC at the same venue."""
    rest = {}
    for contract, qty in live.items():
        extra = abs(qty) - booked.get(contract, 0.0)
        if extra > EPS * max(1.0, abs(qty)):
            rest[contract] = extra
    pairs, gaps, pair_quotes = {}, [], {}
    sides = {}
    for contract, extra in rest.items():
        venue, base, quote = parts(contract)
        side = 'short' if live[contract] < 0 else 'long'
        sides.setdefault(base, {'short': [], 'long': []})[side].append([venue, extra, quote])
    for base, by_side in sides.items():
        shorts, longs = by_side['short'], by_side['long']

        def take(short_row, long_row):
            short_venue, _, short_quote = short_row
            long_venue, _, long_quote = long_row
            amount = min(short_row[1], long_row[1])
            key = (base, short_venue, long_venue)
            pairs[key] = pairs.get(key, 0.0) + amount
            record_quotes(pair_quotes, key, short_venue, (short_quote,))
            record_quotes(pair_quotes, key, long_venue, (long_quote,))
            short_row[1] -= amount
            long_row[1] -= amount

        # A mutually unique live Boros relationship proves the venue pairing first.
        while shorts and longs:
            candidates = {(s[0], l[0]) for s in shorts for l in longs
                          if boros_supports((boros or {}).get(base, []), s[0], l[0], now_sec)}
            unique = [(s, l) for s in shorts for l in longs if (s[0], l[0]) in candidates
                      and sum(a == s[0] for a, _ in candidates) == 1
                      and sum(b == l[0] for _, b in candidates) == 1]
            if not unique:
                break
            for s, l in unique:
                if s[1] > EPS and l[1] > EPS:
                    take(s, l)
            shorts[:] = [s for s in shorts if s[1] > EPS]
            longs[:] = [l for l in longs if l[1] > EPS]
        if len(shorts) == 1 and len(longs) == 1:
            take(shorts[0], longs[0])
        shorts[:] = [s for s in shorts if s[1] > EPS]
        longs[:] = [l for l in longs if l[1] > EPS]
        if shorts and longs:
            left_short = ', '.join(f'{s[0]}:{s[1]:g}' for s in sorted(shorts))
            left_long = ', '.join(f'{l[0]}:{l[1]:g}' for l in sorted(longs))
            gaps.append(f'ambiguous unattributed {base} residuals: short {left_short}; long {left_long}; '
                        'no unique economic pairing')
        else:
            for side, rows in (('short', shorts), ('long', longs)):
                for venue, amount, _quote in rows:
                    gaps.append(f'unpaired {base} {side} on {venue}: {amount:g} has no opposite leg')
    return pairs, gaps, pair_quotes


def ownership_note(key, ownership):
    qty = ownership['unattributed']
    if qty <= EPS:
        return None
    base, short, long_ = key
    return (f'账本提示: {qty:g} {base} {short} short / {long_} long 未归属切片；'
            '数值已计入并按 Boros 覆盖分段，未归属不等于未对冲或需要认领')


def page_leg(row, venue, accepted):
    """One leg's APR (fraction) from the spread page when it prices the contract we hold.

    `accepted` is the set of quotes actually held at `venue`, checked before
    the page is consulted: several held quotes are ambiguous (the leg
    aggregates both series), and none recorded proves nothing about the held
    contract. A page quoting another contract (USDT vs USDC) is a gap, not a
    guess — the caller may read the held contract direct instead. Returns
    (apr, why); exactly one is set, and an apr of 0.0 is a real quote
    (Deribit's damper), not a missing leg."""
    held = set(accepted or ())
    if len(held) > 1:
        return None, (f'{venue} current rate: multiple held quotes '
                      f'{" or ".join(sorted(held))}; current rate is ambiguous')
    if not held:
        return None, f'{venue} current rate: no held quote recorded for this venue'
    held_quote = next(iter(held))
    if row is None:
        return None, 'the spread page has no row for this coin'
    quoted = next((v for v in row['venues'] if v['venue'] == venue), None)
    if quoted is None:
        return None, f'{venue} has no current rate on the spread page'
    page_quote = parts(quoted['symbol'])[2]
    if page_quote != held_quote:
        return None, f'the spread page quotes {venue} {page_quote}, the position is {venue} {held_quote}'
    return quoted['apr'], None


def page_spread(row, short, long_, accepted):
    """Our pair's own two legs off the spread page, short minus long, in percent per year."""
    legs = {}
    for venue in (short, long_):
        apr, why = page_leg(row, venue, (accepted or {}).get(venue))
        if why is not None:
            return None, why
        legs[venue] = apr
    return (legs[short] - legs[long_]) * 100, None


def boros_pair(leg):
    """The (short venue, long venue) pair a Boros SPREAD leg hedges, or None for a single
    leg. A short spread position on X-Y hedges short-X / long-Y — the pairing the Position
    page forms, and the one this book's own legs confirm."""
    venues = [v.upper() for v in (leg.get('spreadVenues') or [])]
    if len(venues) != 2:
        return None
    return (venues[0], venues[1]) if leg['side'] == 'SHORT' else (venues[1], venues[0])


def net_carry(leg):
    """The rate this leg locked in, as a fraction of notional, net of its settlement fee:
    a SHORT leg receives the fixed rate, a LONG leg pays it, and the fee accrues either way."""
    entry = leg.get('entryApr')
    if entry is None:
        return None
    return (entry if leg['side'] == 'SHORT' else -entry) - float(leg.get('settleFeeApr') or 0)


def boros_covers(legs, short, long_, qty, now_sec):
    """Locked tranches, each with its own rate and maturity.

    Spread legs cover both sides. Singles cover only the same-maturity opposite leg.
    Different maturities stay separate so one blended rate is never presented as lasting
    beyond part of its book. Spreads are used first; singles can cover the remainder."""
    live = live_boros(legs, now_sec)
    covers, covered = [], 0.0
    spreads = [l for l in live if boros_pair(l) == (short.upper(), long_.upper())]
    for leg in sorted(spreads, key=lambda l: abs(float(l['sizeToken']) - qty)):
        take = min(float(leg['sizeToken']), qty - covered)
        if take <= EPS:
            continue
        covers.append({'qty': take, 'rate': net_carry(leg), 'maturity': leg['maturity'],
                       'markets': [leg['marketId']], 'kind': 'spread'})
        covered += take
    singles = [l for l in live if not l.get('spreadVenues')]
    shorts = [l for l in singles if l['venue'].upper() == short.upper() and l['side'] == 'SHORT']
    longs = [l for l in singles if l['venue'].upper() == long_.upper() and l['side'] == 'LONG']
    maturities = sorted({l['maturity'] for l in shorts} & {l['maturity'] for l in longs})
    for maturity in maturities:
        if qty - covered <= EPS:
            break
        short_group = [l for l in shorts if l['maturity'] == maturity]
        long_group = [l for l in longs if l['maturity'] == maturity]
        cap_short = sum(float(l['sizeToken']) for l in short_group)
        cap_long = sum(float(l['sizeToken']) for l in long_group)
        take = min(qty - covered, cap_short, cap_long)
        if take <= EPS:
            continue

        def blend(group, cap):
            return sum(float(l['sizeToken']) * net_carry(l) for l in group) / cap

        covers.append({'qty': take, 'rate': blend(short_group, cap_short) + blend(long_group, cap_long),
                       'maturity': maturity, 'kind': 'singles',
                       'markets': [l['marketId'] for l in short_group + long_group]})
        covered += take
    return covers


def split_coverage(ownership, legs, short, long_, now_sec):
    """Keep proven funding-two-leg ownership floating; cover only the fixed/residual book."""
    total = sum(ownership.values())
    coverable = ownership['boros-hedge'] + ownership['unattributed']
    covers = boros_covers(legs, short, long_, coverable, now_sec)
    return covers, max(0.0, total - sum(c['qty'] for c in covers))


def unmatched_boros(boros, locked, now_sec):
    """Boros legs still in term with no perp pair against them: a locked rate without its
    hedge is an open rate position, so it is named rather than silently dropped."""
    out = []
    for base, legs in sorted(boros.items()):
        live = [l for l in legs if l['maturity'] > now_sec and l.get('entryApr') is not None]
        spread_live = sum(float(l['sizeToken']) for l in live if boros_pair(l))
        spread_used = sum(r['qty'] for r in locked if r['base'] == base and r['kind'] == 'spread')
        if spread_live - spread_used > 1e-3 * spread_live:
            out.append(f'{base}: {spread_live - spread_used:g} 的 Boros spread 没有永续对上（多出来的利率腿）')
        hedged = {(r['base'], r['short'].upper(), 'SHORT') for r in locked} | \
                 {(r['base'], r['long'].upper(), 'LONG') for r in locked}
        for leg in live:
            if boros_pair(leg) or float(leg['notionalUsd']) < DUST_USD:
                continue
            if (base, leg['venue'].upper(), leg['side']) not in hedged:
                out.append(f'{base}: Boros {leg["side"]} {leg["venue"]} '
                           f'{float(leg["sizeToken"]):g} 没有对应的永续腿')
    return out
